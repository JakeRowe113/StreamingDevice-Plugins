/**
 * watch-sync.js
 * Low-latency LAN Watch Together sync engine for StreamingDevice-Host.
 * - UDP broadcast discovery (port 41234) so devices on the same network find each other automatically.
 * - Zero-dependency TCP NDJSON transport with TCP_NODELAY for sub-10ms LAN sync.
 * - NTP/Cristian clock-offset estimation (sliding lowest-RTT window) for accurate playback alignment.
 * - Supports Shared Control (anyone can play/pause/seek/navigate) and Host-Only Control.
 */
const dgram = require('dgram');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const EventEmitter = require('events');

const DISCOVERY_PORT = 41234;
const DEFAULT_TCP_PORT = 41235;
const BEACON_INTERVAL_MS = 2000;
const ROOM_EXPIRE_MS = 8500;
const PING_INTERVAL_MS = 2500;

function getLocalLanInfo() {
  const ifaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(ifaces)) {
    if (/^(lo|docker|br-|veth|virbr|tun|wg|tailscale)/i.test(name)) continue;
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        let broadcast = '255.255.255.255';
        try {
          if (info.netmask) {
            const ipParts = info.address.split('.').map(Number);
            const maskParts = info.netmask.split('.').map(Number);
            broadcast = ipParts.map((p, i) => (p | (~maskParts[i] & 255))).join('.');
          }
        } catch (e) {}
        addresses.push({ iface: name, address: info.address, broadcast });
      }
    }
  }
  return addresses;
}

class WatchSyncEngine extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.deviceId = crypto.randomBytes(8).toString('hex');
    this.deviceName = opts.deviceName || os.hostname() || 'Rowe TV';
    this.role = 'idle'; // 'idle' | 'host' | 'client'
    this.roomCode = '';
    this.controlMode = 'shared'; // 'shared' | 'host-only'
    this.autoSyncUrl = true;
    this.tcpPort = 0;

    // Host state
    this.tcpServer = null;
    this.clients = new Map(); // socket -> { deviceId, deviceName, hostname, ip, rttMs, buf }
    this.roomState = {
      seq: 0,
      senderId: '',
      url: '',
      ua: '',
      playing: false,
      currentTime: 0,
      playbackRate: 1,
      hostTimeMs: 0
    };

    // Client state
    this.hostSocket = null;
    this.hostBuf = '';
    this.hostInfo = null; // { deviceId, deviceName, ip, port }
    this.peersList = [];
    this.clockSamples = []; // [{ rtt, offset }]
    this.clockOffsetMs = 0; // hostTime ≈ Date.now() + clockOffsetMs
    this.lastRttMs = null;
    this.pingTimer = null;

    // Discovery state
    this.udpSocket = null;
    this.beaconTimer = null;
    this.pruneTimer = null;
    this.discoveredRooms = new Map(); // deviceId -> roomObj
    this.lastSentNavUrl = '';
    this.lastSentNavAt = 0;
  }

  setDeviceName(name) {
    const cleaned = String(name || '').trim();
    if (!cleaned) return;
    this.deviceName = cleaned;
    if (this.role === 'host') {
      this._broadcastPeers();
      this._sendBeacon();
    } else if (this.role === 'client' && this.hostSocket && !this.hostSocket.destroyed) {
      this._writeJson(this.hostSocket, {
        type: 'rename',
        deviceId: this.deviceId,
        deviceName: this.deviceName
      });
    }
    this._emitStatus();
  }

  startDiscovery() {
    if (this.udpSocket) return;
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        this._handleUdpMessage(msg, rinfo);
      });
      sock.bind(DISCOVERY_PORT, () => {
        try { sock.setBroadcast(true); } catch (e) {}
      });
      this.udpSocket = sock;
    } catch (e) {
      this.udpSocket = null;
    }

    if (!this.pruneTimer) {
      this.pruneTimer = setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [id, room] of this.discoveredRooms.entries()) {
          if (now - room.lastSeen > ROOM_EXPIRE_MS) {
            this.discoveredRooms.delete(id);
            changed = true;
          }
        }
        if (changed) this._emitStatus();
      }, 2500);
    }
  }

  stopDiscovery() {
    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch (e) {}
      this.udpSocket = null;
    }
    this.discoveredRooms.clear();
  }

  _handleUdpMessage(msg, rinfo) {
    try {
      const data = JSON.parse(msg.toString('utf8'));
      if (!data || data.type !== 'watch-together-beacon') return;
      if (!data.deviceId || data.deviceId === this.deviceId) return;
      if (!data.tcpPort) return;
      this.discoveredRooms.set(data.deviceId, {
        deviceId: String(data.deviceId),
        deviceName: String(data.deviceName || data.hostname || rinfo.address),
        hostname: String(data.hostname || ''),
        ip: rinfo.address,
        port: Number(data.tcpPort),
        requiresCode: Boolean(data.requiresCode),
        controlMode: data.controlMode === 'host-only' ? 'host-only' : 'shared',
        peerCount: Number(data.peerCount || 1),
        url: String(data.url || ''),
        playing: Boolean(data.playing),
        lastSeen: Date.now()
      });
      this._emitStatus();
    } catch (e) {}
  }

  _sendBeacon() {
    if (this.role !== 'host' || !this.udpSocket || !this.tcpPort) return;
    const payload = Buffer.from(JSON.stringify({
      type: 'watch-together-beacon',
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      hostname: os.hostname() || '',
      tcpPort: this.tcpPort,
      requiresCode: Boolean(this.roomCode),
      controlMode: this.controlMode,
      peerCount: this.clients.size + 1,
      url: this.roomState.url || '',
      playing: Boolean(this.roomState.playing)
    }));
    const lans = getLocalLanInfo();
    const targets = new Set(['255.255.255.255']);
    lans.forEach(l => { if (l.broadcast) targets.add(l.broadcast); });
    targets.forEach(addr => {
      try {
        this.udpSocket.send(payload, 0, payload.length, DISCOVERY_PORT, addr);
      } catch (e) {}
    });
  }

  _writeJson(socket, obj) {
    if (!socket || socket.destroyed) return;
    try {
      socket.write(JSON.stringify(obj) + '\n');
    } catch (e) {}
  }

  async hostRoom(opts = {}) {
    this.leaveRoom();
    this.startDiscovery();

    const rawCode = opts.roomCode !== undefined
      ? String(opts.roomCode).replace(/[^0-9a-zA-Z]/g, '').slice(0, 8)
      : String(Math.floor(1000 + Math.random() * 9000));
    this.roomCode = rawCode;
    this.controlMode = opts.controlMode === 'host-only' ? 'host-only' : 'shared';
    this.autoSyncUrl = opts.autoSyncUrl !== false;
    this.clockOffsetMs = 0;
    this.lastRttMs = 0;
    this.roomState = {
      seq: 0,
      senderId: this.deviceId,
      url: String(opts.initialUrl || ''),
      ua: String(opts.initialUa || ''),
      playing: false,
      currentTime: 0,
      playbackRate: 1,
      hostTimeMs: Date.now()
    };

    const startServerOnPort = (port) => new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this._onHostClientSocket(socket));
      server.once('error', (err) => reject(err));
      server.listen(port, '0.0.0.0', () => {
        const addr = server.address();
        resolve({ server, port: addr && addr.port ? addr.port : port });
      });
    });

    try {
      let bound;
      try {
        bound = await startServerOnPort(DEFAULT_TCP_PORT);
      } catch (e) {
        bound = await startServerOnPort(0);
      }
      this.tcpServer = bound.server;
      this.tcpPort = bound.port;
      this.role = 'host';

      this._sendBeacon();
      this.beaconTimer = setInterval(() => this._sendBeacon(), BEACON_INTERVAL_MS);
      this._emitStatus();
      return { ok: true, status: this.getStatus() };
    } catch (err) {
      this.leaveRoom();
      return { ok: false, message: err.message || 'Failed to start Watch Together host.' };
    }
  }

  _onHostClientSocket(socket) {
    try { socket.setNoDelay(true); } catch (e) {}
    try { socket.setKeepAlive(true, 5000); } catch (e) {}

    const peer = {
      authed: false,
      deviceId: '',
      deviceName: 'Unknown Device',
      hostname: '',
      ip: (socket.remoteAddress || '').replace(/^::ffff:/, ''),
      rttMs: null,
      buf: ''
    };
    this.clients.set(socket, peer);

    socket.on('data', (chunk) => {
      peer.buf += chunk.toString('utf8');
      let idx;
      while ((idx = peer.buf.indexOf('\n')) !== -1) {
        const line = peer.buf.slice(0, idx).trim();
        peer.buf = peer.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          this._handleHostMessage(socket, peer, msg);
        } catch (e) {}
      }
    });

    const cleanup = () => {
      const wasAuthed = peer.authed;
      this.clients.delete(socket);
      if (wasAuthed) {
        this._broadcastPeers();
        this._emitStatus();
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  _getHostPeersSnapshot() {
    const list = [{
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      hostname: os.hostname() || '',
      role: 'host',
      rttMs: 0
    }];
    for (const p of this.clients.values()) {
      if (!p.authed) continue;
      list.push({
        deviceId: p.deviceId,
        deviceName: p.deviceName,
        hostname: p.hostname,
        ip: p.ip,
        role: 'client',
        rttMs: p.rttMs
      });
    }
    return list;
  }

  _broadcastToClients(obj, excludeSocket = null) {
    for (const [sock, p] of this.clients.entries()) {
      if (!p.authed || sock === excludeSocket) continue;
      this._writeJson(sock, obj);
    }
  }

  _broadcastPeers() {
    const peers = this._getHostPeersSnapshot();
    this._broadcastToClients({
      type: 'peers',
      peers,
      controlMode: this.controlMode,
      autoSyncUrl: this.autoSyncUrl
    });
  }

  _handleHostMessage(socket, peer, msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') {
      const suppliedCode = String(msg.roomCode || '').trim();
      if (this.roomCode && suppliedCode !== this.roomCode) {
        this._writeJson(socket, { type: 'rejected', message: 'Incorrect room code.' });
        try { socket.end(); } catch (e) {}
        return;
      }
      peer.authed = true;
      peer.deviceId = String(msg.deviceId || crypto.randomBytes(6).toString('hex'));
      peer.deviceName = String(msg.deviceName || msg.hostname || peer.ip || 'Device');
      peer.hostname = String(msg.hostname || '');

      this._writeJson(socket, {
        type: 'welcome',
        hostId: this.deviceId,
        hostName: this.deviceName,
        controlMode: this.controlMode,
        autoSyncUrl: this.autoSyncUrl,
        peers: this._getHostPeersSnapshot(),
        state: this.roomState
      });
      this._broadcastPeers();
      this._sendBeacon();
      this._emitStatus();
      return;
    }

    if (!peer.authed) return;

    if (msg.type === 'ping') {
      if (typeof msg.lastRttMs === 'number' && Number.isFinite(msg.lastRttMs)) {
        peer.rttMs = Math.round(msg.lastRttMs);
      }
      this._writeJson(socket, {
        type: 'pong',
        t0: msg.t0,
        t1: Date.now()
      });
      return;
    }

    if (msg.type === 'rename') {
      if (typeof msg.deviceName === 'string' && msg.deviceName.trim()) {
        peer.deviceName = msg.deviceName.trim();
        this._broadcastPeers();
        this._emitStatus();
      }
      return;
    }

    if (msg.type === 'control') {
      if (this.controlMode !== 'shared') return;
      this.roomState = {
        seq: this.roomState.seq + 1,
        senderId: peer.deviceId,
        url: msg.url || this.roomState.url,
        ua: msg.ua !== undefined ? msg.ua : this.roomState.ua,
        playing: Boolean(msg.playing),
        currentTime: Number(msg.currentTime) || 0,
        playbackRate: Number(msg.playbackRate) || 1,
        hostTimeMs: Number(msg.hostTimeMs) || Date.now(),
        event: String(msg.event || 'sync')
      };
      // Relay to all other clients
      this._broadcastToClients({ type: 'state', state: this.roomState }, socket);
      // Apply locally on host
      this.emit('apply-state', this.roomState);
      this._emitStatus();
      return;
    }

    if (msg.type === 'navigate') {
      if (this.controlMode !== 'shared' || !this.autoSyncUrl) return;
      const url = String(msg.url || '').trim();
      if (!/^https?:\/\//i.test(url)) return;
      this.roomState.url = url;
      this.roomState.ua = String(msg.ua || '');
      this.roomState.seq += 1;
      this._broadcastToClients({ type: 'navigate', url, ua: this.roomState.ua, senderId: peer.deviceId }, socket);
      this.emit('navigate', { url, ua: this.roomState.ua, senderId: peer.deviceId });
      this._sendBeacon();
      this._emitStatus();
    }
  }

  joinRoom(opts = {}) {
    return new Promise((resolve) => {
      const ip = String(opts.ip || '').trim();
      const port = Number(opts.port) || DEFAULT_TCP_PORT;
      const roomCode = String(opts.roomCode || '').trim();
      if (!ip) {
        resolve({ ok: false, message: 'Host IP address is required.' });
        return;
      }

      this.leaveRoom();
      this.startDiscovery();

      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      const socket = net.connect({ host: ip, port }, () => {
        try { socket.setNoDelay(true); } catch (e) {}
        try { socket.setKeepAlive(true, 5000); } catch (e) {}
        this._writeJson(socket, {
          type: 'hello',
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          hostname: os.hostname() || '',
          roomCode
        });
      });

      this.hostSocket = socket;
      this.hostBuf = '';
      this.clockSamples = [];
      this.clockOffsetMs = 0;
      this.lastRttMs = null;

      const connectTimer = setTimeout(() => {
        if (!settled) {
          this.leaveRoom();
          finish({ ok: false, message: 'Connection timed out.' });
        }
      }, 6000);

      socket.on('data', (chunk) => {
        this.hostBuf += chunk.toString('utf8');
        let idx;
        while ((idx = this.hostBuf.indexOf('\n')) !== -1) {
          const line = this.hostBuf.slice(0, idx).trim();
          this.hostBuf = this.hostBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'rejected') {
              clearTimeout(connectTimer);
              this.leaveRoom();
              finish({ ok: false, message: msg.message || 'Rejected by host.' });
              return;
            }
            if (msg.type === 'welcome') {
              clearTimeout(connectTimer);
              this.role = 'client';
              this.roomCode = roomCode;
              this.controlMode = msg.controlMode === 'host-only' ? 'host-only' : 'shared';
              this.autoSyncUrl = msg.autoSyncUrl !== false;
              this.hostInfo = {
                deviceId: msg.hostId,
                deviceName: msg.hostName || ip,
                ip,
                port
              };
              this.peersList = Array.isArray(msg.peers) ? msg.peers : [];
              if (msg.state) this.roomState = msg.state;

              this._startPingLoop();
              this._emitStatus();
              finish({ ok: true, status: this.getStatus() });

              // If host already has a URL open, navigate & sync after initial clock sync
              if (this.autoSyncUrl && msg.state && msg.state.url && /^https?:\/\//i.test(msg.state.url)) {
                this.emit('navigate', { url: msg.state.url, ua: msg.state.ua || '', senderId: msg.hostId });
              }
              if (msg.state && msg.state.hostTimeMs) {
                setTimeout(() => this.emit('apply-state', msg.state), 400);
              }
              return;
            }
            this._handleClientMessage(msg);
          } catch (e) {}
        }
      });

      socket.on('error', (err) => {
        clearTimeout(connectTimer);
        if (!settled) {
          this.leaveRoom();
          finish({ ok: false, message: err.message || 'Could not connect to host.' });
        } else {
          this.leaveRoom();
        }
      });

      socket.on('close', () => {
        clearTimeout(connectTimer);
        if (!settled) {
          this.leaveRoom();
          finish({ ok: false, message: 'Disconnected from host.' });
        } else if (this.role === 'client') {
          this.leaveRoom();
        }
      });
    });
  }

  _startPingLoop() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    const sendPing = () => {
      if (this.role !== 'client' || !this.hostSocket || this.hostSocket.destroyed) return;
      this._writeJson(this.hostSocket, {
        type: 'ping',
        t0: Date.now(),
        lastRttMs: this.lastRttMs
      });
    };
    sendPing();
    setTimeout(sendPing, 180);
    setTimeout(sendPing, 380);
    this.pingTimer = setInterval(sendPing, PING_INTERVAL_MS);
  }

  _handleClientMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'pong') {
      const t2 = Date.now();
      const t0 = Number(msg.t0);
      const t1 = Number(msg.t1);
      if (Number.isFinite(t0) && Number.isFinite(t1)) {
        const rtt = Math.max(0, t2 - t0);
        const offset = t1 - (t0 + rtt / 2);
        this.lastRttMs = rtt;
        this.clockSamples.push({ rtt, offset });
        if (this.clockSamples.length > 8) this.clockSamples.shift();
        // Pick lowest-RTT sample for minimal jitter
        let best = this.clockSamples[0];
        for (const s of this.clockSamples) {
          if (s.rtt < best.rtt) best = s;
        }
        this.clockOffsetMs = best.offset;
      }
      return;
    }

    if (msg.type === 'peers') {
      this.peersList = Array.isArray(msg.peers) ? msg.peers : [];
      if (msg.controlMode) this.controlMode = msg.controlMode === 'host-only' ? 'host-only' : 'shared';
      if (typeof msg.autoSyncUrl === 'boolean') this.autoSyncUrl = msg.autoSyncUrl;
      this._emitStatus();
      return;
    }

    if (msg.type === 'state' && msg.state) {
      this.roomState = msg.state;
      this.emit('apply-state', msg.state);
      this._emitStatus();
      return;
    }

    if (msg.type === 'navigate' && msg.url) {
      if (!this.autoSyncUrl) return;
      this.roomState.url = msg.url;
      this.roomState.ua = msg.ua || '';
      this.emit('navigate', { url: msg.url, ua: msg.ua || '', senderId: msg.senderId || '' });
      this._emitStatus();
    }
  }

  updateRoomSettings(opts = {}) {
    if (this.role !== 'host') return { ok: false, message: 'Only the host can change room settings.' };
    if (opts.controlMode === 'shared' || opts.controlMode === 'host-only') {
      this.controlMode = opts.controlMode;
    }
    if (typeof opts.autoSyncUrl === 'boolean') {
      this.autoSyncUrl = opts.autoSyncUrl;
    }
    this._broadcastPeers();
    this._sendBeacon();
    this._emitStatus();
    return { ok: true, status: this.getStatus() };
  }

  reportLocalVideoEvent(evt) {
    if (this.role === 'idle' || !evt) return;
    if (this.role === 'client' && this.controlMode !== 'shared') return;

    const hostTimeMs = Date.now() + (this.role === 'client' ? this.clockOffsetMs : 0);
    const payload = {
      url: evt.url || this.roomState.url || '',
      ua: evt.ua !== undefined ? evt.ua : this.roomState.ua,
      playing: Boolean(evt.playing),
      currentTime: Number(evt.currentTime) || 0,
      playbackRate: Number(evt.playbackRate) || 1,
      hostTimeMs,
      event: String(evt.event || 'sync')
    };

    if (this.role === 'host') {
      this.roomState = Object.assign({}, this.roomState, payload, {
        seq: this.roomState.seq + 1,
        senderId: this.deviceId
      });
      this._broadcastToClients({ type: 'state', state: this.roomState });
      if (evt.event !== 'heartbeat') this._emitStatus();
    } else if (this.role === 'client' && this.hostSocket && !this.hostSocket.destroyed) {
      // Followers only push explicit user actions (not periodic heartbeats) to avoid fighting host clock
      if (evt.event === 'heartbeat') return;
      this._writeJson(this.hostSocket, Object.assign({ type: 'control' }, payload));
    }
  }

  reportLocalUrlChange(url, ua = '') {
    if (this.role === 'idle' || !this.autoSyncUrl) return;
    if (this.role === 'client' && this.controlMode !== 'shared') return;
    const cleaned = String(url || '').trim();
    if (!/^https?:\/\//i.test(cleaned)) return;
    const now = Date.now();
    if (cleaned === this.lastSentNavUrl && (now - this.lastSentNavAt) < 1500) return;
    this.lastSentNavUrl = cleaned;
    this.lastSentNavAt = now;

    if (this.role === 'host') {
      this.roomState.url = cleaned;
      this.roomState.ua = ua;
      this.roomState.seq += 1;
      this._broadcastToClients({ type: 'navigate', url: cleaned, ua, senderId: this.deviceId });
      this._sendBeacon();
      this._emitStatus();
    } else if (this.role === 'client' && this.hostSocket && !this.hostSocket.destroyed) {
      this._writeJson(this.hostSocket, { type: 'navigate', url: cleaned, ua });
    }
  }

  leaveRoom() {
    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.tcpServer) {
      try { this.tcpServer.close(); } catch (e) {}
      this.tcpServer = null;
    }
    for (const sock of this.clients.keys()) {
      try { sock.destroy(); } catch (e) {}
    }
    this.clients.clear();

    if (this.hostSocket) {
      try { this.hostSocket.destroy(); } catch (e) {}
      this.hostSocket = null;
    }
    this.hostInfo = null;
    this.peersList = [];
    this.role = 'idle';
    this.roomCode = '';
    this.tcpPort = 0;
    this.clockOffsetMs = 0;
    this.lastRttMs = null;
    this._emitStatus();
  }

  getStatus() {
    const lans = getLocalLanInfo();
    const peers = this.role === 'host' ? this._getHostPeersSnapshot() : this.peersList;
    return {
      active: this.role !== 'idle',
      role: this.role,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      hostname: os.hostname() || '',
      localIp: lans.length > 0 ? lans[0].address : '',
      tcpPort: this.tcpPort,
      roomCode: this.role === 'host' ? this.roomCode : '',
      controlMode: this.controlMode,
      autoSyncUrl: this.autoSyncUrl,
      hostInfo: this.hostInfo,
      peers,
      peerCount: peers.length,
      clockOffsetMs: Math.round(this.clockOffsetMs),
      rttMs: this.lastRttMs !== null ? Math.round(this.lastRttMs) : null,
      roomState: this.roomState,
      discoveredRooms: Array.from(this.discoveredRooms.values())
    };
  }

  _emitStatus() {
    this.emit('status', this.getStatus());
  }
}

module.exports = { WatchSyncEngine, DISCOVERY_PORT, DEFAULT_TCP_PORT };

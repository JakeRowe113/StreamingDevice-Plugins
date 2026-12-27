/**
 * discord-stream/discord-preload.js (v3.2.0)
 * Resilient, W3C-standard WebRTC & channel automation hook for https://discord.com/app.
 *
 * Resilience & Architecture Guarantees:
 * 1. Injected immediately at preload top-level (BEFORE Discord's bundles execute)
 *    so window.RTCPeerConnection, Document visibility, and mediaDevices are hooked
 *    from frame zero.
 * 2. Spoofs document.hidden = false / visibilityState = 'visible' so Discord's SFU
 *    NEVER pauses remote camera video subscriptions while discordWin is hidden.
 * 3. Intercepts ALL incoming remote WebRTC video tracks via standard RTCPeerConnection
 *    (zero reliance on fragile Discord CSS classes or native Popout windows) and
 *    relays them over a localhost loopback RTCPeerConnection directly to flyoutWin.
 * 4. Calls origGetDisplayMedia({ video: true, audio: false }) synchronously on line 1
 *    so Chromium's transient user gesture NEVER expires, then attaches PipeWire
 *    48kHz stereo system audio and routes Discord voice audio to hardware speakers.
 */
const { contextBridge, ipcRenderer, webFrame } = require('electron');

let currentConfig = {
  resolution: 1080,
  fps: 30,
  includeAudio: true,
  echoFree: true,
  micDeviceId: '',
  camDeviceId: '',
  audioSourceLabel: 'StreamingDevice_System_Audio',
  hwSinkDesc: ''
};

let relayHandler = null;
const pendingRelayMsgs = [];

ipcRenderer.on('discord-stream-config-update', (_e, cfg) => {
  if (cfg && typeof cfg === 'object') {
    currentConfig = Object.assign({}, currentConfig, cfg);
  }
});

ipcRenderer.on('discord-cam-relay-to-discord', (_e, msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (typeof relayHandler === 'function') {
    try { relayHandler(msg); } catch (e) {}
  } else {
    pendingRelayMsgs.push(msg);
    if (pendingRelayMsgs.length > 40) pendingRelayMsgs.shift();
  }
});

contextBridge.exposeInMainWorld('__sdDiscordBridge', {
  getConfig: () => Object.assign({}, currentConfig),
  reportStatus: (status) => {
    try { ipcRenderer.send('discord-stream-internal-status', status); } catch (e) {}
  },
  reportError: (message) => {
    try { ipcRenderer.send('discord-stream-internal-error', String(message || '')); } catch (e) {}
  },
  notifyStreamEnded: () => {
    try { ipcRenderer.send('discord-stream-internal-stream-ended'); } catch (e) {}
  },
  sendRelayToFlyout: (msg) => {
    try { ipcRenderer.send('discord-cam-relay-to-flyout', msg); } catch (e) {}
  },
  onRelayFromFlyout: (cb) => {
    relayHandler = typeof cb === 'function' ? cb : null;
    if (relayHandler && pendingRelayMsgs.length > 0) {
      const queued = pendingRelayMsgs.splice(0, pendingRelayMsgs.length);
      for (const m of queued) {
        try { relayHandler(m); } catch (e) {}
      }
    }
  }
});

const MAIN_WORLD_HOOK = `
(function () {
  if (window.__sdDiscordHookInstalled) return;
  window.__sdDiscordHookInstalled = true;

  // =========================================================================
  // 1. KEEP PAGE VISIBLE SO DISCORD NEVER PAUSES REMOTE CAMERA SUBSCRIPTIONS
  // =========================================================================
  try {
    Object.defineProperty(Document.prototype, 'hidden', {
      configurable: true,
      get: () => false
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      configurable: true,
      get: () => 'visible'
    });
    const origDocAddListener = Document.prototype.addEventListener;
    Document.prototype.addEventListener = function (type, listener, options) {
      if (type === 'visibilitychange') return;
      return origDocAddListener.call(this, type, listener, options);
    };
  } catch (e) {}

  // =========================================================================
  // 2. STATE & TRACK REGISTRIES
  // =========================================================================
  let activeDisplayStream = null;
  let activeAudioStream = null;
  let lastHwSinkDesc = '';
  let cachedHwOutputId = '';
  let lastConnectedPath = '';

  const localCameraTrackIds = new Set();
  const discordPCs = new Set();
  // trackId -> { track, pc, active, muteTimer, stream, relayStreamId, name }
  const remoteVideoTracks = new Map();

  // Local loopback WebRTC sender state (discordWin -> flyoutWin)
  const OrigRTCPeerConnection = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  let relaySessionId = '';
  let relayPC = null;
  let relayNegotiating = false;
  let relayNeedsSync = false;
  let relaySyncTimer = null;
  let relayStuckTimer = null;
  let relayPendingIce = [];
  // trackId -> { sender, relayStream }
  const relaySenders = new Map();

  function stopCompanionAudio() {
    if (activeAudioStream) {
      try { activeAudioStream.getTracks().forEach(t => t.stop()); } catch (e) {}
      activeAudioStream = null;
    }
  }

  function isStreamLive() {
    return Boolean(activeDisplayStream && activeDisplayStream.getVideoTracks().some(t => t.readyState === 'live'));
  }

  function isOwnTrack(track) {
    if (!track) return true;
    if (localCameraTrackIds.has(track.id)) return true;
    if (activeDisplayStream && activeDisplayStream.getTracks().some(t => t.id === track.id)) return true;
    return false;
  }

  function hasActiveDiscordVoicePC() {
    for (const pc of Array.from(discordPCs)) {
      const st = pc.connectionState || pc.iceConnectionState || '';
      if (st === 'closed' || st === 'failed') {
        discordPCs.delete(pc);
        continue;
      }
      if (st === 'connected' || st === 'completed' || st === 'connecting' || st === 'checking') {
        try {
          const trans = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
          if (trans.length === 0 || trans.some(t =>
            (t.receiver && t.receiver.track && (t.receiver.track.kind === 'audio' || t.receiver.track.kind === 'video'))
            || (t.sender && t.sender.track && (t.sender.track.kind === 'audio' || t.sender.track.kind === 'video'))
          )) {
            return true;
          }
        } catch (e) {
          return true;
        }
      }
    }
    return false;
  }

  // =========================================================================
  // 3. BEST-EFFORT PARTICIPANT NAME LOOKUP (100% OPTIONAL / RESILIENT)
  // =========================================================================
  function guessNameForTrack(track) {
    try {
      const videos = document.querySelectorAll('video');
      for (const v of videos) {
        const src = v.srcObject;
        if (!src || typeof src.getVideoTracks !== 'function') continue;
        if (!src.getVideoTracks().some(t => t.id === track.id)) continue;

        let el = v.parentElement;
        for (let depth = 0; depth < 6 && el; depth++, el = el.parentElement) {
          // Look for semantic overlay text / aria-label on tile container
          const aria = (el.getAttribute('aria-label') || '').trim();
          if (aria && aria.length < 48 && !/video|camera|stream|fullscreen|pop out|mute|deafen|watch/i.test(aria)) {
            return aria.replace(/,\\s*(speaking|muted|deafened|camera).*$/i, '').trim();
          }
          // Look for small name tag span/div inside the tile (not buttons)
          const candidates = el.querySelectorAll('span, div');
          for (const c of candidates) {
            if (c.children.length > 0) continue;
            if (c.closest('button, [role="button"]')) continue;
            const txt = (c.textContent || '').trim();
            if (txt && txt.length >= 2 && txt.length <= 32 && !/^(LIVE|HD|SD|FPS|1080p|720p|480p|Watch Stream|Join Stream)$/i.test(txt)) {
              // Ensure this element isn't shared across multiple videos
              if (el.querySelectorAll('video').length <= 1) return txt;
            }
          }
          if (el.querySelectorAll('video').length > 1) break;
        }
      }
    } catch (e) {}
    return '';
  }

  function getActiveRemoteEntries() {
    const out = [];
    for (const [id, rec] of Array.from(remoteVideoTracks.entries())) {
      if (!rec || !rec.track || rec.track.readyState !== 'live' || isOwnTrack(rec.track)) {
        if (rec && rec.muteTimer) clearTimeout(rec.muteTimer);
        remoteVideoTracks.delete(id);
        continue;
      }
      if (rec.active && !rec.track.muted) {
        const freshName = guessNameForTrack(rec.track);
        if (freshName) rec.name = freshName;
        out.push(rec);
      }
    }
    return out;
  }

  function registerRemoteVideoTrack(track, pc, stream) {
    if (!track || track.kind !== 'video' || isOwnTrack(track)) return;
    if (track.readyState !== 'live') return;

    const existing = remoteVideoTracks.get(track.id);
    if (existing) {
      if (pc && !existing.pc) existing.pc = pc;
      if (stream && !existing.stream) existing.stream = stream;
      if (!track.muted && !existing.active) {
        existing.active = true;
        scheduleRelaySync();
        reportNow();
      }
      return;
    }

    const rec = {
      track,
      pc: pc || null,
      stream: stream || null,
      active: !track.muted,
      muteTimer: null,
      name: guessNameForTrack(track)
    };
    remoteVideoTracks.set(track.id, rec);

    track.addEventListener('unmute', () => {
      if (rec.muteTimer) {
        clearTimeout(rec.muteTimer);
        rec.muteTimer = null;
      }
      if (track.readyState === 'live') {
        rec.active = true;
        scheduleRelaySync();
        reportNow();
      }
    });

    track.addEventListener('mute', () => {
      if (rec.muteTimer) clearTimeout(rec.muteTimer);
      // Brief grace period so momentary network hiccups don't flicker tiles
      rec.muteTimer = setTimeout(() => {
        rec.muteTimer = null;
        if (track.muted || track.readyState !== 'live') {
          rec.active = false;
          if (track.readyState !== 'live') remoteVideoTracks.delete(track.id);
          scheduleRelaySync();
          reportNow();
        }
      }, 1200);
    });

    track.addEventListener('ended', () => {
      if (rec.muteTimer) clearTimeout(rec.muteTimer);
      remoteVideoTracks.delete(track.id);
      scheduleRelaySync();
      reportNow();
    });

    if (stream && typeof stream.addEventListener === 'function') {
      stream.addEventListener('removetrack', (ev) => {
        if (ev && ev.track && ev.track.id === track.id) {
          if (rec.muteTimer) clearTimeout(rec.muteTimer);
          remoteVideoTracks.delete(track.id);
          scheduleRelaySync();
          reportNow();
        }
      });
    }

    if (rec.active) {
      scheduleRelaySync();
      reportNow();
    }
  }

  function pruneTracksForPC(pc) {
    let changed = false;
    for (const [id, rec] of Array.from(remoteVideoTracks.entries())) {
      if (rec.pc === pc) {
        if (rec.muteTimer) clearTimeout(rec.muteTimer);
        remoteVideoTracks.delete(id);
        changed = true;
      }
    }
    if (changed) {
      scheduleRelaySync();
      reportNow();
    }
  }

  // Fallback scan of <video> elements (catches any track created before hook or via non-standard path)
  function scanVideoElementsFallback() {
    let foundNew = false;
    try {
      const videos = document.querySelectorAll('video');
      for (const v of videos) {
        const src = v.srcObject;
        if (!src || typeof src.getVideoTracks !== 'function') continue;
        if (src === activeDisplayStream) continue;
        const tracks = src.getVideoTracks();
        for (const t of tracks) {
          if (t.readyState !== 'live' || isOwnTrack(t)) continue;
          const rec = remoteVideoTracks.get(t.id);
          if (!rec) {
            if (!t.muted || (v.videoWidth > 0 && v.videoHeight > 0)) {
              registerRemoteVideoTrack(t, null, src);
              foundNew = true;
            }
          } else {
            if (!rec.active && !t.muted && v.videoWidth > 0) {
              rec.active = true;
              foundNew = true;
            }
            const nm = guessNameForTrack(t);
            if (nm && nm !== rec.name) {
              rec.name = nm;
              sendRelayMetaOnly();
            }
          }
        }
      }
    } catch (e) {}
    if (foundNew) scheduleRelaySync();
  }

  // =========================================================================
  // 4. WRAP window.RTCPeerConnection (W3C STANDARD — UPDATE RESILIENT!)
  // =========================================================================
  if (typeof OrigRTCPeerConnection === 'function' && !OrigRTCPeerConnection.__sdWrapped) {
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigRTCPeerConnection(...args);
      // Do not intercept our own loopback relay PC
      if (args[0] && args[0].__sdInternalRelay) {
        return pc;
      }
      discordPCs.add(pc);
      pc.addEventListener('track', (ev) => {
        if (ev && ev.track && ev.track.kind === 'video') {
          registerRemoteVideoTrack(ev.track, pc, (ev.streams && ev.streams[0]) || null);
        }
      });
      pc.addEventListener('connectionstatechange', () => {
        const st = pc.connectionState;
        if (st === 'closed' || st === 'failed') {
          discordPCs.delete(pc);
          pruneTracksForPC(pc);
        } else if (st === 'disconnected') {
          setTimeout(() => {
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'closed' || pc.connectionState === 'failed') {
              pruneTracksForPC(pc);
            }
          }, 3000);
        }
      });
      return pc;
    }
    WrappedRTCPeerConnection.prototype = OrigRTCPeerConnection.prototype;
    Object.setPrototypeOf(WrappedRTCPeerConnection, OrigRTCPeerConnection);
    WrappedRTCPeerConnection.__sdWrapped = true;
    window.RTCPeerConnection = WrappedRTCPeerConnection;
    if (window.webkitRTCPeerConnection) {
      window.webkitRTCPeerConnection = WrappedRTCPeerConnection;
    }
  }

  // =========================================================================
  // 5. LOCAL LOOPBACK WEBRTC CAMERA RELAY (discordWin -> flyoutWin)
  // =========================================================================
  function sendToFlyout(msg) {
    if (window.__sdDiscordBridge && typeof window.__sdDiscordBridge.sendRelayToFlyout === 'function') {
      window.__sdDiscordBridge.sendRelayToFlyout(msg);
    }
  }

  function closeRelayPC(notifyClear = false) {
    if (relaySyncTimer) { clearTimeout(relaySyncTimer); relaySyncTimer = null; }
    if (relayStuckTimer) { clearTimeout(relayStuckTimer); relayStuckTimer = null; }
    relayNegotiating = false;
    relayNeedsSync = false;
    relayPendingIce = [];
    relaySenders.clear();
    if (relayPC) {
      try { relayPC.onicecandidate = null; relayPC.onconnectionstatechange = null; relayPC.close(); } catch (e) {}
      relayPC = null;
    }
    if (notifyClear && relaySessionId) {
      sendToFlyout({ type: 'clear', sessionId: relaySessionId });
    }
  }

  function buildRelayMeta() {
    const meta = {};
    const transceivers = (relayPC && typeof relayPC.getTransceivers === 'function') ? relayPC.getTransceivers() : [];
    let idx = 1;
    for (const [trackId, info] of relaySenders.entries()) {
      const rec = remoteVideoTracks.get(trackId);
      const trans = transceivers.find(t => t.sender === info.sender);
      meta[info.relayStream.id] = {
        streamId: info.relayStream.id,
        mid: trans && trans.mid != null ? String(trans.mid) : '',
        trackId,
        name: (rec && rec.name) ? rec.name : ('Camera ' + idx)
      };
      idx++;
    }
    return meta;
  }

  function sendRelayMetaOnly() {
    if (!relaySessionId || !relayPC) return;
    sendToFlyout({
      type: 'meta',
      sessionId: relaySessionId,
      meta: buildRelayMeta()
    });
  }

  function createRelayPC(sessionId) {
    closeRelayPC(false);
    relaySessionId = sessionId;
    if (typeof OrigRTCPeerConnection !== 'function') return null;

    const pc = new OrigRTCPeerConnection({ iceServers: [] });
    pc.onicecandidate = (ev) => {
      if (ev.candidate && relayPC === pc && relaySessionId === sessionId) {
        sendToFlyout({
          type: 'ice',
          sessionId,
          candidate: typeof ev.candidate.toJSON === 'function' ? ev.candidate.toJSON() : {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex
          }
        });
      }
    };
    pc.onconnectionstatechange = () => {
      if (relayPC !== pc) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        const sid = relaySessionId;
        closeRelayPC(false);
        if (sid && getActiveRemoteEntries().length > 0) {
          setTimeout(() => {
            if (relaySessionId === sid && !relayPC) {
              createRelayPC(sid);
              scheduleRelaySync(50);
            }
          }, 400);
        }
      }
    };
    relayPC = pc;
    return pc;
  }

  function scheduleRelaySync(delayMs = 120) {
    if (!relaySessionId) return;
    if (relaySyncTimer) clearTimeout(relaySyncTimer);
    relaySyncTimer = setTimeout(() => {
      relaySyncTimer = null;
      syncRelayTracks();
    }, delayMs);
  }

  async function syncRelayTracks() {
    if (!relaySessionId) return;
    const activeEntries = getActiveRemoteEntries();

    if (activeEntries.length === 0) {
      if (relayPC) closeRelayPC(true);
      else sendToFlyout({ type: 'clear', sessionId: relaySessionId });
      return;
    }

    if (relayNegotiating) {
      relayNeedsSync = true;
      return;
    }

    if (!relayPC || relayPC.signalingState === 'closed') {
      createRelayPC(relaySessionId);
    }
    if (!relayPC) return;

    const activeIds = new Set(activeEntries.map(e => e.track.id));
    let changed = false;

    // Remove senders for tracks that are no longer active
    for (const [trackId, info] of Array.from(relaySenders.entries())) {
      if (!activeIds.has(trackId)) {
        try { relayPC.removeTrack(info.sender); } catch (e) {}
        relaySenders.delete(trackId);
        changed = true;
      }
    }

    // Add senders for newly active remote video tracks (each in its own MediaStream for 1-to-1 stream.id mapping)
    for (const rec of activeEntries) {
      if (!relaySenders.has(rec.track.id)) {
        try {
          const relayStream = new MediaStream([rec.track]);
          const sender = relayPC.addTrack(rec.track, relayStream);
          relaySenders.set(rec.track.id, { sender, relayStream });
          changed = true;
        } catch (e) {}
      }
    }

    if (!changed && relayPC.localDescription && relayPC.remoteDescription) {
      sendRelayMetaOnly();
      return;
    }

    relayNegotiating = true;
    relayNeedsSync = false;
    const sid = relaySessionId;
    const pc = relayPC;

    if (relayStuckTimer) clearTimeout(relayStuckTimer);
    relayStuckTimer = setTimeout(() => {
      if (relayNegotiating && relayPC === pc) {
        relayNegotiating = false;
        closeRelayPC(false);
        if (relaySessionId === sid && getActiveRemoteEntries().length > 0) {
          createRelayPC(sid);
          scheduleRelaySync(150);
        }
      }
    }, 5000);

    try {
      const offer = await pc.createOffer();
      if (relayPC !== pc || relaySessionId !== sid) return;
      await pc.setLocalDescription(offer);
      sendToFlyout({
        type: 'offer',
        sessionId: sid,
        sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
        meta: buildRelayMeta()
      });
    } catch (e) {
      relayNegotiating = false;
      if (relayStuckTimer) { clearTimeout(relayStuckTimer); relayStuckTimer = null; }
    }
  }

  async function handleRelayFromFlyout(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      const sid = String(msg.sessionId || '');
      if (!sid) return;
      closeRelayPC(false);
      relaySessionId = sid;
      scanVideoElementsFallback();
      const active = getActiveRemoteEntries();
      if (active.length > 0) {
        createRelayPC(sid);
        scheduleRelaySync(40);
      } else {
        sendToFlyout({ type: 'clear', sessionId: sid });
      }
      return;
    }

    if (msg.type === 'stop') {
      if (!msg.sessionId || msg.sessionId === relaySessionId) {
        closeRelayPC(false);
        relaySessionId = '';
      }
      return;
    }

    if (msg.sessionId !== relaySessionId || !relayPC) return;

    if (msg.type === 'answer' && msg.sdp) {
      try {
        if (relayPC.signalingState === 'have-local-offer') {
          await relayPC.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          const queued = relayPendingIce.splice(0, relayPendingIce.length);
          for (const cand of queued) {
            try { await relayPC.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {}
          }
        }
      } catch (e) {}
      relayNegotiating = false;
      if (relayStuckTimer) { clearTimeout(relayStuckTimer); relayStuckTimer = null; }
      if (relayNeedsSync) {
        relayNeedsSync = false;
        scheduleRelaySync(60);
      }
      return;
    }

    if (msg.type === 'ice' && msg.candidate) {
      if (relayPC.remoteDescription) {
        try { await relayPC.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch (e) {}
      } else {
        relayPendingIce.push(msg.candidate);
      }
    }
  }

  if (window.__sdDiscordBridge && typeof window.__sdDiscordBridge.onRelayFromFlyout === 'function') {
    window.__sdDiscordBridge.onRelayFromFlyout(handleRelayFromFlyout);
  }

  // =========================================================================
  // 6. SYSTEM AUDIO & HARDWARE SPEAKER ROUTING
  // =========================================================================
  async function findSystemAudioDeviceId(preferredLabel) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter(d => d.kind === 'audioinput');
      const needles = [
        String(preferredLabel || '').toLowerCase(),
        'streamingdevice_system_audio',
        'streamingdevice system audio',
        'sd_discord_sys_audio'
      ].filter(Boolean);
      for (const n of needles) {
        const hit = inputs.find(d => (d.label || '').toLowerCase().includes(n));
        if (hit) return hit.deviceId;
      }
    } catch (e) {}
    return '';
  }

  async function resolveHwOutputId(hwSinkDesc) {
    if (!hwSinkDesc || !navigator.mediaDevices) return '';
    if (hwSinkDesc === lastHwSinkDesc && cachedHwOutputId) return cachedHwOutputId;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter(d => d.kind === 'audiooutput');
      const target = hwSinkDesc.toLowerCase();
      const hit = outputs.find(d => (d.label || '').toLowerCase().includes(target))
        || outputs.find(d => d.deviceId !== 'default' && d.deviceId !== 'communications' && !(d.label || '').toLowerCase().includes('streamingdevice_app_audio'));
      cachedHwOutputId = hit ? hit.deviceId : '';
      lastHwSinkDesc = hwSinkDesc;
      return cachedHwOutputId;
    } catch (e) {}
    return '';
  }

  async function routeDiscordAudioToHardwareSink(hwSinkDesc) {
    if (!hwSinkDesc || !navigator.mediaDevices) return;
    const outId = await resolveHwOutputId(hwSinkDesc);
    if (!outId) return;
    try {
      const els = document.querySelectorAll('audio, video');
      for (const el of els) {
        if (typeof el.setSinkId === 'function' && el.sinkId !== outId) {
          el.setSinkId(outId).catch(() => {});
        }
      }
    } catch (e) {}
  }

  // Hook HTMLMediaElement.prototype.play so even detached new Audio() voice playback gets routed
  try {
    const origPlay = HTMLMediaElement.prototype.play;
    if (typeof origPlay === 'function' && !origPlay.__sdAudioPatched) {
      const wrappedPlay = function (...args) {
        try {
          const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
          if (cfg.echoFree && cfg.hwSinkDesc && cachedHwOutputId && typeof this.setSinkId === 'function' && this.sinkId !== cachedHwOutputId) {
            this.setSinkId(cachedHwOutputId).catch(() => {});
          }
        } catch (e) {}
        return origPlay.apply(this, args);
      };
      wrappedPlay.__sdAudioPatched = true;
      HTMLMediaElement.prototype.play = wrappedPlay;
    }
  } catch (e) {}

  // =========================================================================
  // 7. MEDIA DEVICES PATCH (getUserMedia + gesture-safe getDisplayMedia)
  // =========================================================================
  function patchMediaDevices() {
    if (!navigator.mediaDevices) return;

    // 1. Honor selected USB mic / camera in getUserMedia and track own local camera IDs
    if (typeof navigator.mediaDevices.getUserMedia === 'function' && !navigator.mediaDevices.getUserMedia.__sdPatched) {
      const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const wrappedGUM = async function (constraints) {
        let isInternal = false;
        let finalConstraints = constraints;
        if (constraints && typeof constraints === 'object' && constraints.__sdInternal) {
          isInternal = true;
          finalConstraints = Object.assign({}, constraints);
          delete finalConstraints.__sdInternal;
        } else if (constraints && typeof constraints === 'object') {
          const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
          const next = Object.assign({}, constraints);
          if (next.audio && cfg.micDeviceId) {
            if (next.audio === true) next.audio = { deviceId: { ideal: cfg.micDeviceId } };
            else if (typeof next.audio === 'object' && !next.audio.deviceId) {
              next.audio = Object.assign({}, next.audio, { deviceId: { ideal: cfg.micDeviceId } });
            }
          }
          if (next.video && cfg.camDeviceId) {
            if (next.video === true) next.video = { deviceId: { ideal: cfg.camDeviceId } };
            else if (typeof next.video === 'object' && !next.video.deviceId) {
              next.video = Object.assign({}, next.video, { deviceId: { ideal: cfg.camDeviceId } });
            }
          }
          finalConstraints = next;
        }
        const stream = await origGUM(finalConstraints);
        if (!isInternal && stream && typeof stream.getVideoTracks === 'function') {
          for (const vt of stream.getVideoTracks()) {
            localCameraTrackIds.add(vt.id);
            vt.addEventListener('ended', () => localCameraTrackIds.delete(vt.id));
          }
        }
        return stream;
      };
      wrappedGUM.__sdPatched = true;
      navigator.mediaDevices.getUserMedia = wrappedGUM;
    }

    // 2. Gesture-safe getDisplayMedia wrapper: calls origGDM immediately with zero prior awaits!
    if (typeof navigator.mediaDevices.getDisplayMedia === 'function' && !navigator.mediaDevices.getDisplayMedia.__sdPatched) {
      const origGDM = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      const wrappedGDM = async function () {
        const bridge = window.__sdDiscordBridge;
        const cfg = bridge ? bridge.getConfig() : { resolution: 1080, fps: 30, includeAudio: true, echoFree: true };
        let stream;
        try {
          stream = await origGDM({ video: true, audio: false });
        } catch (err) {
          if (bridge) bridge.reportError('Screen capture failed: ' + (err && err.message ? err.message : String(err)));
          throw err;
        }

        stopCompanionAudio();
        activeDisplayStream = stream;

        const vTrack = stream.getVideoTracks()[0];
        if (vTrack) {
          const targetH = Number(cfg.resolution) === 720 ? 720 : 1080;
          const targetW = targetH === 720 ? 1280 : 1920;
          const targetFps = Number(cfg.fps) === 60 ? 60 : 30;
          try {
            await vTrack.applyConstraints({ width: { ideal: targetW }, height: { ideal: targetH }, frameRate: { ideal: targetFps } });
          } catch (e) {}

          vTrack.addEventListener('ended', () => {
            stopCompanionAudio();
            if (activeDisplayStream === stream) activeDisplayStream = null;
            if (bridge) bridge.notifyStreamEnded();
            reportNow();
          });
        }

        if (cfg.includeAudio) {
          if (cfg.echoFree && cfg.hwSinkDesc) {
            routeDiscordAudioToHardwareSink(cfg.hwSinkDesc);
          }
          const devId = await findSystemAudioDeviceId(cfg.audioSourceLabel);
          if (devId) {
            try {
              const audioStream = await navigator.mediaDevices.getUserMedia({
                __sdInternal: true,
                video: false,
                audio: {
                  deviceId: { exact: devId },
                  echoCancellation: false,
                  noiseSuppression: false,
                  autoGainControl: false,
                  channelCount: 2,
                  sampleRate: 48000
                }
              });
              activeAudioStream = audioStream;
              for (const aTrack of audioStream.getAudioTracks()) {
                stream.addTrack(aTrack);
              }
            } catch (e) {
              if (bridge) bridge.reportError('Video live, but system audio could not attach: ' + (e && e.message ? e.message : String(e)));
            }
          }
        }

        setTimeout(reportNow, 150);
        return stream;
      };
      wrappedGDM.__sdPatched = true;
      navigator.mediaDevices.getDisplayMedia = wrappedGDM;
    }
  }

  // =========================================================================
  // 8. SEMANTIC DISCORD UI HELPERS (RESILIENT TO CSS CLASS RENAMES)
  // =========================================================================
  function findButtonByLabels(labels, excludeRe) {
    const btns = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'));
    for (const label of labels) {
      const low = label.toLowerCase();
      const exact = btns.find(b => {
        const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        if (excludeRe && excludeRe.test(a)) return false;
        return a === low;
      });
      if (exact) return exact;
    }
    for (const label of labels) {
      const low = label.toLowerCase();
      const partial = btns.find(b => {
        const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        if (excludeRe && excludeRe.test(a)) return false;
        return a.includes(low);
      });
      if (partial) return partial;
    }
    return null;
  }

  function findVoiceStatusLink(disconnectBtn) {
    // Strategy 1 (CSS-independent): walk up from the Disconnect button to find the /channels/<g>/<c> link
    let el = disconnectBtn ? disconnectBtn.parentElement : null;
    for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
      const link = el.querySelector('a[href^="/channels/"]');
      if (link) return link;
    }
    // Strategy 2: fallback selector
    return document.querySelector('[class*="rtcConnectionStatus"] a[href*="/channels/"], [class*="connection_"] a[href*="/channels/"]');
  }

  function ensureViewingVoiceStage(preferredPath) {
    const disconnectBtn = findButtonByLabels(['Disconnect', 'Leave Voice']);
    const rtcLink = findVoiceStatusLink(disconnectBtn);
    const targetHref = (rtcLink && rtcLink.getAttribute('href')) || preferredPath || lastConnectedPath || '';
    if (targetHref && /^\\/channels\\/\\d+\\/\\d+/.test(targetHref)) {
      lastConnectedPath = targetHref;
      if (location.pathname !== targetHref) {
        if (rtcLink) {
          try { rtcLink.click(); } catch (e) {}
        } else {
          const direct = document.querySelector('a[href="' + targetHref + '"]');
          if (direct) try { direct.click(); } catch (e) {}
        }
      }
    }
  }

  function readStatus() {
    const disconnectBtn = findButtonByLabels(['Disconnect', 'Leave Voice']);
    const muteBtn = findButtonByLabels(['Mute', 'Unmute'], /server|stream|video/i);
    const deafenBtn = findButtonByLabels(['Deafen', 'Undeafen'], /server/i);
    const stopStreamBtn = findButtonByLabels(['Stop Streaming']);
    const camOffBtn = findButtonByLabels(['Turn Off Camera', 'Disable Video']);
    const camOnBtn = findButtonByLabels(['Turn On Camera', 'Enable Video']);
    const voicePcActive = hasActiveDiscordVoicePC();
    const activeRemoteCams = getActiveRemoteEntries();
    const streaming = isStreamLive() || Boolean(stopStreamBtn);
    const inVoice = Boolean(disconnectBtn || camOnBtn || camOffBtn || streaming || voicePcActive || activeRemoteCams.length > 0);
    const onChannelsUrl = /\\/channels\\//i.test(location.pathname || '');
    const loggedIn = Boolean(
      onChannelsUrl
      || muteBtn
      || deafenBtn
      || document.querySelector('[aria-label="User Settings"], [data-list-item-id^="guildsnav___"], nav a[href^="/channels/"]')
    );

    let channelName = '';
    let guildName = '';
    if (inVoice) {
      const rtcLink = findVoiceStatusLink(disconnectBtn);
      if (rtcLink) {
        const href = rtcLink.getAttribute('href') || '';
        if (/^\\/channels\\/\\d+\\/\\d+/.test(href)) lastConnectedPath = href;
        const text = (rtcLink.textContent || '').trim();
        if (text.includes(' / ')) {
          const parts = text.split(' / ');
          channelName = parts[0].trim();
          guildName = parts.slice(1).join(' / ').trim();
        } else {
          channelName = text;
        }
      }
    } else {
      lastConnectedPath = '';
    }

    const muted = Boolean(
      muteBtn && (
        muteBtn.getAttribute('aria-checked') === 'true'
        || (muteBtn.getAttribute('aria-label') || '').toLowerCase() === 'unmute'
      )
    );
    const deafened = Boolean(
      deafenBtn && (
        deafenBtn.getAttribute('aria-checked') === 'true'
        || (deafenBtn.getAttribute('aria-label') || '').toLowerCase() === 'undeafen'
      )
    );
    const cameraOn = Boolean(camOffBtn);

    return {
      loggedIn,
      inVoice,
      channelName,
      guildName,
      streaming,
      muted,
      deafened,
      cameraOn,
      activeCameras: activeRemoteCams.length,
      cameraNames: activeRemoteCams.map((r, i) => r.name || ('Camera ' + (i + 1))),
      audioAttached: Boolean(activeAudioStream && activeAudioStream.getAudioTracks().some(t => t.readyState === 'live'))
    };
  }

  function reportNow() {
    patchMediaDevices();
    scanVideoElementsFallback();
    const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
    if (cfg.echoFree && cfg.hwSinkDesc) {
      routeDiscordAudioToHardwareSink(cfg.hwSinkDesc);
    }
    const status = readStatus();
    // If in voice and not currently looking at the voice stage (and not manually browsing Raw Discord),
    // navigate Discord's SPA to the stage so Discord's SFU stays subscribed to all remote cameras!
    if (!cfg.docked && status.inVoice && lastConnectedPath && location.pathname !== lastConnectedPath) {
      ensureViewingVoiceStage(lastConnectedPath);
    }
    if (!status.inVoice && !hasActiveDiscordVoicePC() && remoteVideoTracks.size > 0) {
      for (const rec of remoteVideoTracks.values()) {
        if (rec.muteTimer) clearTimeout(rec.muteTimer);
      }
      remoteVideoTracks.clear();
      closeRelayPC(true);
    }
    if (window.__sdDiscordBridge) {
      window.__sdDiscordBridge.reportStatus(status);
    }
  }

  // =========================================================================
  // 9. ACTIONS EXPOSED TO backend.js
  // =========================================================================
  window.__sdDiscordActions = {
    listGuilds: () => {
      try {
        const guilds = [];
        const seen = new Set();
        const addGuild = (rawId, el) => {
          if (!/^\\d+$/.test(rawId) || seen.has(rawId)) return;
          seen.add(rawId);
          const rawName = el.getAttribute('data-dnd-name')
            || el.getAttribute('aria-label')
            || (el.querySelector('img') && el.querySelector('img').getAttribute('alt'))
            || (el.textContent || '').trim()
            || ('Server ' + rawId.slice(-4));
          const name = rawName
            .replace(/,\\s*\\d+\\s+unread.*$/i, '')
            .replace(/,\\s*\\d+\\s+mention.*$/i, '')
            .trim();
          const img = el.querySelector('img');
          const icon = img ? (img.getAttribute('src') || '') : '';
          guilds.push({ id: rawId, name: name || ('Server ' + rawId.slice(-4)), icon });
        };

        for (const el of Array.from(document.querySelectorAll('[data-list-item-id^="guildsnav___"]'))) {
          const rawId = (el.getAttribute('data-list-item-id') || '').replace('guildsnav___', '');
          addGuild(rawId, el);
        }
        if (guilds.length === 0) {
          for (const a of Array.from(document.querySelectorAll('nav a[href^="/channels/"]'))) {
            const m = (a.getAttribute('href') || '').match(/^\\/channels\\/(\\d+)/);
            if (m) addGuild(m[1], a);
          }
        }
        return { ok: true, guilds };
      } catch (e) {
        return { ok: false, guilds: [], message: e.message };
      }
    },

    listVoiceChannels: async (guildId) => {
      try {
        const gid = String(guildId || '').trim();
        if (!/^\\d+$/.test(gid)) return { ok: false, channels: [], message: 'Invalid server ID' };
        const guildEl = document.querySelector('[data-list-item-id="guildsnav___' + gid + '"]')
          || document.querySelector('nav a[href^="/channels/' + gid + '"]');
        if (guildEl) {
          guildEl.click();
          await new Promise(r => setTimeout(r, 650));
        }

        const channels = [];
        const seen = new Set();
        const tryAddChannel = (cid, el) => {
          if (!/^\\d+$/.test(cid) || seen.has(cid)) return;
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          const parentAria = (el.parentElement && el.parentElement.getAttribute('aria-label') || '').toLowerCase();
          const hasVoiceIcon = Boolean(el.querySelector('svg path[d*="11.383"], svg path[d*="M12 3a1 1 0 0 0-1-1"]'));
          const isVoice = aria.includes('voice')
            || parentAria.includes('voice')
            || aria.includes('stage')
            || hasVoiceIcon;
          if (!isVoice) return;
          seen.add(cid);
          let name = '';
          const nameNode = el.querySelector('[class*="name_"], [class*="channelName_"]');
          if (nameNode) name = (nameNode.textContent || '').trim();
          if (!name) {
            name = (el.getAttribute('aria-label') || el.textContent || '')
              .replace(/\\s*\\(voice channel\\).*$/i, '')
              .replace(/\\s*\\(stage channel\\).*$/i, '')
              .replace(/,\\s*voice channel.*$/i, '')
              .replace(/,\\s*\\d+\\s+user.*$/i, '')
              .trim();
          }
          channels.push({ id: cid, guildId: gid, name: name || ('Voice ' + cid.slice(-4)) });
        };

        for (const el of Array.from(document.querySelectorAll('[data-list-item-id^="channels___"]'))) {
          const cid = (el.getAttribute('data-list-item-id') || '').replace('channels___', '');
          tryAddChannel(cid, el);
        }
        if (channels.length === 0) {
          for (const a of Array.from(document.querySelectorAll('a[href^="/channels/' + gid + '/"]'))) {
            const m = (a.getAttribute('href') || '').match(/^\\/channels\\/\\d+\\/(\\d+)/);
            if (m) tryAddChannel(m[1], a);
          }
        }
        return { ok: true, guildId: gid, channels };
      } catch (e) {
        return { ok: false, channels: [], message: e.message };
      }
    },

    joinChannel: async (opts) => {
      try {
        const gid = String((opts && opts.guildId) || '').trim();
        const cid = String((opts && opts.channelId) || '').trim();
        if (!/^\\d+$/.test(gid) || !/^\\d+$/.test(cid)) {
          return { ok: false, message: 'Select a server and voice channel first.' };
        }
        const guildEl = document.querySelector('[data-list-item-id="guildsnav___' + gid + '"]')
          || document.querySelector('nav a[href^="/channels/' + gid + '"]');
        if (guildEl) {
          guildEl.click();
          await new Promise(r => setTimeout(r, 450));
        }
        const chEl = document.querySelector('[data-list-item-id="channels___' + cid + '"]')
          || document.querySelector('a[href="/channels/' + gid + '/' + cid + '"]');
        if (!chEl) {
          return { ok: false, message: 'Voice channel not found. Click Refresh and try again.' };
        }
        const targetPath = '/channels/' + gid + '/' + cid;
        lastConnectedPath = targetPath;
        chEl.click();

        // Wait up to 8s for voice connection to establish
        for (let i = 0; i < 16; i++) {
          await new Promise(r => setTimeout(r, 500));
          const st = readStatus();
          if (st.inVoice) {
            // Ensure Discord's Call Stage (/channels/<gid>/<cid>) is active so remote cameras stream
            if (location.pathname !== targetPath) {
              ensureViewingVoiceStage(targetPath);
              await new Promise(r => setTimeout(r, 250));
              if (location.pathname !== targetPath) {
                try { chEl.click(); } catch (e) {}
              }
            }
            reportNow();
            return { ok: true, inVoice: true };
          }
        }
        reportNow();
        return { ok: false, message: 'Timed out waiting for Discord voice connection.' };
      } catch (e) {
        return { ok: false, message: e.message };
      }
    },

    clickShareScreenNow: () => {
      if (isStreamLive()) return { ok: true, already: true };
      const btn = findButtonByLabels(
        ['Share Your Screen', 'Share Screen', 'Start Streaming'],
        /full\\s*screen|exit|stop/i
      );
      if (!btn) {
        return { ok: false, notFound: true, message: 'Share Screen button not found yet — make sure you are connected to a Voice Channel.' };
      }
      btn.click();
      setTimeout(reportNow, 800);
      return { ok: true };
    },

    confirmGoLiveModal: () => {
      if (isStreamLive()) return { ok: true, live: true };
      const modalBtns = Array.from(document.querySelectorAll('[role="dialog"] button, [class*="modal"] button'));
      const confirmBtn = modalBtns.find(b => /^(go live|share|start stream)$/i.test((b.textContent || '').trim()));
      if (confirmBtn) {
        confirmBtn.click();
        setTimeout(reportNow, 800);
        return { ok: true, confirmed: true };
      }
      return { ok: true, confirmed: false, live: isStreamLive() };
    },

    stopStream: () => {
      stopCompanionAudio();
      if (activeDisplayStream) {
        try { activeDisplayStream.getTracks().forEach(t => t.stop()); } catch (e) {}
        activeDisplayStream = null;
      }
      const btn = findButtonByLabels(['Stop Streaming']);
      if (btn) btn.click();
      if (window.__sdDiscordBridge) window.__sdDiscordBridge.notifyStreamEnded();
      setTimeout(reportNow, 300);
      return { ok: true };
    },

    toggleCamera: () => {
      const btn = findButtonByLabels(
        ['Turn Off Camera', 'Turn On Camera', 'Disable Video', 'Enable Video'],
        /settings|preview|background/i
      );
      if (!btn) return { ok: false, message: 'Join a Voice Channel first.' };
      btn.click();
      setTimeout(reportNow, 350);
      return { ok: true };
    },

    toggleMute: () => {
      const btn = findButtonByLabels(['Mute', 'Unmute'], /server|stream|video/i);
      if (!btn) return { ok: false, message: 'Sign in to Discord first.' };
      btn.click();
      setTimeout(reportNow, 200);
      return { ok: true };
    },

    toggleDeafen: () => {
      const btn = findButtonByLabels(['Deafen', 'Undeafen'], /server/i);
      if (!btn) return { ok: false, message: 'Sign in to Discord first.' };
      btn.click();
      setTimeout(reportNow, 200);
      return { ok: true };
    },

    disconnect: () => {
      window.__sdDiscordActions.stopStream();
      const btn = findButtonByLabels(['Disconnect', 'Leave Voice']);
      if (btn) btn.click();
      lastConnectedPath = '';
      for (const rec of remoteVideoTracks.values()) {
        if (rec.muteTimer) clearTimeout(rec.muteTimer);
      }
      remoteVideoTracks.clear();
      closeRelayPC(true);
      setTimeout(reportNow, 350);
      return { ok: true };
    },

    listDevices: async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const mics = all
          .filter(d => d.kind === 'audioinput'
            && !(d.label || '').toLowerCase().includes('streamingdevice_system_audio')
            && !(d.label || '').toLowerCase().includes('sd_discord_sys_audio'))
          .map(d => ({ deviceId: d.deviceId, label: d.label || 'Microphone' }));
        const cams = all
          .filter(d => d.kind === 'videoinput')
          .map(d => ({ deviceId: d.deviceId, label: d.label || 'USB Camera' }));
        return { ok: true, mics, cams };
      } catch (e) {
        return { ok: false, mics: [], cams: [], message: e.message };
      }
    }
  };

  patchMediaDevices();
  setInterval(reportNow, 1500);
  setTimeout(reportNow, 800);
})();
`;

function injectMainWorldHook() {
  webFrame.executeJavaScript(MAIN_WORLD_HOOK, true).catch((err) => {
    console.error('[discord-preload] Hook injection error:', err);
  });
}

// Run immediately at preload start BEFORE Discord's own JS bundles initialize!
injectMainWorldHook();
window.addEventListener('DOMContentLoaded', injectMainWorldHook);
window.addEventListener('load', injectMainWorldHook);

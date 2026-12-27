/**
 * discord-stream/discord-preload.js (v4.0.0 — Display-Only Edition)
 * Lean, resilient WebRTC & Discord Web automation hook.
 *
 * Design:
 * - TV is strictly DISPLAY-ONLY & DEAFENED BY DEFAULT:
 *   - No host microphone (always returns pure digital silence to Discord voice)
 *   - No host camera (camera requests rejected cleanly)
 *   - Auto-deafens upon joining VC (paired with Chromium setAudioMuted(true) in backend.js)
 * - Streams full TV display + 48kHz stereo TV audio (`StreamingDevice_System_Audio`)
 *   via gesture-safe `getDisplayMedia`.
 * - Relays remote participants' live cameras over a localhost WebRTC loopback to the
 *   floating overlay popup, plus tracks voice-only participants & real-time speaking
 *   rings via Discord's Voice Gateway WebSocket + SDP + DOM.
 */
const { contextBridge, ipcRenderer, webFrame } = require('electron');

let currentConfig = {
  resolution: 1080,
  fps: 30,
  includeAudio: true,
  docked: false,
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
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'visible' });
    const origDocAdd = Document.prototype.addEventListener;
    Document.prototype.addEventListener = function (type, listener, options) {
      if (type === 'visibilitychange') return;
      return origDocAdd.call(this, type, listener, options);
    };
  } catch (e) {}

  // =========================================================================
  // 2. CORE STATE
  // =========================================================================
  let activeDisplayStream = null;
  let activeAudioStream = null;
  let lastConnectedPath = '';
  let silentMicCtx = null;
  let origGumRef = null;
  let pollTimer = null;
  let quickStatusTimer = null;

  const discordPCs = new Set();
  const remoteVideoTracks = new Map(); // trackId -> { track, pc, stream, active, muteTimer, userId, name }

  // Voice Gateway + SDP ground-truth participant tracking
  let selfUserId = '';
  const voiceUserIds = new Set();
  const voiceSpeakingMap = new Map();
  const voiceVideoUsers = new Set();
  const ssrcToUserId = new Map();
  const trackIdToUserId = new Map();
  const userDirectory = new Map();

  // Local loopback WebRTC camera relay (discordWin -> flyoutWin)
  const OrigRTCPeerConnection = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  let relaySessionId = '';
  let relayPC = null;
  let relayNegotiating = false;
  let relayNeedsSync = false;
  let relaySyncTimer = null;
  let relayStuckTimer = null;
  let relayPendingIce = [];
  let lastSentMetaSig = '';
  const relaySenders = new Map(); // trackId -> { sender, transceiver, relayStream }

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
    return Boolean(activeDisplayStream && activeDisplayStream.getTracks().some(t => t.id === track.id));
  }

  function scheduleQuickStatus() {
    if (quickStatusTimer) return;
    quickStatusTimer = setTimeout(() => {
      quickStatusTimer = null;
      reportNow();
    }, 80);
  }

  function createSilentMicTrack() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioCtx !== 'function') return null;
    try {
      if (!silentMicCtx || silentMicCtx.state === 'closed') silentMicCtx = new AudioCtx();
      if (silentMicCtx.state === 'suspended' && typeof silentMicCtx.resume === 'function') {
        silentMicCtx.resume().catch(() => {});
      }
      const osc = silentMicCtx.createOscillator();
      const gain = silentMicCtx.createGain();
      gain.gain.value = 0;
      const dest = silentMicCtx.createMediaStreamDestination();
      osc.connect(gain);
      gain.connect(dest);
      osc.start();
      const track = dest.stream.getAudioTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          try { osc.stop(); osc.disconnect(); gain.disconnect(); } catch (e) {}
        });
      }
      return track || null;
    } catch (e) {
      return null;
    }
  }

  function hasActiveDiscordVoicePC() {
    for (const pc of Array.from(discordPCs)) {
      const st = pc.connectionState || pc.iceConnectionState || '';
      if (st === 'closed' || st === 'failed') {
        discordPCs.delete(pc);
        continue;
      }
      if (st === 'connected' || st === 'completed' || st === 'connecting' || st === 'checking') {
        return true;
      }
    }
    return false;
  }

  // =========================================================================
  // 3. VOICE GATEWAY WEBSOCKET + SDP + DOM PARTICIPANT TRACKING
  // =========================================================================
  function extractUserIdFromUrl(url) {
    const m = String(url || '').match(/\\/(?:avatars|users)\\/(\\d{17,20})\\//);
    return m ? m[1] : '';
  }

  function cleanDiscordName(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s
      .replace(/['\\u2019]s\\s+(video|camera|stream|screen)\\b.*$/i, '')
      .replace(/\\s*\\((video|camera|stream|voice|live|voice channel|stage channel)\\).*$/i, '')
      .replace(/,\\s*(speaking|muted|deafened|camera|video|live|streaming|server muted|server deafened|suppressed|requested to speak).*$/i, '')
      .replace(/^watch\\s+/i, '')
      .trim();
    if (!s || s.length > 42) return '';
    if (/^(live|hd|sd|fps|1080p|720p|480p|30\\s*fps|60\\s*fps|mute|unmute|deafen|undeafen|disconnect|leave|leave voice|video|camera|stream|screen|pop out|full screen|exit full screen|more options|settings|user settings|watch stream|join stream|stop streaming|share your screen|turn on camera|turn off camera|soundboard|activities|show chat|hide chat|grid|focus|members|show members|hide members|noise suppression|online|idle|do not disturb|invisible|offline|voice connected|rtc connected)$/i.test(s)) {
      return '';
    }
    return s;
  }

  function rememberUser(userId, name, avatar) {
    if (!userId) return;
    const prev = userDirectory.get(userId) || { name: '', avatar: '' };
    const clean = cleanDiscordName(name);
    userDirectory.set(userId, { name: clean || prev.name, avatar: avatar || prev.avatar });
  }

  // Passive observer on Discord Voice Gateway (*.discord.media)
  try {
    const OrigWebSocket = window.WebSocket;
    if (typeof OrigWebSocket === 'function' && !OrigWebSocket.__sdWrapped) {
      function WrappedWebSocket(url, protocols) {
        const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
        if (/\\.discord\\.media/i.test(String(url || ''))) {
          const origSend = ws.send.bind(ws);
          ws.send = function (data) {
            try {
              if (typeof data === 'string' && data.startsWith('{')) {
                const parsed = JSON.parse(data);
                if (parsed && parsed.op === 0 && parsed.d && parsed.d.user_id) {
                  selfUserId = String(parsed.d.user_id);
                }
              }
            } catch (e) {}
            return origSend(data);
          };

          ws.addEventListener('message', (ev) => {
            if (!ev || typeof ev.data !== 'string' || !ev.data.startsWith('{')) return;
            try {
              const msg = JSON.parse(ev.data);
              if (!msg || typeof msg.op !== 'number') return;
              const d = msg.d || {};
              if (msg.op === 2) {
                voiceUserIds.clear();
                voiceSpeakingMap.clear();
                voiceVideoUsers.clear();
                ssrcToUserId.clear();
              } else if ((msg.op === 11 || msg.op === 18 || msg.op === 20) && Array.isArray(d.user_ids)) {
                for (const uid of d.user_ids) { if (uid) voiceUserIds.add(String(uid)); }
                scheduleQuickStatus();
              } else if (msg.op === 13 && d.user_id) {
                const uid = String(d.user_id);
                voiceUserIds.delete(uid);
                voiceSpeakingMap.delete(uid);
                voiceVideoUsers.delete(uid);
                scheduleQuickStatus();
              } else if (msg.op === 5 && d.user_id) {
                const uid = String(d.user_id);
                voiceUserIds.add(uid);
                voiceSpeakingMap.set(uid, Boolean(d.speaking));
                if (d.ssrc) ssrcToUserId.set(String(d.ssrc), uid);
                scheduleQuickStatus();
              } else if (msg.op === 12 && d.user_id) {
                const uid = String(d.user_id);
                voiceUserIds.add(uid);
                let hasVid = false;
                if (d.video_ssrc && Number(d.video_ssrc) > 0) {
                  ssrcToUserId.set(String(d.video_ssrc), uid);
                  hasVid = true;
                }
                if (Array.isArray(d.streams)) {
                  for (const s of d.streams) {
                    if (s && s.ssrc && Number(s.ssrc) > 0) {
                      ssrcToUserId.set(String(s.ssrc), uid);
                      if (s.active !== false) hasVid = true;
                    }
                    if (s && s.rtx_ssrc && Number(s.rtx_ssrc) > 0) ssrcToUserId.set(String(s.rtx_ssrc), uid);
                  }
                }
                if (hasVid) voiceVideoUsers.add(uid);
                else voiceVideoUsers.delete(uid);
                scheduleQuickStatus();
              }
            } catch (e) {}
          });

          ws.addEventListener('close', () => {
            voiceUserIds.clear();
            voiceSpeakingMap.clear();
            voiceVideoUsers.clear();
            ssrcToUserId.clear();
          });
        }
        return ws;
      }
      WrappedWebSocket.prototype = OrigWebSocket.prototype;
      Object.setPrototypeOf(WrappedWebSocket, OrigWebSocket);
      WrappedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
      WrappedWebSocket.OPEN = OrigWebSocket.OPEN;
      WrappedWebSocket.CLOSING = OrigWebSocket.CLOSING;
      WrappedWebSocket.CLOSED = OrigWebSocket.CLOSED;
      WrappedWebSocket.__sdWrapped = true;
      window.WebSocket = WrappedWebSocket;
    }
  } catch (e) {}

  function parseSdpTrackOwners(sdp) {
    if (!sdp || typeof sdp !== 'string') return;
    try {
      const lines = sdp.split(/\\r?\\n/);
      let currentMsidUser = '';
      for (const line of lines) {
        let m = line.match(/^a=msid:(\\S+)\\s+(\\S+)/);
        if (m) {
          const uidMatch = m[1].match(/(\\d{17,20})/) || m[2].match(/(\\d{17,20})/);
          if (uidMatch) {
            currentMsidUser = uidMatch[1];
            trackIdToUserId.set(m[2], currentMsidUser);
            trackIdToUserId.set(m[1], currentMsidUser);
          } else {
            currentMsidUser = '';
          }
          continue;
        }
        m = line.match(/^a=ssrc:(\\d+)\\s+msid:(\\S+)\\s+(\\S+)/);
        if (m) {
          const uid = ssrcToUserId.get(m[1])
            || (m[2].match(/(\\d{17,20})/) && m[2].match(/(\\d{17,20})/)[1])
            || (m[3].match(/(\\d{17,20})/) && m[3].match(/(\\d{17,20})/)[1])
            || currentMsidUser;
          if (uid) {
            trackIdToUserId.set(m[3], uid);
            trackIdToUserId.set(m[2], uid);
          }
        }
      }
    } catch (e) {}
  }

  function isRealAvatarUrl(src) {
    if (!src) return false;
    const s = String(src);
    if (/avatar-decoration|badge-icons|emojis\\/|stickers\\/|role-icons/i.test(s)) return false;
    return /discordapp\\.(com|net)\\/(avatars|embed\\/avatars|guilds\\/\\d+\\/users\\/\\d+\\/avatars)/i.test(s)
      || /discord\\.com\\/assets\\/[a-f0-9]+\\.(png|webp|svg)/i.test(s);
  }

  function extractAvatarUrl(container) {
    if (!container) return '';
    try {
      for (const img of container.querySelectorAll('img[src]')) {
        const src = img.getAttribute('src') || '';
        if (isRealAvatarUrl(src)) return src;
      }
      for (const el of container.querySelectorAll('[style*="url("]')) {
        const bg = (el.style && el.style.backgroundImage) || el.getAttribute('style') || '';
        const m = bg.match(/url\\(["']?(https?:\\/\\/[^"')]+)["']?\\)/i);
        if (m && m[1] && isRealAvatarUrl(m[1])) return m[1];
      }
    } catch (e) {}
    return '';
  }

  function extractNameFromTile(tile) {
    if (!tile) return '';
    try {
      for (const n of tile.querySelectorAll('[class*="overlayTitle" i], [class*="tileTitle" i], [class*="username" i], [class*="nameTag" i], [class*="name_" i]')) {
        if (n.closest('button[aria-label], [role="tooltip"]')) continue;
        const clean = cleanDiscordName(n.textContent || '');
        if (clean) return clean;
      }
      const ariaList = [tile.getAttribute('aria-label'), tile.getAttribute('data-dnd-name')];
      for (const child of tile.querySelectorAll('[aria-label], [data-dnd-name], img[alt]')) {
        if (child.tagName === 'BUTTON' || child.getAttribute('role') === 'button') {
          const al = child.getAttribute('aria-label') || '';
          if (/video|camera|stream/i.test(al)) ariaList.push(al);
        } else {
          ariaList.push(child.getAttribute('aria-label'), child.getAttribute('data-dnd-name'), child.getAttribute('alt'));
        }
      }
      for (const raw of ariaList) {
        const clean = cleanDiscordName(raw);
        if (clean) return clean;
      }
      for (const c of tile.querySelectorAll('span, div')) {
        if (c.children.length > 0 || c.closest('button, [role="button"], [role="tooltip"]')) continue;
        const clean = cleanDiscordName(c.textContent || '');
        if (clean) return clean;
      }
    } catch (e) {}
    return '';
  }

  function guessOwnerForTrack(track, stream) {
    const uidFromSdp = trackIdToUserId.get(track.id) || (stream && trackIdToUserId.get(stream.id)) || '';
    if (uidFromSdp) {
      const dir = userDirectory.get(uidFromSdp);
      if (dir && dir.name) return { name: dir.name, userId: uidFromSdp };
    }
    try {
      for (const v of document.querySelectorAll('video')) {
        const src = v.srcObject;
        if (!src || typeof src.getVideoTracks !== 'function') continue;
        if (!src.getVideoTracks().some(t => t.id === track.id)) continue;
        let el = v.parentElement;
        let topSingle = null;
        for (let d = 0; d < 14 && el && el !== document.body; d++, el = el.parentElement) {
          if (el.querySelectorAll('video').length > 1) break;
          topSingle = el;
          const nm = extractNameFromTile(el);
          if (nm) {
            const av = extractAvatarUrl(el);
            const uid = uidFromSdp || extractUserIdFromUrl(av);
            if (uid) rememberUser(uid, nm, av);
            return { name: nm, userId: uid };
          }
        }
        if (topSingle) {
          const uid = uidFromSdp || extractUserIdFromUrl(extractAvatarUrl(topSingle));
          if (uid && userDirectory.has(uid) && userDirectory.get(uid).name) {
            return { name: userDirectory.get(uid).name, userId: uid };
          }
        }
      }
    } catch (e) {}
    return { name: '', userId: uidFromSdp };
  }

  function detectSelfIdentity() {
    let selfName = '';
    let selfAvatar = '';
    try {
      const settingsBtn = document.querySelector('button[aria-label="User Settings"], [role="button"][aria-label="User Settings"]');
      let el = settingsBtn ? settingsBtn.parentElement : null;
      for (let d = 0; d < 5 && el; d++, el = el.parentElement) {
        if (el.querySelector('button[aria-label="Disconnect"], button[aria-label="Leave Voice"]')) break;
        const av = extractAvatarUrl(el);
        if (av) {
          selfAvatar = av;
          const uid = extractUserIdFromUrl(av);
          if (uid && !selfUserId) selfUserId = uid;
          for (const n of el.querySelectorAll('div, span')) {
            if (n.children.length > 0 || n.closest('button')) continue;
            const clean = cleanDiscordName(n.textContent || '');
            if (clean) { selfName = clean; break; }
          }
          break;
        }
      }
    } catch (e) {}
    return { selfName, selfAvatar, selfId: selfUserId };
  }

  function isElementSpeaking(el) {
    if (!el) return false;
    try {
      if (typeof el.className === 'string' && /speaking/i.test(el.className)) return true;
      if (el.querySelector('[class*="speaking" i]')) return true;
    } catch (e) {}
    return false;
  }

  function isElementMuted(el) {
    if (!el) return false;
    try {
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      if (aria.includes('muted') || aria.includes('deafened')) return true;
      if (el.querySelector('[aria-label*="Muted" i], [aria-label*="Deafened" i]')) return true;
    } catch (e) {}
    return false;
  }

  function scanDomForUserDirectory() {
    try {
      for (const el of document.querySelectorAll('img[src*="/avatars/"], [style*="/avatars/"]')) {
        const src = el.tagName === 'IMG'
          ? (el.getAttribute('src') || '')
          : (((el.style && el.style.backgroundImage) || el.getAttribute('style') || '').match(/url\\(["']?(https?:\\/\\/[^"')]+)["']?\\)/i) || [])[1] || '';
        const uid = extractUserIdFromUrl(src);
        if (!uid) continue;
        let p = el.parentElement;
        for (let d = 0; d < 5 && p; d++, p = p.parentElement) {
          const nm = extractNameFromTile(p);
          if (nm) { rememberUser(uid, nm, src); break; }
        }
      }
    } catch (e) {}
  }

  function readVoiceParticipants(activeRemoteCams, currentChannelName) {
    scanDomForUserDirectory();
    const byKey = new Map();
    const { selfName, selfAvatar, selfId } = detectSelfIdentity();
    const selfNameLow = selfName.toLowerCase();
    const selfAvatarBase = selfAvatar ? selfAvatar.split('?')[0] : '';
    const chNameLow = String(currentChannelName || '').trim().toLowerCase();

    const remoteCamNames = new Set((activeRemoteCams || []).map(r => String((r && r.name) || '').trim().toLowerCase()).filter(Boolean));
    const remoteCamUids = new Set((activeRemoteCams || []).map(r => String((r && r.userId) || '').trim()).filter(Boolean));

    const merge = (raw) => {
      const name = cleanDiscordName(raw.name || '');
      const avatar = String(raw.avatar || '').trim();
      const userId = String(raw.userId || extractUserIdFromUrl(avatar) || '').trim();
      if (!name && !avatar && !userId) return;
      if (name && chNameLow && name.toLowerCase() === chNameLow && !avatar && !userId) return;

      if (userId) rememberUser(userId, name, avatar);
      const dir = userId ? userDirectory.get(userId) : null;
      const finalName = name || (dir && dir.name) || '';
      const finalAvatar = avatar || (dir && dir.avatar) || '';

      const isSelf = Boolean(
        (selfId && userId && userId === selfId)
        || (selfNameLow && finalName && finalName.toLowerCase() === selfNameLow)
        || (selfAvatarBase && finalAvatar && finalAvatar.split('?')[0] === selfAvatarBase)
      );

      let entry = null;
      if (userId) {
        for (const e of byKey.values()) { if (e.userId === userId) { entry = e; break; } }
      }
      if (!entry && finalName) entry = byKey.get(finalName.toLowerCase()) || null;
      if (!entry && finalAvatar) {
        const avBase = finalAvatar.split('?')[0];
        for (const e of byKey.values()) { if (e.avatar && e.avatar.split('?')[0] === avBase) { entry = e; break; } }
      }

      const gwSpeaking = userId ? Boolean(voiceSpeakingMap.get(userId)) : false;
      const gwVideo = userId ? (voiceVideoUsers.has(userId) || remoteCamUids.has(userId)) : false;

      if (!entry) {
        const key = (finalName || userId || finalAvatar.split('?')[0]).toLowerCase();
        byKey.set(key, {
          id: userId || key,
          userId,
          name: finalName || 'In Voice',
          avatar: finalAvatar,
          hasCamera: Boolean(raw.hasCamera || gwVideo),
          speaking: Boolean(raw.speaking || gwSpeaking),
          muted: Boolean(raw.muted),
          isSelf
        });
      } else {
        if (userId && !entry.userId) { entry.userId = userId; entry.id = userId; }
        if (finalName && entry.name === 'In Voice') entry.name = finalName;
        if (finalAvatar && !entry.avatar) entry.avatar = finalAvatar;
        if (raw.hasCamera || gwVideo) entry.hasCamera = true;
        if (raw.speaking || gwSpeaking) entry.speaking = true;
        if (raw.muted) entry.muted = true;
        if (isSelf) entry.isSelf = true;
      }
    };

    // Sidebar voice user list
    try {
      const m = (lastConnectedPath || '').match(/^\\/channels\\/(\\d+)\\/(\\d+)/);
      const cid = m ? m[2] : '';
      const chItem = cid
        ? (document.querySelector('[data-list-item-id="channels___' + cid + '"]') || document.querySelector('a[href="' + lastConnectedPath + '"]'))
        : null;
      if (chItem) {
        const boxes = [];
        let cur = chItem.closest('li') || chItem.parentElement;
        for (let up = 0; up < 3 && cur; up++, cur = cur.parentElement) {
          boxes.push(cur);
          if (cur.nextElementSibling) boxes.push(cur.nextElementSibling);
        }
        const seen = new Set();
        for (const box of boxes) {
          for (const row of box.querySelectorAll('[class*="voiceUser" i], [class*="list_" i] > div, [class*="list_" i] > li')) {
            if (seen.has(row) || row === chItem || row.contains(chItem) || chItem.contains(row)) continue;
            seen.add(row);
            if (row.querySelector('a[href^="/channels/"]')) continue;
            const av = extractAvatarUrl(row);
            const nm = extractNameFromTile(row);
            if (nm || av) {
              merge({ name: nm, avatar: av, hasCamera: Boolean(nm && remoteCamNames.has(nm.toLowerCase())), speaking: isElementSpeaking(row), muted: isElementMuted(row) });
            }
          }
          if (byKey.size > 0) break;
        }
      }
    } catch (e) {}

    // Call Stage tiles
    try {
      const mainEl = document.querySelector('main') || document.body;
      if (mainEl) {
        const tiles = new Set();
        for (const t of mainEl.querySelectorAll('[class*="tile_" i], [class*="tileChild" i], [data-selenium-video-tile]')) {
          if (t.closest('[role="log"], [class*="chatContent"], [class*="messagesWrapper"]')) continue;
          if (t.querySelectorAll('[class*="tile_" i]').length > 0) continue;
          tiles.add(t);
        }
        for (const node of mainEl.querySelectorAll('img[src], [style*="url("]')) {
          if (node.closest('[role="log"], [class*="chatContent"], [class*="messagesWrapper"], nav')) continue;
          const src = node.tagName === 'IMG'
            ? (node.getAttribute('src') || '')
            : (((node.style && node.style.backgroundImage) || node.getAttribute('style') || '').match(/url\\(["']?(https?:\\/\\/[^"')]+)["']?\\)/i) || [])[1] || '';
          if (!isRealAvatarUrl(src)) continue;
          let tile = node.parentElement;
          let picked = null;
          for (let d = 0; d < 10 && tile && tile !== mainEl; d++, tile = tile.parentElement) {
            const distinct = new Set();
            for (const im of tile.querySelectorAll('img[src]')) {
              const s = im.getAttribute('src') || '';
              if (isRealAvatarUrl(s)) distinct.add(s.split('?')[0]);
            }
            if (distinct.size > 1) break;
            picked = tile;
            if (extractNameFromTile(tile)) break;
          }
          if (picked) tiles.add(picked);
        }
        for (const tile of tiles) {
          const av = extractAvatarUrl(tile);
          const nm = extractNameFromTile(tile);
          if (!nm && !av) continue;
          const vid = tile.querySelector('video');
          const hasVid = Boolean(vid && vid.srcObject && vid.srcObject !== activeDisplayStream && vid.srcObject.getVideoTracks && vid.srcObject.getVideoTracks().some(t => t.readyState === 'live' && !t.muted && !isOwnTrack(t)));
          merge({ name: nm, avatar: av, hasCamera: hasVid || Boolean(nm && remoteCamNames.has(nm.toLowerCase())), speaking: isElementSpeaking(tile), muted: isElementMuted(tile) });
        }
      }
    } catch (e) {}

    // Voice Gateway ground-truth user IDs
    for (const uid of voiceUserIds) {
      if (selfId && uid === selfId) continue;
      merge({ userId: uid, hasCamera: voiceVideoUsers.has(uid) || remoteCamUids.has(uid), speaking: Boolean(voiceSpeakingMap.get(uid)), muted: false });
    }

    for (const e of byKey.values()) {
      if (remoteCamNames.has(e.name.toLowerCase()) || (e.userId && remoteCamUids.has(e.userId))) e.hasCamera = true;
    }

    return Array.from(byKey.values()).filter(p => !p.isSelf);
  }

  // =========================================================================
  // 4. REMOTE MULTI-CAMERA TRACK REGISTRY & LOCAL LOOPBACK RELAY
  // =========================================================================
  function getActiveRemoteEntries() {
    const out = [];
    for (const [id, rec] of Array.from(remoteVideoTracks.entries())) {
      if (!rec || !rec.track || rec.track.readyState !== 'live' || isOwnTrack(rec.track)) {
        if (rec && rec.muteTimer) clearTimeout(rec.muteTimer);
        remoteVideoTracks.delete(id);
        continue;
      }
      if (rec.active && !rec.track.muted) {
        const owner = guessOwnerForTrack(rec.track, rec.stream);
        if (owner.userId && !rec.userId) rec.userId = owner.userId;
        if (owner.name) rec.name = owner.name;
        out.push(rec);
      }
    }
    return out;
  }

  function registerRemoteVideoTrack(track, pc, stream) {
    if (!track || track.kind !== 'video' || isOwnTrack(track) || track.readyState !== 'live') return;
    const existing = remoteVideoTracks.get(track.id);
    if (existing) {
      if (pc && !existing.pc) existing.pc = pc;
      if (stream && !existing.stream) existing.stream = stream;
      if (!track.muted && !existing.active) { existing.active = true; scheduleRelaySync(); reportNow(); }
      return;
    }

    const owner = guessOwnerForTrack(track, stream);
    const rec = { track, pc: pc || null, stream: stream || null, active: !track.muted, muteTimer: null, userId: owner.userId || '', name: owner.name || '' };
    remoteVideoTracks.set(track.id, rec);

    track.addEventListener('unmute', () => {
      if (rec.muteTimer) { clearTimeout(rec.muteTimer); rec.muteTimer = null; }
      if (track.readyState === 'live') { rec.active = true; scheduleRelaySync(); reportNow(); }
    });
    track.addEventListener('mute', () => {
      if (rec.muteTimer) clearTimeout(rec.muteTimer);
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
    if (rec.active) { scheduleRelaySync(); reportNow(); }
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
    if (changed) { scheduleRelaySync(); reportNow(); }
  }

  function scanVideoElementsFallback() {
    let foundNew = false;
    try {
      for (const v of document.querySelectorAll('video')) {
        const src = v.srcObject;
        if (!src || typeof src.getVideoTracks !== 'function' || src === activeDisplayStream) continue;
        for (const t of src.getVideoTracks()) {
          if (t.readyState !== 'live' || isOwnTrack(t)) continue;
          const rec = remoteVideoTracks.get(t.id);
          if (!rec) {
            if (!t.muted || (v.videoWidth > 0 && v.videoHeight > 0)) {
              registerRemoteVideoTrack(t, null, src);
              foundNew = true;
            }
          } else {
            if (!rec.active && !t.muted && v.videoWidth > 0) { rec.active = true; foundNew = true; }
            const owner = guessOwnerForTrack(t, src);
            if (owner.userId && !rec.userId) rec.userId = owner.userId;
            if (owner.name && owner.name !== rec.name) { rec.name = owner.name; sendRelayMetaOnly(); }
          }
        }
      }
    } catch (e) {}
    if (foundNew) scheduleRelaySync();
  }

  if (typeof OrigRTCPeerConnection === 'function' && !OrigRTCPeerConnection.__sdWrapped) {
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigRTCPeerConnection(...args);
      discordPCs.add(pc);
      if (typeof pc.setRemoteDescription === 'function') {
        const origSRD = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = function (desc, ...rest) {
          try { if (desc && desc.sdp) parseSdpTrackOwners(desc.sdp); } catch (e) {}
          return origSRD(desc, ...rest);
        };
      }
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
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'closed' || pc.connectionState === 'failed') pruneTracksForPC(pc);
          }, 3000);
        }
      });
      return pc;
    }
    WrappedRTCPeerConnection.prototype = OrigRTCPeerConnection.prototype;
    Object.setPrototypeOf(WrappedRTCPeerConnection, OrigRTCPeerConnection);
    WrappedRTCPeerConnection.__sdWrapped = true;
    window.RTCPeerConnection = WrappedRTCPeerConnection;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = WrappedRTCPeerConnection;
  }

  function sendToFlyout(msg) {
    if (window.__sdDiscordBridge) window.__sdDiscordBridge.sendRelayToFlyout(msg);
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
    if (notifyClear && relaySessionId) sendToFlyout({ type: 'clear', sessionId: relaySessionId });
  }

  function buildRelayMeta() {
    const meta = {};
    const transceivers = (relayPC && typeof relayPC.getTransceivers === 'function') ? relayPC.getTransceivers() : [];
    let idx = 1;
    for (const [trackId, info] of relaySenders.entries()) {
      const rec = remoteVideoTracks.get(trackId);
      const trans = info.transceiver || transceivers.find(t => t.sender === info.sender);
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

  function sendRelayMetaOnly(force = false) {
    if (!relaySessionId || !relayPC) return;
    const meta = buildRelayMeta();
    const sig = JSON.stringify(meta);
    if (!force && sig === lastSentMetaSig) return;
    lastSentMetaSig = sig;
    sendToFlyout({ type: 'meta', sessionId: relaySessionId, meta });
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
            if (relaySessionId === sid && !relayPC) { createRelayPC(sid); scheduleRelaySync(50); }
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
    relaySyncTimer = setTimeout(() => { relaySyncTimer = null; syncRelayTracks(); }, delayMs);
  }

  async function syncRelayTracks() {
    if (!relaySessionId) return;
    const activeEntries = getActiveRemoteEntries();
    if (activeEntries.length === 0) {
      if (relayPC) closeRelayPC(true);
      else sendToFlyout({ type: 'clear', sessionId: relaySessionId });
      return;
    }
    if (relayNegotiating) { relayNeedsSync = true; return; }
    if (!relayPC || relayPC.signalingState === 'closed') createRelayPC(relaySessionId);
    if (!relayPC) return;

    const activeIds = new Set(activeEntries.map(e => e.track.id));
    let changed = false;

    for (const [trackId, info] of Array.from(relaySenders.entries())) {
      if (!activeIds.has(trackId)) {
        try { relayPC.removeTrack(info.sender); } catch (e) {}
        try { if (info.transceiver) info.transceiver.direction = 'inactive'; } catch (e) {}
        relaySenders.delete(trackId);
        changed = true;
      }
    }

    for (const rec of activeEntries) {
      if (!relaySenders.has(rec.track.id)) {
        try {
          const relayStream = new MediaStream([rec.track]);
          let sender = null;
          let transceiver = null;
          if (typeof relayPC.addTransceiver === 'function') {
            transceiver = relayPC.addTransceiver(rec.track, { direction: 'sendonly', streams: [relayStream] });
            sender = transceiver.sender;
          } else {
            sender = relayPC.addTrack(rec.track, relayStream);
          }
          relaySenders.set(rec.track.id, { sender, transceiver, relayStream });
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
      const offerMeta = buildRelayMeta();
      lastSentMetaSig = JSON.stringify(offerMeta);
      sendToFlyout({ type: 'offer', sessionId: sid, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, meta: offerMeta });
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
      if (getActiveRemoteEntries().length > 0) { createRelayPC(sid); scheduleRelaySync(40); }
      else sendToFlyout({ type: 'clear', sessionId: sid });
      return;
    }
    if (msg.type === 'stop') {
      if (!msg.sessionId || msg.sessionId === relaySessionId) { closeRelayPC(false); relaySessionId = ''; }
      return;
    }
    if (msg.sessionId !== relaySessionId || !relayPC) return;

    if (msg.type === 'answer' && msg.sdp) {
      try {
        if (relayPC.signalingState === 'have-local-offer') {
          await relayPC.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          for (const cand of relayPendingIce.splice(0, relayPendingIce.length)) {
            try { await relayPC.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {}
          }
        }
      } catch (e) {}
      relayNegotiating = false;
      if (relayStuckTimer) { clearTimeout(relayStuckTimer); relayStuckTimer = null; }
      if (relayNeedsSync) { relayNeedsSync = false; scheduleRelaySync(60); }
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

  if (window.__sdDiscordBridge) window.__sdDiscordBridge.onRelayFromFlyout(handleRelayFromFlyout);

  // =========================================================================
  // 5. DISPLAY-ONLY MEDIA PATCH (SILENT MIC + TV SCREEN & TV AUDIO STREAM)
  // =========================================================================
  async function findTvAudioDeviceId(preferredLabel, hwSinkDesc) {
    const needles = [
      String(preferredLabel || '').toLowerCase(),
      'streamingdevice_system_audio',
      'streamingdevice system audio',
      'sd_discord_sys_audio',
      hwSinkDesc ? ('monitor of ' + String(hwSinkDesc).toLowerCase()) : '',
      'monitor of '
    ].filter(Boolean);

    // Unlock device labels once if Chromium returned blank labels before first getUserMedia
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list.filter(d => d.kind === 'audioinput');
      if (inputs.length > 0 && inputs.every(d => !(d.label || '').trim()) && typeof origGumRef === 'function') {
        const tmp = await origGumRef({ audio: true, video: false }).catch(() => null);
        if (tmp) tmp.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      }
    } catch (e) {}

    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const inputs = devices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
        for (const n of needles) {
          const hit = inputs.find(d => (d.label || '').toLowerCase().includes(n));
          if (hit) return { deviceId: hit.deviceId, label: hit.label || n };
        }
      } catch (e) {}
      if (attempt < 7) await new Promise(r => setTimeout(r, 250));
    }
    return { deviceId: '', label: '' };
  }

  function patchMediaDevices() {
    if (!navigator.mediaDevices) return;

    // 1. Display-only getUserMedia:
    //    - Internal TV system-audio capture passes straight to origGUM.
    //    - Discord voice mic ALWAYS receives pure digital silence (zero host mic / zero echo!).
    //    - Host camera requests are disabled cleanly.
    if (typeof navigator.mediaDevices.getUserMedia === 'function' && !navigator.mediaDevices.getUserMedia.__sdPatched) {
      const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      origGumRef = origGUM;
      const wrappedGUM = async function (constraints) {
        if (constraints && typeof constraints === 'object' && constraints.__sdInternal) {
          const clean = Object.assign({}, constraints);
          delete clean.__sdInternal;
          return origGUM(clean);
        }
        if (constraints && constraints.audio) {
          const silentTrack = createSilentMicTrack();
          return new MediaStream(silentTrack ? [silentTrack] : []);
        }
        throw new DOMException('Camera is disabled on StreamingDevice display mode.', 'NotAllowedError');
      };
      wrappedGUM.__sdPatched = true;
      navigator.mediaDevices.getUserMedia = wrappedGUM;
    }

    // 2. Gesture-safe getDisplayMedia: captures TV screen + attaches TV speaker monitor audio!
    if (typeof navigator.mediaDevices.getDisplayMedia === 'function' && !navigator.mediaDevices.getDisplayMedia.__sdPatched) {
      const origGDM = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      const wrappedGDM = async function () {
        const bridge = window.__sdDiscordBridge;
        const cfg = bridge ? bridge.getConfig() : { resolution: 1080, fps: 30, includeAudio: true };
        let stream;
        try {
          // Call synchronously on line 1 so Chromium transient user activation never expires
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
          const found = await findTvAudioDeviceId(cfg.audioSourceLabel, cfg.hwSinkDesc);
          if (found.deviceId) {
            let audioStream = null;
            try {
              audioStream = await navigator.mediaDevices.getUserMedia({
                __sdInternal: true,
                video: false,
                audio: {
                  deviceId: { exact: found.deviceId },
                  autoGainControl: false,
                  echoCancellation: false,
                  noiseSuppression: false,
                  channelCount: { ideal: 2 },
                  sampleRate: { ideal: 48000 }
                }
              });
            } catch (e1) {
              try {
                audioStream = await navigator.mediaDevices.getUserMedia({
                  __sdInternal: true,
                  video: false,
                  audio: {
                    deviceId: { exact: found.deviceId },
                    autoGainControl: false,
                    echoCancellation: false,
                    noiseSuppression: false
                  }
                });
              } catch (e2) {
                if (bridge) bridge.reportError('Screen is live, but TV audio could not open: ' + (e2 && e2.message ? e2.message : String(e2)));
              }
            }
            if (audioStream) {
              activeAudioStream = audioStream;
              stream.getAudioTracks().forEach(t => stream.removeTrack(t));
              for (const aTrack of audioStream.getAudioTracks()) {
                stream.addTrack(aTrack);
              }
            }
          } else if (bridge) {
            bridge.reportError('Screen is live, but TV audio source (StreamingDevice_System_Audio) was not found.');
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
  // 6. SEMANTIC DISCORD UI HELPERS & AUTO-DEAFEN
  // =========================================================================
  function findButtonByLabels(labels, excludeRe) {
    const btns = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'));
    for (const label of labels) {
      const low = label.toLowerCase();
      const exact = btns.find(b => {
        const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        return !(excludeRe && excludeRe.test(a)) && a === low;
      });
      if (exact) return exact;
    }
    for (const label of labels) {
      const low = label.toLowerCase();
      const partial = btns.find(b => {
        const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        return !(excludeRe && excludeRe.test(a)) && a.includes(low);
      });
      if (partial) return partial;
    }
    return null;
  }

  function findAccountBarButton(labels) {
    // Prefer the exact bottom-left user account panel (next to User Settings) so we never hit a stage button
    const settingsBtn = document.querySelector('button[aria-label="User Settings"], [role="button"][aria-label="User Settings"]');
    let el = settingsBtn ? settingsBtn.parentElement : null;
    for (let i = 0; i < 4 && el; i++, el = el.parentElement) {
      const btns = Array.from(el.querySelectorAll('button[aria-label], [role="button"][aria-label]'));
      for (const lbl of labels) {
        const low = lbl.toLowerCase();
        const hit = btns.find(b => (b.getAttribute('aria-label') || '').trim().toLowerCase() === low);
        if (hit) return hit;
      }
    }
    return findButtonByLabels(labels, /server|stream|video/i);
  }

  function ensureDeafened() {
    const deafenBtn = findAccountBarButton(['Deafen', 'Undeafen']);
    if (!deafenBtn) return false;
    const isDeafened = deafenBtn.getAttribute('aria-checked') === 'true'
      || (deafenBtn.getAttribute('aria-label') || '').toLowerCase() === 'undeafen';
    if (!isDeafened) {
      try { deafenBtn.click(); } catch (e) {}
      return true;
    }
    return true;
  }

  function findVoiceStatusLink(disconnectBtn) {
    let el = disconnectBtn ? disconnectBtn.parentElement : null;
    for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
      const link = el.querySelector('a[href^="/channels/"]');
      if (link) return link;
    }
    return document.querySelector('[class*="rtcConnectionStatus"] a[href*="/channels/"], [class*="connection_"] a[href*="/channels/"]');
  }

  function ensureViewingVoiceStage(preferredPath) {
    const disconnectBtn = findButtonByLabels(['Disconnect', 'Leave Voice']);
    const rtcLink = findVoiceStatusLink(disconnectBtn);
    const targetHref = (rtcLink && rtcLink.getAttribute('href')) || preferredPath || lastConnectedPath || '';
    if (targetHref && /^\\/channels\\/\\d+\\/\\d+/.test(targetHref)) {
      lastConnectedPath = targetHref;
      if (location.pathname !== targetHref) {
        if (rtcLink) { try { rtcLink.click(); } catch (e) {} }
        else {
          const direct = document.querySelector('a[href="' + targetHref + '"]');
          if (direct) try { direct.click(); } catch (e) {}
        }
      }
    }
  }

  function readStatus() {
    const disconnectBtn = findButtonByLabels(['Disconnect', 'Leave Voice']);
    const deafenBtn = findAccountBarButton(['Deafen', 'Undeafen']);
    const stopStreamBtn = findButtonByLabels(['Stop Streaming']);
    const voicePcActive = hasActiveDiscordVoicePC();
    const activeRemoteCams = getActiveRemoteEntries();
    const streaming = isStreamLive() || Boolean(stopStreamBtn);
    const inVoice = Boolean(disconnectBtn || streaming || voicePcActive || activeRemoteCams.length > 0);
    const onChannelsUrl = /\\/channels\\//i.test(location.pathname || '');
    const loggedIn = Boolean(
      onChannelsUrl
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

    const deafened = Boolean(
      deafenBtn && (
        deafenBtn.getAttribute('aria-checked') === 'true'
        || (deafenBtn.getAttribute('aria-label') || '').toLowerCase() === 'undeafen'
      )
    );
    const participants = inVoice ? readVoiceParticipants(activeRemoteCams, channelName) : [];

    // Reconcile remote camera names against voice participants
    if (activeRemoteCams.length > 0 && participants.length > 0) {
      let updated = false;
      for (const rec of activeRemoteCams) {
        if (!rec.name && rec.userId) {
          const hit = participants.find(p => p.userId && p.userId === rec.userId && p.name && p.name !== 'In Voice');
          if (hit) { rec.name = hit.name; updated = true; }
        }
      }
      if (activeRemoteCams.length === 1 && !activeRemoteCams[0].name) {
        const vidCands = participants.filter(p => p.hasCamera && p.name && p.name !== 'In Voice');
        if (vidCands.length === 1) { activeRemoteCams[0].name = vidCands[0].name; updated = true; }
        else if (participants.length === 1 && participants[0].name && participants[0].name !== 'In Voice') {
          activeRemoteCams[0].name = participants[0].name;
          participants[0].hasCamera = true;
          updated = true;
        }
      }
      if (updated) sendRelayMetaOnly();
    } else if (activeRemoteCams.length > 0) {
      sendRelayMetaOnly();
    }

    return {
      loggedIn,
      inVoice,
      channelName,
      guildName,
      streaming,
      deafened,
      activeCameras: activeRemoteCams.length,
      cameraNames: activeRemoteCams.map((r, i) => r.name || ('Camera ' + (i + 1))),
      participants,
      audioAttached: Boolean(activeAudioStream && activeAudioStream.getAudioTracks().some(t => t.readyState === 'live'))
    };
  }

  function reportNow() {
    patchMediaDevices();
    scanVideoElementsFallback();
    const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
    const status = readStatus();

    // Always keep TV display account deafened while in voice (unless user is inside Raw Discord)
    if (!cfg.docked && status.inVoice && !status.deafened) {
      ensureDeafened();
    }
    if (!cfg.docked && status.inVoice && lastConnectedPath && location.pathname !== lastConnectedPath) {
      ensureViewingVoiceStage(lastConnectedPath);
    }
    if (!status.inVoice && !hasActiveDiscordVoicePC() && remoteVideoTracks.size > 0) {
      for (const rec of remoteVideoTracks.values()) { if (rec.muteTimer) clearTimeout(rec.muteTimer); }
      remoteVideoTracks.clear();
      closeRelayPC(true);
    }
    if (window.__sdDiscordBridge) window.__sdDiscordBridge.reportStatus(status);
    return status;
  }

  function scheduleNextPoll(inVoice) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      const st = reportNow();
      scheduleNextPoll(Boolean(st && st.inVoice));
    }, inVoice ? 500 : 1500);
  }

  // =========================================================================
  // 7. MINIMAL ACTIONS EXPOSED TO backend.js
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
          const name = rawName.replace(/,\\s*\\d+\\s+unread.*$/i, '').replace(/,\\s*\\d+\\s+mention.*$/i, '').trim();
          const img = el.querySelector('img');
          guilds.push({ id: rawId, name: name || ('Server ' + rawId.slice(-4)), icon: img ? (img.getAttribute('src') || '') : '' });
        };

        for (const el of Array.from(document.querySelectorAll('[data-list-item-id^="guildsnav___"]'))) {
          addGuild((el.getAttribute('data-list-item-id') || '').replace('guildsnav___', ''), el);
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
        if (guildEl) { guildEl.click(); await new Promise(r => setTimeout(r, 650)); }

        const channels = [];
        const seen = new Set();
        const tryAdd = (cid, el) => {
          if (!/^\\d+$/.test(cid) || seen.has(cid)) return;
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          const pAria = (el.parentElement && el.parentElement.getAttribute('aria-label') || '').toLowerCase();
          const hasIcon = Boolean(el.querySelector('svg path[d*="11.383"], svg path[d*="M12 3a1 1 0 0 0-1-1"]'));
          if (!aria.includes('voice') && !pAria.includes('voice') && !aria.includes('stage') && !hasIcon) return;
          seen.add(cid);
          const nameNode = el.querySelector('[class*="name_"], [class*="channelName_"]');
          let name = nameNode ? (nameNode.textContent || '').trim() : '';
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
          tryAdd((el.getAttribute('data-list-item-id') || '').replace('channels___', ''), el);
        }
        if (channels.length === 0) {
          for (const a of Array.from(document.querySelectorAll('a[href^="/channels/' + gid + '/"]'))) {
            const m = (a.getAttribute('href') || '').match(/^\\/channels\\/\\d+\\/(\\d+)/);
            if (m) tryAdd(m[1], a);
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
        if (!/^\\d+$/.test(gid) || !/^\\d+$/.test(cid)) return { ok: false, message: 'Select a server and voice channel first.' };

        const guildEl = document.querySelector('[data-list-item-id="guildsnav___' + gid + '"]')
          || document.querySelector('nav a[href^="/channels/' + gid + '"]');
        if (guildEl) { guildEl.click(); await new Promise(r => setTimeout(r, 450)); }

        const chEl = document.querySelector('[data-list-item-id="channels___' + cid + '"]')
          || document.querySelector('a[href="/channels/' + gid + '/' + cid + '"]');
        if (!chEl) return { ok: false, message: 'Voice channel not found. Click Refresh and try again.' };

        const targetPath = '/channels/' + gid + '/' + cid;
        lastConnectedPath = targetPath;
        chEl.click();

        for (let i = 0; i < 16; i++) {
          await new Promise(r => setTimeout(r, 500));
          const st = readStatus();
          if (st.inVoice) {
            ensureDeafened();
            if (location.pathname !== targetPath) {
              ensureViewingVoiceStage(targetPath);
              await new Promise(r => setTimeout(r, 250));
              if (location.pathname !== targetPath) { try { chEl.click(); } catch (e) {} }
            }
            reportNow();
            scheduleNextPoll(true);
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
      const btn = findButtonByLabels(['Share Your Screen', 'Share Screen', 'Start Streaming'], /full\\s*screen|exit|stop/i);
      if (!btn) return { ok: false, notFound: true, message: 'Share Screen button not found yet.' };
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

    disconnect: () => {
      window.__sdDiscordActions.stopStream();
      const btn = findButtonByLabels(['Disconnect', 'Leave Voice']);
      if (btn) btn.click();
      lastConnectedPath = '';
      for (const rec of remoteVideoTracks.values()) { if (rec.muteTimer) clearTimeout(rec.muteTimer); }
      remoteVideoTracks.clear();
      closeRelayPC(true);
      setTimeout(reportNow, 350);
      return { ok: true };
    }
  };

  patchMediaDevices();
  setTimeout(() => {
    const st = reportNow();
    scheduleNextPoll(Boolean(st && st.inVoice));
  }, 800);
})();
`;

function injectMainWorldHook() {
  webFrame.executeJavaScript(MAIN_WORLD_HOOK, true).catch((err) => {
    console.error('[discord-preload] Hook injection error:', err);
  });
}

injectMainWorldHook();
window.addEventListener('DOMContentLoaded', injectMainWorldHook);
window.addEventListener('load', injectMainWorldHook);

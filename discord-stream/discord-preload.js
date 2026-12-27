/**
 * discord-stream/discord-preload.js (v3.3.0)
 * Resilient, W3C-standard WebRTC, echo-free audio, multi-camera & voice participant
 * hook for https://discord.com/app.
 *
 * Key Guarantees:
 * 1. Injected immediately at preload top-level (BEFORE Discord's bundles execute)
 *    so RTCPeerConnection, Document visibility, Audio/AudioContext, setSinkId, and
 *    mediaDevices are hooked from frame zero.
 * 2. Triple-Layer Echo / Loopback Prevention:
 *    - Tracks EVERY HTMLMediaElement (including detached `new Audio()`) and AudioContext,
 *      intercepts `setSinkId()` to block resets to `'default'`, and pins Discord voice
 *      playback strictly to the real hardware TV output sink immediately on config update.
 *    - Protects `getUserMedia({ audio })` so Discord can NEVER open a Linux `.monitor`
 *      source or `StreamingDevice_System_Audio` as a microphone (uses a real physical mic
 *      when present, or pure digital silence when no mic is plugged in).
 * 3. Rock-Solid Multi-Camera Relay:
 *    - Uses dedicated `sendonly` RTCRtpTransceivers per active remote camera track with
 *      deterministic Unified Plan `mid` mapping so 1, 2, 3, 4, 6+ simultaneous cameras
 *      mount, renegotiate, and tear down cleanly without stale-track bugs.
 * 4. Voice-Only Participant Indicators:
 *    - Resiliently reads voice channel participants (avatars, names, speaking state,
 *      muted state, camera state) from both the Voice Stage and sidebar user list.
 */
const { contextBridge, ipcRenderer, webFrame } = require('electron');

let currentConfig = {
  resolution: 1080,
  fps: 30,
  includeAudio: true,
  echoFree: true,
  docked: false,
  micDeviceId: '',
  camDeviceId: '',
  audioSourceLabel: 'StreamingDevice_System_Audio',
  hwSinkDesc: ''
};

let relayHandler = null;
let configUpdateHandler = null;
const pendingRelayMsgs = [];

ipcRenderer.on('discord-stream-config-update', (_e, cfg) => {
  if (cfg && typeof cfg === 'object') {
    currentConfig = Object.assign({}, currentConfig, cfg);
    if (typeof configUpdateHandler === 'function') {
      try { configUpdateHandler(Object.assign({}, currentConfig)); } catch (e) {}
    }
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
  onConfigUpdate: (cb) => {
    configUpdateHandler = typeof cb === 'function' ? cb : null;
  },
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
  // 2. STATE & REGISTRIES
  // =========================================================================
  let activeDisplayStream = null;
  let activeAudioStream = null;
  let lastHwSinkDesc = '';
  let cachedHwOutputId = '';
  let lastConnectedPath = '';

  const localCameraTrackIds = new Set();
  const discordPCs = new Set();
  // trackId -> { track, pc, active, muteTimer, stream, name, avatar, userId }
  const remoteVideoTracks = new Map();

  // Voice Gateway WebSocket + SDP ground-truth participant tracking (100% DOM-independent!)
  let selfUserId = '';
  const voiceUserIds = new Set();         // userId strings currently in the voice call
  const voiceSpeakingMap = new Map();     // userId -> boolean (from Voice Gateway op:5)
  const voiceVideoUsers = new Set();      // userId strings currently sending video (op:12)
  const ssrcToUserId = new Map();         // video ssrc string -> userId
  const trackIdToUserId = new Map();      // remote trackId / streamId -> userId (from SDP)
  const userDirectory = new Map();        // userId -> { name, avatar }
  let lastSentMetaSig = '';
  let quickStatusTimer = null;
  function scheduleQuickStatus() {
    if (quickStatusTimer) return;
    quickStatusTimer = setTimeout(() => {
      quickStatusTimer = null;
      reportNow();
    }, 80);
  }

  // Track EVERY audio element (including detached new Audio()) & AudioContext for echo-free routing
  const trackedMediaEls = new Set();
  const trackedAudioContexts = new Set();
  const origMediaSetSinkId = (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype && typeof HTMLMediaElement.prototype.setSinkId === 'function')
    ? HTMLMediaElement.prototype.setSinkId
    : null;
  const OrigAudioContext = window.AudioContext || window.webkitAudioContext || null;
  const origCtxSetSinkId = (OrigAudioContext && OrigAudioContext.prototype && typeof OrigAudioContext.prototype.setSinkId === 'function')
    ? OrigAudioContext.prototype.setSinkId
    : null;
  let silentMicCtx = null;

  // Local loopback WebRTC sender state (discordWin -> flyoutWin)
  const OrigRTCPeerConnection = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  let relaySessionId = '';
  let relayPC = null;
  let relayNegotiating = false;
  let relayNeedsSync = false;
  let relaySyncTimer = null;
  let relayStuckTimer = null;
  let relayPendingIce = [];
  // trackId -> { sender, transceiver, relayStream }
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

  function isMonitorOrVirtualInput(label) {
    const l = String(label || '').toLowerCase();
    return (
      l.includes('monitor of ')
      || l.includes('.monitor')
      || l.includes('streamingdevice_system_audio')
      || l.includes('streamingdevice system audio')
      || l.includes('streamingdevice_app_audio')
      || l.includes('sd_discord_sys_audio')
      || l.includes('sd_discord_app_sink')
    );
  }

  function isVirtualOutputLabel(label) {
    const l = String(label || '').toLowerCase();
    return (
      l.includes('streamingdevice_app_audio')
      || l.includes('streamingdevice app audio')
      || l.includes('sd_discord_app_sink')
    );
  }

  function createSilentMicTrack() {
    if (typeof OrigAudioContext !== 'function') return null;
    try {
      if (!silentMicCtx || silentMicCtx.state === 'closed') {
        silentMicCtx = new OrigAudioContext();
      }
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
  // 3. ECHO-FREE HARDWARE SINK ROUTING (CATCHES DETACHED new Audio() & AudioContext!)
  // =========================================================================
  function registerMediaEl(el) {
    if (!el || typeof el !== 'object') return;
    trackedMediaEls.add(el);
    if (trackedMediaEls.size > 160) {
      for (const item of Array.from(trackedMediaEls)) {
        if (trackedMediaEls.size <= 100) break;
        if (!item.isConnected && item.paused && !item.srcObject) {
          trackedMediaEls.delete(item);
        }
      }
    }
    const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
    if (cfg.echoFree && cachedHwOutputId && origMediaSetSinkId && el.sinkId !== cachedHwOutputId) {
      origMediaSetSinkId.call(el, cachedHwOutputId).catch(() => {});
    }
  }

  async function resolveHwOutputId(hwSinkDesc, forceRefresh = false) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') return '';
    const desc = String(hwSinkDesc || '').trim();
    if (!forceRefresh && desc === lastHwSinkDesc && cachedHwOutputId) return cachedHwOutputId;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter(d => d.kind === 'audiooutput');
      const realOutputs = outputs.filter(d =>
        d.deviceId
        && d.deviceId !== 'default'
        && d.deviceId !== 'communications'
        && !isVirtualOutputLabel(d.label)
      );
      if (realOutputs.length === 0) return cachedHwOutputId;

      let hit = null;
      if (desc) {
        const target = desc.toLowerCase();
        hit = realOutputs.find(d => (d.label || '').toLowerCase().includes(target));
        if (!hit) {
          const words = target.split(/[^a-z0-9]+/).filter(w => w.length >= 3);
          let bestScore = 0;
          for (const d of realOutputs) {
            const lbl = (d.label || '').toLowerCase();
            const score = words.reduce((acc, w) => acc + (lbl.includes(w) ? 1 : 0), 0);
            if (score > bestScore) {
              bestScore = score;
              hit = d;
            }
          }
        }
      }
      if (!hit) hit = realOutputs[0];
      if (hit && hit.deviceId) {
        cachedHwOutputId = hit.deviceId;
        lastHwSinkDesc = desc;
      }
      return cachedHwOutputId;
    } catch (e) {}
    return cachedHwOutputId;
  }

  async function routeDiscordAudioToHardwareSink(hwSinkDesc, forceRefresh = false) {
    const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
    if (!cfg.echoFree) return;
    const outId = await resolveHwOutputId(hwSinkDesc || cfg.hwSinkDesc || '', forceRefresh);
    if (!outId) return;

    try {
      if (origMediaSetSinkId) {
        for (const el of document.querySelectorAll('audio, video')) {
          trackedMediaEls.add(el);
        }
        for (const el of Array.from(trackedMediaEls)) {
          try {
            if (el.sinkId !== outId) {
              origMediaSetSinkId.call(el, outId).catch(() => {});
            }
          } catch (e) {}
        }
      }
      if (origCtxSetSinkId) {
        for (const ctx of Array.from(trackedAudioContexts)) {
          if (ctx.state === 'closed') {
            trackedAudioContexts.delete(ctx);
            continue;
          }
          try {
            if (ctx.sinkId !== outId) {
              origCtxSetSinkId.call(ctx, outId).catch(() => {});
            }
          } catch (e) {}
        }
      }
    } catch (e) {}
  }

  // Hook window.Audio, document.createElement, HTMLMediaElement.play & setSinkId, and AudioContext
  try {
    if (typeof window.Audio === 'function' && !window.Audio.__sdPatched) {
      const OrigAudio = window.Audio;
      function WrappedAudio(...args) {
        const el = new OrigAudio(...args);
        registerMediaEl(el);
        return el;
      }
      WrappedAudio.prototype = OrigAudio.prototype;
      Object.setPrototypeOf(WrappedAudio, OrigAudio);
      WrappedAudio.__sdPatched = true;
      window.Audio = WrappedAudio;
    }

    if (Document.prototype && typeof Document.prototype.createElement === 'function' && !Document.prototype.createElement.__sdPatched) {
      const origCreateEl = Document.prototype.createElement;
      const wrappedCreateEl = function (tagName, options) {
        const el = origCreateEl.call(this, tagName, options);
        if (typeof tagName === 'string') {
          const low = tagName.toLowerCase();
          if (low === 'audio' || low === 'video') registerMediaEl(el);
        }
        return el;
      };
      wrappedCreateEl.__sdPatched = true;
      Document.prototype.createElement = wrappedCreateEl;
    }

    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype) {
      const origPlay = HTMLMediaElement.prototype.play;
      if (typeof origPlay === 'function' && !origPlay.__sdAudioPatched) {
        const wrappedPlay = function (...args) {
          registerMediaEl(this);
          return origPlay.apply(this, args);
        };
        wrappedPlay.__sdAudioPatched = true;
        HTMLMediaElement.prototype.play = wrappedPlay;
      }

      if (origMediaSetSinkId && !origMediaSetSinkId.__sdPatched) {
        const wrappedSetSinkId = function (sinkId) {
          trackedMediaEls.add(this);
          const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
          if (cfg.echoFree && cachedHwOutputId && (!sinkId || sinkId === 'default' || sinkId === 'communications')) {
            return origMediaSetSinkId.call(this, cachedHwOutputId);
          }
          return origMediaSetSinkId.call(this, sinkId);
        };
        wrappedSetSinkId.__sdPatched = true;
        HTMLMediaElement.prototype.setSinkId = wrappedSetSinkId;
      }
    }

    if (typeof OrigAudioContext === 'function' && !OrigAudioContext.__sdPatched) {
      function WrappedAudioContext(...args) {
        const ctx = new OrigAudioContext(...args);
        trackedAudioContexts.add(ctx);
        const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
        if (cfg.echoFree && cachedHwOutputId && origCtxSetSinkId) {
          origCtxSetSinkId.call(ctx, cachedHwOutputId).catch(() => {});
        }
        return ctx;
      }
      WrappedAudioContext.prototype = OrigAudioContext.prototype;
      Object.setPrototypeOf(WrappedAudioContext, OrigAudioContext);
      WrappedAudioContext.__sdPatched = true;
      window.AudioContext = WrappedAudioContext;
      if (window.webkitAudioContext) window.webkitAudioContext = WrappedAudioContext;

      if (origCtxSetSinkId && !origCtxSetSinkId.__sdPatched) {
        const wrappedCtxSetSinkId = function (sinkId) {
          const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
          if (cfg.echoFree && cachedHwOutputId && (!sinkId || sinkId === 'default' || sinkId === 'communications')) {
            return origCtxSetSinkId.call(this, cachedHwOutputId);
          }
          return origCtxSetSinkId.call(this, sinkId);
        };
        wrappedCtxSetSinkId.__sdPatched = true;
        OrigAudioContext.prototype.setSinkId = wrappedCtxSetSinkId;
      }
    }
  } catch (e) {}

  if (window.__sdDiscordBridge && typeof window.__sdDiscordBridge.onConfigUpdate === 'function') {
    window.__sdDiscordBridge.onConfigUpdate((cfg) => {
      if (cfg && cfg.echoFree && cfg.hwSinkDesc) {
        routeDiscordAudioToHardwareSink(cfg.hwSinkDesc, true);
      }
    });
  }

  // =========================================================================
  // 4. VOICE GATEWAY WEBSOCKET + SDP PARTICIPANT TRACKING & ROBUST DOM LOOKUP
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
    userDirectory.set(userId, {
      name: clean || prev.name,
      avatar: avatar || prev.avatar
    });
  }

  // Passive observer on Discord Voice WebSocket (*.discord.media) — never blocks or mutates frames!
  try {
    const OrigWebSocket = window.WebSocket;
    if (typeof OrigWebSocket === 'function' && !OrigWebSocket.__sdWrapped) {
      function WrappedWebSocket(url, protocols) {
        const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
        const urlStr = String(url || '');
        if (/\\.discord\\.media/i.test(urlStr)) {
          // Capture selfUserId from outgoing op:0 IDENTIFY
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
                // Voice READY: fresh voice session
                voiceUserIds.clear();
                voiceSpeakingMap.clear();
                voiceVideoUsers.clear();
                ssrcToUserId.clear();
              } else if ((msg.op === 11 || msg.op === 18 || msg.op === 20) && Array.isArray(d.user_ids)) {
                // CLIENTS_CONNECT
                for (const uid of d.user_ids) {
                  if (uid) voiceUserIds.add(String(uid));
                }
                scheduleQuickStatus();
              } else if (msg.op === 13 && d.user_id) {
                // CLIENT_DISCONNECT
                const uid = String(d.user_id);
                voiceUserIds.delete(uid);
                voiceSpeakingMap.delete(uid);
                voiceVideoUsers.delete(uid);
                scheduleQuickStatus();
              } else if (msg.op === 5 && d.user_id) {
                // SPEAKING
                const uid = String(d.user_id);
                voiceUserIds.add(uid);
                voiceSpeakingMap.set(uid, Boolean(d.speaking));
                if (d.ssrc) ssrcToUserId.set(String(d.ssrc), uid);
                scheduleQuickStatus();
              } else if (msg.op === 12 && d.user_id) {
                // VIDEO (camera / stream SSRCs)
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
                    if (s && s.rtx_ssrc && Number(s.rtx_ssrc) > 0) {
                      ssrcToUserId.set(String(s.rtx_ssrc), uid);
                    }
                  }
                }
                if (hasVid) voiceVideoUsers.add(uid);
                else voiceVideoUsers.delete(uid);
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
        // Check a=msid:<streamId> <trackId> (Discord often encodes userId in streamId/trackId)
        let m = line.match(/^a=msid:(\\S+)\\s+(\\S+)/);
        if (m) {
          const streamId = m[1];
          const trackId = m[2];
          const uidMatch = streamId.match(/(\\d{17,20})/) || trackId.match(/(\\d{17,20})/);
          if (uidMatch) {
            currentMsidUser = uidMatch[1];
            trackIdToUserId.set(trackId, currentMsidUser);
            trackIdToUserId.set(streamId, currentMsidUser);
          } else {
            currentMsidUser = '';
          }
          continue;
        }
        // Check a=ssrc:<ssrc> msid:<streamId> <trackId>
        m = line.match(/^a=ssrc:(\\d+)\\s+msid:(\\S+)\\s+(\\S+)/);
        if (m) {
          const ssrc = m[1];
          const streamId = m[2];
          const trackId = m[3];
          const uid = ssrcToUserId.get(ssrc)
            || (streamId.match(/(\\d{17,20})/) && streamId.match(/(\\d{17,20})/)[1])
            || (trackId.match(/(\\d{17,20})/) && trackId.match(/(\\d{17,20})/)[1])
            || currentMsidUser;
          if (uid) {
            trackIdToUserId.set(trackId, uid);
            trackIdToUserId.set(streamId, uid);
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
      const imgs = container.querySelectorAll('img[src]');
      for (const img of imgs) {
        const src = img.getAttribute('src') || '';
        if (isRealAvatarUrl(src)) return src;
      }
      const styled = container.querySelectorAll('[style*="url("]');
      for (const el of styled) {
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
      // 1. Dedicated overlay/username selectors first
      const named = tile.querySelectorAll('[class*="overlayTitle" i], [class*="tileTitle" i], [class*="username" i], [class*="nameTag" i], [class*="name_" i]');
      for (const n of named) {
        if (n.closest('button[aria-label], [role="tooltip"]')) continue;
        const clean = cleanDiscordName(n.textContent || '');
        if (clean) return clean;
      }

      // 2. Semantic aria-label / data-dnd-name on tile or children
      const ariaCandidates = [tile.getAttribute('aria-label'), tile.getAttribute('data-dnd-name')];
      for (const child of tile.querySelectorAll('[aria-label], [data-dnd-name], img[alt]')) {
        if (child.tagName === 'BUTTON' || child.getAttribute('role') === 'button') {
          const al = child.getAttribute('aria-label') || '';
          if (/video|camera|stream/i.test(al)) ariaCandidates.push(al);
        } else {
          ariaCandidates.push(child.getAttribute('aria-label'), child.getAttribute('data-dnd-name'), child.getAttribute('alt'));
        }
      }
      for (const raw of ariaCandidates) {
        const clean = cleanDiscordName(raw);
        if (clean) return clean;
      }

      // 3. Leaf text nodes inside tile (skipping buttons/tooltips)
      for (const c of tile.querySelectorAll('span, div')) {
        if (c.children.length > 0) continue;
        if (c.closest('button, [role="button"], [role="tooltip"]')) continue;
        const clean = cleanDiscordName(c.textContent || '');
        if (clean) return clean;
      }
    } catch (e) {}
    return '';
  }

  function guessOwnerForTrack(track, stream) {
    // 1. Check SDP / Voice Gateway userId mapping first
    const uidFromSdp = trackIdToUserId.get(track.id)
      || (stream && trackIdToUserId.get(stream.id))
      || '';
    if (uidFromSdp) {
      const dir = userDirectory.get(uidFromSdp);
      if (dir && dir.name) return { name: dir.name, userId: uidFromSdp };
    }

    // 2. Walk up from the <video> element up to 14 levels to find the single-video participant tile
    try {
      const videos = document.querySelectorAll('video');
      for (const v of videos) {
        const src = v.srcObject;
        if (!src || typeof src.getVideoTracks !== 'function') continue;
        if (!src.getVideoTracks().some(t => t.id === track.id)) continue;

        let el = v.parentElement;
        let highestSingleTile = null;
        for (let depth = 0; depth < 14 && el && el !== document.body; depth++, el = el.parentElement) {
          if (el.querySelectorAll('video').length > 1) break;
          highestSingleTile = el;
          const nm = extractNameFromTile(el);
          if (nm) {
            const av = extractAvatarUrl(el);
            const uid = uidFromSdp || extractUserIdFromUrl(av);
            if (uid) rememberUser(uid, nm, av);
            return { name: nm, userId: uid };
          }
        }
        if (highestSingleTile) {
          const av = extractAvatarUrl(highestSingleTile);
          const uid = uidFromSdp || extractUserIdFromUrl(av);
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
      for (let depth = 0; depth < 5 && el; depth++, el = el.parentElement) {
        // Stop if we walked up past the account bar into the voice connection panel
        if (el.querySelector('button[aria-label="Disconnect"], button[aria-label="Leave Voice"]')) break;
        const av = extractAvatarUrl(el);
        if (av) {
          selfAvatar = av;
          const uid = extractUserIdFromUrl(av);
          if (uid && !selfUserId) selfUserId = uid;
          for (const n of el.querySelectorAll('div, span')) {
            if (n.children.length > 0) continue;
            if (n.closest('button[aria-label="Mute"], button[aria-label="Unmute"], button[aria-label="Deafen"], button[aria-label="Undeafen"], button[aria-label="User Settings"]')) continue;
            const clean = cleanDiscordName(n.textContent || '');
            if (clean) { selfName = clean; break; }
          }
          break;
        }
      }
    } catch (e) {}
    return { selfName, selfAvatar, selfId: selfUserId };
  }

  function isElementSpeaking(container) {
    if (!container) return false;
    try {
      if (container.className && typeof container.className === 'string' && /speaking/i.test(container.className)) {
        return true;
      }
      if (container.querySelector('[class*="speaking" i], [class*="Speaking"]')) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function isElementMuted(container) {
    if (!container) return false;
    try {
      const aria = (container.getAttribute('aria-label') || '').toLowerCase();
      if (aria.includes('muted') || aria.includes('deafened')) return true;
      if (container.querySelector('[aria-label*="Muted" i], [aria-label*="Deafened" i]')) return true;
    } catch (e) {}
    return false;
  }

  function scanDomForUserDirectory() {
    // Passively learn userId -> { name, avatar } from any visible avatar + adjacent name on the page
    try {
      const els = document.querySelectorAll('img[src*="/avatars/"], [style*="/avatars/"]');
      for (const el of els) {
        const src = el.tagName === 'IMG'
          ? (el.getAttribute('src') || '')
          : (((el.style && el.style.backgroundImage) || el.getAttribute('style') || '').match(/url\\(["']?(https?:\\/\\/[^"')]+)["']?\\)/i) || [])[1] || '';
        const uid = extractUserIdFromUrl(src);
        if (!uid) continue;
        let p = el.parentElement;
        for (let d = 0; d < 5 && p; d++, p = p.parentElement) {
          const nm = extractNameFromTile(p);
          if (nm) {
            rememberUser(uid, nm, src);
            break;
          }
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

    const remoteCamNameSet = new Set(
      (activeRemoteCams || [])
        .map(r => String((r && r.name) || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const remoteCamUserIds = new Set(
      (activeRemoteCams || [])
        .map(r => String((r && r.userId) || '').trim())
        .filter(Boolean)
    );

    const mergeParticipant = (raw) => {
      const name = cleanDiscordName(raw.name || '');
      const avatar = String(raw.avatar || '').trim();
      const userId = String(raw.userId || extractUserIdFromUrl(avatar) || '').trim();
      if (!name && !avatar && !userId) return;
      if (name && chNameLow && name.toLowerCase() === chNameLow && !avatar && !userId) return;

      if (userId) rememberUser(userId, name, avatar);
      const dirEntry = userId ? userDirectory.get(userId) : null;
      const finalName = name || (dirEntry && dirEntry.name) || '';
      const finalAvatar = avatar || (dirEntry && dirEntry.avatar) || '';

      const isSelf = Boolean(
        (selfId && userId && userId === selfId)
        || (selfNameLow && finalName && finalName.toLowerCase() === selfNameLow)
        || (selfAvatarBase && finalAvatar && finalAvatar.split('?')[0] === selfAvatarBase)
      );

      // Find existing entry by userId, normalized name, or avatar URL
      let entry = null;
      if (userId) {
        for (const existing of byKey.values()) {
          if (existing.userId && existing.userId === userId) { entry = existing; break; }
        }
      }
      if (!entry && finalName) {
        entry = byKey.get(finalName.toLowerCase()) || null;
      }
      if (!entry && finalAvatar) {
        const avBase = finalAvatar.split('?')[0];
        for (const existing of byKey.values()) {
          if (existing.avatar && existing.avatar.split('?')[0] === avBase) { entry = existing; break; }
        }
      }

      const gwSpeaking = userId ? Boolean(voiceSpeakingMap.get(userId)) : false;
      const gwVideo = userId ? (voiceVideoUsers.has(userId) || remoteCamUserIds.has(userId)) : false;

      if (!entry) {
        const key = (finalName || userId || finalAvatar.split('?')[0]).toLowerCase();
        entry = {
          id: userId || key,
          userId,
          name: finalName || 'In Voice',
          avatar: finalAvatar,
          hasCamera: Boolean(raw.hasCamera || gwVideo),
          speaking: Boolean(raw.speaking || gwSpeaking),
          muted: Boolean(raw.muted),
          isSelf
        };
        byKey.set(key, entry);
      } else {
        if (userId && !entry.userId) { entry.userId = userId; entry.id = userId; }
        if (finalName && (entry.name === 'In Voice' || entry.name === 'Participant')) entry.name = finalName;
        if (finalAvatar && !entry.avatar) entry.avatar = finalAvatar;
        if (raw.hasCamera || gwVideo) entry.hasCamera = true;
        if (raw.speaking || gwSpeaking) entry.speaking = true;
        if (raw.muted) entry.muted = true;
        if (isSelf) entry.isSelf = true;
      }
    };

    // Strategy A: Connected Voice Channel user list in left sidebar
    try {
      const m = (lastConnectedPath || '').match(/^\\/channels\\/(\\d+)\\/(\\d+)/);
      const cid = m ? m[2] : '';
      const chItem = cid
        ? (document.querySelector('[data-list-item-id="channels___' + cid + '"]') || document.querySelector('a[href="' + lastConnectedPath + '"]'))
        : null;
      if (chItem) {
        const containers = [];
        let cur = chItem.closest('li') || chItem.parentElement;
        for (let up = 0; up < 3 && cur; up++, cur = cur.parentElement) {
          containers.push(cur);
          if (cur.nextElementSibling) containers.push(cur.nextElementSibling);
        }
        const seenRows = new Set();
        for (const box of containers) {
          const rows = box.querySelectorAll('[class*="voiceUser" i], [class*="list_" i] > div, [class*="list_" i] > li');
          for (const row of rows) {
            if (seenRows.has(row)) continue;
            seenRows.add(row);
            if (row === chItem || row.contains(chItem) || chItem.contains(row)) continue;
            // Skip other channel links in sibling list items
            if (row.querySelector('a[href^="/channels/"]')) continue;
            const av = extractAvatarUrl(row);
            const nm = extractNameFromTile(row);
            if (nm || av) {
              mergeParticipant({
                name: nm,
                avatar: av,
                hasCamera: Boolean(nm && remoteCamNameSet.has(nm.toLowerCase())),
                speaking: isElementSpeaking(row),
                muted: isElementMuted(row)
              });
            }
          }
          if (byKey.size > 0) break;
        }
      }
    } catch (e) {}

    // Strategy B: Voice Call Stage tiles & filmstrip inside <main>
    try {
      const mainEl = document.querySelector('main') || document.body;
      if (mainEl) {
        const candidateTiles = new Set();

        // B1: Explicit tile containers
        for (const t of mainEl.querySelectorAll('[class*="tile_" i], [class*="tileChild" i], [data-selenium-video-tile]')) {
          if (t.closest('[role="log"], [class*="chatContent"], [class*="messagesWrapper"]')) continue;
          if (t.querySelectorAll('[class*="tile_" i]').length > 0) continue; // inner tile only
          candidateTiles.add(t);
        }

        // B2: Participant avatars inside Call Stage (ignoring Nitro avatar decorations!)
        const stageAvatars = mainEl.querySelectorAll('img[src], [style*="url("]');
        for (const node of stageAvatars) {
          if (node.closest('[role="log"], [class*="chatContent"], [class*="messagesWrapper"], nav')) continue;
          const src = node.tagName === 'IMG'
            ? (node.getAttribute('src') || '')
            : (((node.style && node.style.backgroundImage) || node.getAttribute('style') || '').match(/url\\(["']?(https?:\\/\\/[^"')]+)["']?\\)/i) || [])[1] || '';
          if (!isRealAvatarUrl(src)) continue;

          let tile = node.parentElement;
          let picked = null;
          for (let d = 0; d < 10 && tile && tile !== mainEl; d++, tile = tile.parentElement) {
            // Count DISTINCT real avatar URLs (so Nitro decorations & blurred copies don't disqualify the tile!)
            const distinctAvs = new Set();
            for (const im of tile.querySelectorAll('img[src]')) {
              const s = im.getAttribute('src') || '';
              if (isRealAvatarUrl(s)) distinctAvs.add(s.split('?')[0]);
            }
            if (distinctAvs.size > 1) break;
            picked = tile;
            if (extractNameFromTile(tile)) break;
          }
          if (picked) candidateTiles.add(picked);
        }

        for (const tile of candidateTiles) {
          const av = extractAvatarUrl(tile);
          const nm = extractNameFromTile(tile);
          if (!nm && !av) continue;
          const tileVideo = tile.querySelector('video');
          const hasLiveRemoteVid = Boolean(
            tileVideo
            && tileVideo.srcObject
            && tileVideo.srcObject !== activeDisplayStream
            && tileVideo.srcObject.getVideoTracks
            && tileVideo.srcObject.getVideoTracks().some(t => t.readyState === 'live' && !t.muted && !isOwnTrack(t))
          );
          mergeParticipant({
            name: nm,
            avatar: av,
            hasCamera: hasLiveRemoteVid || Boolean(nm && remoteCamNameSet.has(nm.toLowerCase())),
            speaking: isElementSpeaking(tile),
            muted: isElementMuted(tile)
          });
        }
      }
    } catch (e) {}

    // Strategy C: Ground-truth Voice Gateway user IDs (guarantees every remote user in VC ALWAYS shows!)
    for (const uid of voiceUserIds) {
      if (selfId && uid === selfId) continue;
      mergeParticipant({
        userId: uid,
        hasCamera: voiceVideoUsers.has(uid) || remoteCamUserIds.has(uid),
        speaking: Boolean(voiceSpeakingMap.get(uid)),
        muted: false
      });
    }

    for (const entry of byKey.values()) {
      if (remoteCamNameSet.has(entry.name.toLowerCase()) || (entry.userId && remoteCamUserIds.has(entry.userId))) {
        entry.hasCamera = true;
      }
    }

    return Array.from(byKey.values()).filter(p => !p.isSelf);
  }

  // =========================================================================
  // 5. REMOTE VIDEO TRACK REGISTRY (MULTI-CAMERA SAFE)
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

    const owner = guessOwnerForTrack(track, stream);
    const rec = {
      track,
      pc: pc || null,
      stream: stream || null,
      active: !track.muted,
      muteTimer: null,
      userId: owner.userId || '',
      name: owner.name || ''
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
            const owner = guessOwnerForTrack(t, src);
            if (owner.userId && !rec.userId) rec.userId = owner.userId;
            if (owner.name && owner.name !== rec.name) {
              rec.name = owner.name;
              sendRelayMetaOnly();
            }
          }
        }
      }
    } catch (e) {}
    if (foundNew) scheduleRelaySync();
  }

  // =========================================================================
  // 6. WRAP window.RTCPeerConnection (W3C STANDARD — UPDATE RESILIENT!)
  // =========================================================================
  if (typeof OrigRTCPeerConnection === 'function' && !OrigRTCPeerConnection.__sdWrapped) {
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigRTCPeerConnection(...args);
      discordPCs.add(pc);
      // Passively parse SDP a=ssrc / a=msid to correlate remote video tracks -> Discord user IDs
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
  // 7. LOCAL LOOPBACK MULTI-CAMERA WEBRTC RELAY (discordWin -> flyoutWin)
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
    sendToFlyout({
      type: 'meta',
      sessionId: relaySessionId,
      meta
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

    // Remove senders for cameras that turned off
    for (const [trackId, info] of Array.from(relaySenders.entries())) {
      if (!activeIds.has(trackId)) {
        try { relayPC.removeTrack(info.sender); } catch (e) {}
        try { if (info.transceiver) info.transceiver.direction = 'inactive'; } catch (e) {}
        relaySenders.delete(trackId);
        changed = true;
      }
    }

    // Add a dedicated sendonly transceiver per active remote camera (clean multi-camera support!)
    for (const rec of activeEntries) {
      if (!relaySenders.has(rec.track.id)) {
        try {
          const relayStream = new MediaStream([rec.track]);
          let sender = null;
          let transceiver = null;
          if (typeof relayPC.addTransceiver === 'function') {
            transceiver = relayPC.addTransceiver(rec.track, {
              direction: 'sendonly',
              streams: [relayStream]
            });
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
      sendToFlyout({
        type: 'offer',
        sessionId: sid,
        sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
        meta: offerMeta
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
  // 8. SYSTEM AUDIO & LOOPBACK-PROOF MEDIA DEVICES PATCH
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

  function patchMediaDevices() {
    if (!navigator.mediaDevices) return;

    // 1. Loopback-proof getUserMedia:
    //    NEVER lets Discord's microphone open a PipeWire .monitor or StreamingDevice_System_Audio!
    if (typeof navigator.mediaDevices.getUserMedia === 'function' && !navigator.mediaDevices.getUserMedia.__sdPatched) {
      const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const wrappedGUM = async function (constraints) {
        if (constraints && typeof constraints === 'object' && constraints.__sdInternal) {
          const clean = Object.assign({}, constraints);
          delete clean.__sdInternal;
          return origGUM(clean);
        }

        const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
        const next = (constraints && typeof constraints === 'object') ? Object.assign({}, constraints) : constraints;
        let useSilentAudio = false;

        if (next && typeof next === 'object') {
          if (next.audio) {
            try {
              const all = await navigator.mediaDevices.enumerateDevices();
              const inputs = all.filter(d => d.kind === 'audioinput');
              const labeledInputs = inputs.filter(d => (d.label || '').trim().length > 0);
              const realMics = inputs.filter(d =>
                d.deviceId
                && d.deviceId !== 'default'
                && d.deviceId !== 'communications'
                && !isMonitorOrVirtualInput(d.label)
              );

              if (cfg.micDeviceId && realMics.some(m => m.deviceId === cfg.micDeviceId)) {
                next.audio = typeof next.audio === 'object'
                  ? Object.assign({}, next.audio, { deviceId: { exact: cfg.micDeviceId } })
                  : { deviceId: { exact: cfg.micDeviceId } };
              } else if (realMics.length > 0 && labeledInputs.length > 0) {
                // Always pin to a real physical mic so PipeWire default .monitor can never hijack voice!
                const chosenId = realMics[0].deviceId;
                next.audio = typeof next.audio === 'object'
                  ? Object.assign({}, next.audio, { deviceId: { exact: chosenId } })
                  : { deviceId: { exact: chosenId } };
              } else if (labeledInputs.length > 0 && realMics.length === 0) {
                // Only monitor/virtual inputs exist (no USB mic plugged in) -> return silent track to prevent loopback echo!
                useSilentAudio = true;
              }
            } catch (e) {}
          }

          if (next.video && cfg.camDeviceId) {
            if (next.video === true) next.video = { deviceId: { ideal: cfg.camDeviceId } };
            else if (typeof next.video === 'object' && !next.video.deviceId) {
              next.video = Object.assign({}, next.video, { deviceId: { ideal: cfg.camDeviceId } });
            }
          }
        }

        let stream;
        if (useSilentAudio) {
          const silentTrack = createSilentMicTrack();
          if (next && next.video) {
            const vidOnly = Object.assign({}, next, { audio: false });
            stream = await origGUM(vidOnly);
            if (silentTrack) stream.addTrack(silentTrack);
          } else {
            stream = new MediaStream(silentTrack ? [silentTrack] : []);
          }
        } else {
          stream = await origGUM(next);
          // Belt-and-suspenders: if Chromium still handed us a .monitor / virtual audio track
          // (e.g. labels were empty prior to permission), kill it immediately and swap in silence!
          if (stream && typeof stream.getAudioTracks === 'function') {
            for (const aTrack of stream.getAudioTracks().slice()) {
              if (isMonitorOrVirtualInput(aTrack.label)) {
                try { aTrack.stop(); } catch (e) {}
                try { stream.removeTrack(aTrack); } catch (e) {}
                const silentTrack = createSilentMicTrack();
                if (silentTrack) {
                  try { stream.addTrack(silentTrack); } catch (e) {}
                }
              }
            }
          }
        }

        if (stream && typeof stream.getVideoTracks === 'function') {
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
          if (cfg.echoFree) {
            await routeDiscordAudioToHardwareSink(cfg.hwSinkDesc, true);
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
  // 9. SEMANTIC DISCORD UI HELPERS (RESILIENT TO CSS CLASS RENAMES)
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
    const participants = inVoice ? readVoiceParticipants(activeRemoteCams, channelName) : [];

    // Reconcile camera names with discovered participants (by userId, or 1-to-1 when unambiguous)
    if (activeRemoteCams.length > 0 && participants.length > 0) {
      let camNameUpdated = false;
      for (const rec of activeRemoteCams) {
        if (!rec.name && rec.userId) {
          const hit = participants.find(p => p.userId && p.userId === rec.userId && p.name && p.name !== 'In Voice');
          if (hit) { rec.name = hit.name; camNameUpdated = true; }
        }
      }
      if (activeRemoteCams.length === 1 && !activeRemoteCams[0].name) {
        const videoCandidates = participants.filter(p => p.hasCamera && p.name && p.name !== 'In Voice');
        if (videoCandidates.length === 1) {
          activeRemoteCams[0].name = videoCandidates[0].name;
          camNameUpdated = true;
        } else if (participants.length === 1 && participants[0].name && participants[0].name !== 'In Voice') {
          activeRemoteCams[0].name = participants[0].name;
          participants[0].hasCamera = true;
          camNameUpdated = true;
        }
      }
      if (camNameUpdated) sendRelayMetaOnly();
    } else if (activeRemoteCams.length > 0) {
      sendRelayMetaOnly();
    }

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
      participants,
      audioAttached: Boolean(activeAudioStream && activeAudioStream.getAudioTracks().some(t => t.readyState === 'live'))
    };
  }

  let pollTimer = null;
  function reportNow() {
    patchMediaDevices();
    scanVideoElementsFallback();
    const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
    if (cfg.echoFree) {
      routeDiscordAudioToHardwareSink(cfg.hwSinkDesc, false);
    }
    const status = readStatus();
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
  // 10. ACTIONS EXPOSED TO backend.js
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
        const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
        if (cfg.echoFree) {
          await routeDiscordAudioToHardwareSink(cfg.hwSinkDesc, true);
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

        for (let i = 0; i < 16; i++) {
          await new Promise(r => setTimeout(r, 500));
          const st = readStatus();
          if (st.inVoice) {
            if (cfg.echoFree) {
              routeDiscordAudioToHardwareSink(cfg.hwSinkDesc, true);
            }
            if (location.pathname !== targetPath) {
              ensureViewingVoiceStage(targetPath);
              await new Promise(r => setTimeout(r, 250));
              if (location.pathname !== targetPath) {
                try { chEl.click(); } catch (e) {}
              }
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
            && d.deviceId !== 'default'
            && d.deviceId !== 'communications'
            && !isMonitorOrVirtualInput(d.label))
          .map(d => ({ deviceId: d.deviceId, label: d.label || 'USB Microphone' }));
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

// Run immediately at preload start BEFORE Discord's own JS bundles initialize!
injectMainWorldHook();
window.addEventListener('DOMContentLoaded', injectMainWorldHook);
window.addEventListener('load', injectMainWorldHook);

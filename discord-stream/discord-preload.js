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
  // trackId -> { track, pc, active, muteTimer, stream, name, avatar }
  const remoteVideoTracks = new Map();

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
  // 4. BEST-EFFORT PARTICIPANT NAME & AVATAR EXTRACTION (RESILIENT)
  // =========================================================================
  function extractAvatarUrl(container) {
    if (!container) return '';
    try {
      const imgs = container.querySelectorAll('img[src]');
      for (const img of imgs) {
        const src = img.getAttribute('src') || '';
        if (/discordapp\\.com\\/(avatars|embed\\/avatars|guilds\\/\\d+\\/users\\/\\d+\\/avatars)/i.test(src)) {
          return src;
        }
      }
      const bgEls = container.querySelectorAll('[style*="discordapp.com"]');
      for (const el of bgEls) {
        const bg = (el.style && el.style.backgroundImage) || el.getAttribute('style') || '';
        const m = bg.match(/url\\(["']?(https?:\\/\\/[^"')]+discordapp\\.com\\/[^"')]+)["']?\\)/i);
        if (m && m[1]) return m[1];
      }
    } catch (e) {}
    return '';
  }

  function guessNameForTrack(track) {
    try {
      const videos = document.querySelectorAll('video');
      for (const v of videos) {
        const src = v.srcObject;
        if (!src || typeof src.getVideoTracks !== 'function') continue;
        if (!src.getVideoTracks().some(t => t.id === track.id)) continue;

        let el = v.parentElement;
        for (let depth = 0; depth < 6 && el; depth++, el = el.parentElement) {
          if (el.querySelectorAll('video').length > 1) break;
          const aria = (el.getAttribute('aria-label') || '').trim();
          if (aria && aria.length < 48 && !/video|camera|stream|fullscreen|pop out|mute|deafen|watch/i.test(aria)) {
            return aria.replace(/,\\s*(speaking|muted|deafened|camera).*$/i, '').trim();
          }
          const candidates = el.querySelectorAll('span, div');
          for (const c of candidates) {
            if (c.children.length > 0) continue;
            if (c.closest('button, [role="button"]')) continue;
            const txt = (c.textContent || '').trim();
            if (txt && txt.length >= 2 && txt.length <= 32 && !/^(LIVE|HD|SD|FPS|1080p|720p|480p|Watch Stream|Join Stream)$/i.test(txt)) {
              return txt;
            }
          }
        }
      }
    } catch (e) {}
    return '';
  }

  function detectSelfIdentity() {
    let selfName = '';
    let selfAvatar = '';
    try {
      const settingsBtn = document.querySelector('button[aria-label="User Settings"], [role="button"][aria-label="User Settings"]');
      let el = settingsBtn ? settingsBtn.parentElement : null;
      for (let depth = 0; depth < 5 && el; depth++, el = el.parentElement) {
        const av = extractAvatarUrl(el);
        if (av) {
          selfAvatar = av;
          const texts = [];
          for (const n of el.querySelectorAll('div, span')) {
            if (n.children.length > 0) continue;
            if (n.closest('button[aria-label="Mute"], button[aria-label="Unmute"], button[aria-label="Deafen"], button[aria-label="Undeafen"], button[aria-label="User Settings"]')) continue;
            const t = (n.textContent || '').trim();
            if (t && t.length >= 1 && t.length <= 36 && !/^(Online|Idle|Do Not Disturb|Invisible|Offline)$/i.test(t)) {
              texts.push(t);
            }
          }
          if (texts.length > 0) selfName = texts[0];
          break;
        }
      }
    } catch (e) {}
    return { selfName, selfAvatar };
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

  function readVoiceParticipants(activeRemoteCams) {
    const byKey = new Map(); // normalized key -> { id, name, avatar, hasCamera, speaking, muted, isSelf }
    const { selfName, selfAvatar } = detectSelfIdentity();
    const selfNameLow = selfName.toLowerCase();
    const selfAvatarBase = selfAvatar ? selfAvatar.split('?')[0] : '';

    const remoteCamNameSet = new Set(
      (activeRemoteCams || [])
        .map(r => String((r && r.name) || '').trim().toLowerCase())
        .filter(Boolean)
    );

    const mergeParticipant = (raw) => {
      const name = String(raw.name || '').trim();
      const avatar = String(raw.avatar || '').trim();
      if (!name && !avatar) return;
      const key = (name || avatar.split('?')[0]).toLowerCase();
      const isSelf = Boolean(
        (selfNameLow && name.toLowerCase() === selfNameLow)
        || (selfAvatarBase && avatar && avatar.split('?')[0] === selfAvatarBase)
      );

      let entry = byKey.get(key);
      if (!entry && avatar) {
        const avBase = avatar.split('?')[0];
        for (const existing of byKey.values()) {
          if (existing.avatar && existing.avatar.split('?')[0] === avBase) {
            entry = existing;
            break;
          }
        }
      }
      if (!entry) {
        entry = {
          id: key,
          name: name || 'Participant',
          avatar: avatar || '',
          hasCamera: Boolean(raw.hasCamera),
          speaking: Boolean(raw.speaking),
          muted: Boolean(raw.muted),
          isSelf
        };
        byKey.set(key, entry);
      } else {
        if (name && entry.name === 'Participant') entry.name = name;
        if (avatar && !entry.avatar) entry.avatar = avatar;
        if (raw.hasCamera) entry.hasCamera = true;
        if (raw.speaking) entry.speaking = true;
        if (raw.muted) entry.muted = true;
        if (isSelf) entry.isSelf = true;
      }
    };

    // Strategy A: Connected Voice Channel user list in left sidebar
    try {
      const m = (lastConnectedPath || '').match(/^\\/channels\\/(\\d+)\\/(\\d+)/);
      const cid = m ? m[2] : '';
      let chItem = cid
        ? (document.querySelector('[data-list-item-id="channels___' + cid + '"]') || document.querySelector('a[href="' + lastConnectedPath + '"]'))
        : null;
      if (chItem) {
        let wrapper = chItem.closest('li') || chItem.parentElement;
        for (let up = 0; up < 3 && wrapper; up++) {
          const rows = wrapper.querySelectorAll('[class*="voiceUser"], [class*="list_"] > div, [class*="list_"] > li');
          if (rows.length > 0) {
            for (const row of rows) {
              if (row === chItem || row.contains(chItem) || chItem.contains(row)) continue;
              const av = extractAvatarUrl(row);
              const isVoiceUserRow = Boolean(row.className && typeof row.className === 'string' && /voiceUser/i.test(row.className));
              if (!av && !isVoiceUserRow) continue;
              let nm = '';
              const un = row.querySelector('[class*="username"], [class*="name_"]');
              if (un) nm = (un.textContent || '').trim();
              if (!nm) {
                const aria = (row.getAttribute('aria-label') || row.getAttribute('data-dnd-name') || '').trim();
                if (aria) nm = aria.split(',')[0].trim();
              }
              if (!nm && av) {
                for (const s of row.querySelectorAll('span, div')) {
                  if (s.children.length > 0 || s.closest('button')) continue;
                  const t = (s.textContent || '').trim();
                  if (t && t.length <= 36 && !/^(LIVE|HD|SD)$/i.test(t)) { nm = t; break; }
                }
              }
              if (nm || av) {
                mergeParticipant({
                  name: nm,
                  avatar: av,
                  hasCamera: remoteCamNameSet.has(nm.toLowerCase()),
                  speaking: isElementSpeaking(row),
                  muted: isElementMuted(row)
                });
              }
            }
            if (byKey.size > 0) break;
          }
          wrapper = wrapper.parentElement;
        }
      }
    } catch (e) {}

    // Strategy B: Voice Call Stage tiles inside <main> (catches both camera & avatar-only tiles)
    try {
      const mainEl = document.querySelector('main') || document.body;
      if (mainEl) {
        const stageAvatars = mainEl.querySelectorAll('img[src*="discordapp.com/avatars"], img[src*="discordapp.com/embed/avatars"], img[src*="discordapp.com/guilds/"]');
        for (const img of stageAvatars) {
          // Skip message chat avatars or tiny icons (< 24px) when possible
          const rect = typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : { width: 48, height: 48 };
          if (rect.width > 0 && rect.width < 28) continue;
          if (img.closest('[role="log"], [class*="chatContent"], [class*="messagesWrapper"]')) continue;

          let tile = img.parentElement;
          for (let d = 0; d < 6 && tile; d++, tile = tile.parentElement) {
            const tileAvs = tile.querySelectorAll('img[src*="discordapp.com/"]');
            if (tileAvs.length > 1) {
              tile = null;
              break;
            }
            const rectT = typeof tile.getBoundingClientRect === 'function' ? tile.getBoundingClientRect() : { width: 0, height: 0 };
            if (rectT.width >= 90 && rectT.height >= 70) break;
          }
          if (!tile) continue;

          let nm = '';
          const aria = (tile.getAttribute('aria-label') || img.getAttribute('alt') || '').trim();
          if (aria && aria.length < 48 && !/avatar|icon|image|button/i.test(aria)) {
            nm = aria.split(',')[0].trim();
          }
          if (!nm) {
            for (const c of tile.querySelectorAll('span, div')) {
              if (c.children.length > 0 || c.closest('button, [role="button"]')) continue;
              const txt = (c.textContent || '').trim();
              if (txt && txt.length >= 1 && txt.length <= 36 && !/^(LIVE|HD|SD|Watch Stream|Join Stream)$/i.test(txt)) {
                nm = txt;
                break;
              }
            }
          }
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
            avatar: img.getAttribute('src') || '',
            hasCamera: hasLiveRemoteVid || (nm && remoteCamNameSet.has(nm.toLowerCase())),
            speaking: isElementSpeaking(tile),
            muted: isElementMuted(tile)
          });
        }
      }
    } catch (e) {}

    // Ensure every active remote cam has hasCamera=true on matching participant
    for (const entry of byKey.values()) {
      if (remoteCamNameSet.has(entry.name.toLowerCase())) {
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
  // 6. WRAP window.RTCPeerConnection (W3C STANDARD — UPDATE RESILIENT!)
  // =========================================================================
  if (typeof OrigRTCPeerConnection === 'function' && !OrigRTCPeerConnection.__sdWrapped) {
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigRTCPeerConnection(...args);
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
    const participants = inVoice ? readVoiceParticipants(activeRemoteCams) : [];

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

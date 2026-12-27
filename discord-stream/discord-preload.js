/**
 * discord-stream/discord-preload.js (v2.0.0)
 * Clean, gesture-safe WebRTC & channel automation hook for https://discord.com/app.
 *
 * Key guarantees:
 * - Calls origGetDisplayMedia({ video: true, audio: false }) synchronously on line 1
 *   (no blocking awaits beforehand) so Chromium's user-gesture check NEVER expires.
 * - Attaches PipeWire stereo 48kHz system audio AFTER the video stream is acquired.
 * - Routes Discord voice <audio> elements to hardware TV speakers via setSinkId().
 * - Exposes simple, reliable actions: listGuilds, listVoiceChannels, connectAndStream,
 *   goLive, stopStream, toggleMute, toggleCamera, toggleDeafen, disconnect, setPipMode.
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

ipcRenderer.on('discord-stream-config-update', (_e, cfg) => {
  if (cfg && typeof cfg === 'object') {
    currentConfig = Object.assign({}, currentConfig, cfg);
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
  }
});

const MAIN_WORLD_HOOK = `
(function () {
  if (window.__sdDiscordHookInstalled) return;
  window.__sdDiscordHookInstalled = true;

  let activeDisplayStream = null;
  let activeAudioStream = null;
  let lastHwSinkDesc = '';
  let cachedHwOutputId = '';

  function ensurePipStyles() {
    if (document.getElementById('sd-pip-style')) return;
    const style = document.createElement('style');
    style.id = 'sd-pip-style';
    style.textContent = \`
      body.sd-flyout-pip nav[aria-label*="Server"],
      body.sd-flyout-pip [class*="guilds_"],
      body.sd-flyout-pip [class*="sidebar_"],
      body.sd-flyout-pip [class*="sidebarList_"],
      body.sd-flyout-pip [class*="membersWrap_"],
      body.sd-flyout-pip [class*="chatContent_"] form,
      body.sd-flyout-pip [class*="title_"][class*="container_"] {
        display: none !important;
      }
      body.sd-flyout-pip [class*="base_"],
      body.sd-flyout-pip [class*="content_"],
      body.sd-flyout-pip [class*="callContainer_"],
      body.sd-flyout-pip [class*="wrapper_"][class*="minimum_"] {
        margin: 0 !important;
        padding: 0 !important;
        width: 100% !important;
        height: 100% !important;
        min-height: 100vh !important;
      }
    \`;
    (document.head || document.documentElement).appendChild(style);
  }

  function stopCompanionAudio() {
    if (activeAudioStream) {
      try { activeAudioStream.getTracks().forEach(t => t.stop()); } catch (e) {}
      activeAudioStream = null;
    }
  }

  function isStreamLive() {
    return Boolean(activeDisplayStream && activeDisplayStream.getVideoTracks().some(t => t.readyState === 'live'));
  }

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

  async function routeDiscordAudioToHardwareSink(hwSinkDesc) {
    if (!hwSinkDesc || !navigator.mediaDevices) return;
    try {
      if (hwSinkDesc !== lastHwSinkDesc || !cachedHwOutputId) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outputs = devices.filter(d => d.kind === 'audiooutput');
        const target = hwSinkDesc.toLowerCase();
        const hit = outputs.find(d => (d.label || '').toLowerCase().includes(target))
          || outputs.find(d => d.deviceId !== 'default' && d.deviceId !== 'communications' && !(d.label || '').toLowerCase().includes('streamingdevice_app_audio'));
        cachedHwOutputId = hit ? hit.deviceId : '';
        lastHwSinkDesc = hwSinkDesc;
      }
      if (!cachedHwOutputId) return;
      const els = document.querySelectorAll('audio, video');
      for (const el of els) {
        if (typeof el.setSinkId === 'function' && el.sinkId !== cachedHwOutputId) {
          el.setSinkId(cachedHwOutputId).catch(() => {});
        }
      }
    } catch (e) {}
  }

  function patchMediaDevices() {
    if (!navigator.mediaDevices) return;

    // 1. Honor selected USB mic / camera in getUserMedia
    if (typeof navigator.mediaDevices.getUserMedia === 'function' && !navigator.mediaDevices.getUserMedia.__sdPatched) {
      const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const wrappedGUM = async function (constraints) {
        if (constraints && typeof constraints === 'object' && constraints.__sdInternal) {
          const clean = Object.assign({}, constraints);
          delete clean.__sdInternal;
          return origGUM(clean);
        }
        if (constraints && typeof constraints === 'object') {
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
          return origGUM(next);
        }
        return origGUM(constraints);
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
          // Call synchronously with { video: true, audio: false } so Electron's setDisplayMediaRequestHandler
          // fulfills it immediately without OverconstrainedError or expired user activation.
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

  function findButtonByLabels(labels) {
    const btns = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'));
    for (const label of labels) {
      const low = label.toLowerCase();
      const exact = btns.find(b => (b.getAttribute('aria-label') || '').toLowerCase() === low);
      if (exact) return exact;
    }
    for (const label of labels) {
      const low = label.toLowerCase();
      const partial = btns.find(b => (b.getAttribute('aria-label') || '').toLowerCase().includes(low));
      if (partial) return partial;
    }
    return null;
  }

  function readStatus() {
    const disconnectBtn = findButtonByLabels(['Disconnect', 'Leave Voice']);
    const muteBtn = findButtonByLabels(['Mute']);
    const deafenBtn = findButtonByLabels(['Deafen']);
    const stopStreamBtn = findButtonByLabels(['Stop Streaming']);
    const camOffBtn = findButtonByLabels(['Turn Off Camera']);
    const camOnBtn = findButtonByLabels(['Turn On Camera']);
    const rtcPanel = document.querySelector('[class*="rtcConnectionStatus"], [aria-label*="Voice Connected"], [class*="connection_"] a[href*="/channels/"]');
    const streaming = isStreamLive() || Boolean(stopStreamBtn);
    const inVoice = Boolean(disconnectBtn || rtcPanel || camOnBtn || camOffBtn || streaming);
    const onChannelsUrl = /\\/channels\\//i.test(location.pathname || '');
    const loggedIn = Boolean(onChannelsUrl || muteBtn || deafenBtn || document.querySelector('[aria-label="User Settings"], [data-list-item-id^="guildsnav___"]'));

    let channelName = '';
    let guildName = '';
    if (inVoice) {
      const rtcLink = document.querySelector('[class*="rtcConnectionStatus"] a, [class*="connection_"] a[href*="/channels/"]');
      if (rtcLink) {
        const text = (rtcLink.textContent || '').trim();
        if (text.includes(' / ')) {
          const parts = text.split(' / ');
          channelName = parts[0].trim();
          guildName = parts.slice(1).join(' / ').trim();
        } else {
          channelName = text;
        }
      }
      if (!channelName) {
        const sub = document.querySelector('[class*="rtcConnectionStatus"] [class*="subtext"], [class*="channel_"]');
        if (sub) channelName = (sub.textContent || '').trim();
      }
    }

    const muted = Boolean(muteBtn && muteBtn.getAttribute('aria-checked') === 'true');
    const deafened = Boolean(deafenBtn && deafenBtn.getAttribute('aria-checked') === 'true');
    const cameraOn = Boolean(camOffBtn);
    const activeCameras = document.querySelectorAll('video').length;

    return {
      loggedIn,
      inVoice,
      channelName,
      guildName,
      streaming,
      muted,
      deafened,
      cameraOn,
      activeCameras,
      audioAttached: Boolean(activeAudioStream && activeAudioStream.getAudioTracks().some(t => t.readyState === 'live'))
    };
  }

  function reportNow() {
    patchMediaDevices();
    const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
    if (cfg.echoFree && cfg.hwSinkDesc) {
      routeDiscordAudioToHardwareSink(cfg.hwSinkDesc);
    }
    if (window.__sdDiscordBridge) {
      window.__sdDiscordBridge.reportStatus(readStatus());
    }
  }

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
          const icon = img ? (img.getAttribute('src') || '') : '';
          guilds.push({ id: rawId, name: name || ('Server ' + rawId.slice(-4)), icon });
        };

        // Strategy 1: classic guildsnav___ data-list-item-id
        for (const el of Array.from(document.querySelectorAll('[data-list-item-id^="guildsnav___"]'))) {
          const rawId = (el.getAttribute('data-list-item-id') || '').replace('guildsnav___', '');
          addGuild(rawId, el);
        }

        // Strategy 2: nav links pointing to /channels/<guildId>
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
            || hasVoiceIcon
            || Boolean(el.closest('[class*="modeConnected"]'));
          if (!isVoice) return;
          seen.add(cid);
          let name = (el.querySelector('[class*="name_"], [class*="channelName_"]')?.textContent || '').trim();
          if (!name) {
            name = (el.getAttribute('aria-label') || el.textContent || '')
              .replace(/\\s*\\(voice channel\\).*$/i, '')
              .replace(/\\s*\\(stage channel\\).*$/i, '')
              .replace(/,\\s*voice channel.*$/i, '')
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
    clickShareScreenNow: () => {
      if (isStreamLive()) return { ok: true, already: true };
      const btn = findButtonByLabels(['Share Your Screen', 'Share Screen', 'Screen']);
      if (!btn) {
        return { ok: false, message: 'Share Screen button not found yet — make sure you are connected to a Voice Channel.' };
      }
      btn.click();
      // If Discord opens a Go Live confirmation dialog, click Go Live automatically
      setTimeout(() => {
        const modalBtns = Array.from(document.querySelectorAll('[role="dialog"] button, [class*="modal"] button'));
        const confirmBtn = modalBtns.find(b => /^go live$/i.test((b.textContent || '').trim()));
        if (confirmBtn) confirmBtn.click();
      }, 600);
      setTimeout(reportNow, 1100);
      return { ok: true };
    },
    joinChannel: async (opts) => {
      try {
        const gid = String((opts && opts.guildId) || '').trim();
        const cid = String((opts && opts.channelId) || '').trim();
        if (!/^\\d+$/.test(gid) || !/^\\d+$/.test(cid)) {
          return { ok: false, message: 'Select a server and voice channel first.' };
        }
        const guildEl = document.querySelector('[data-list-item-id="guildsnav___' + gid + '"]');
        if (guildEl) {
          guildEl.click();
          await new Promise(r => setTimeout(r, 450));
        }
        const chEl = document.querySelector('[data-list-item-id="channels___' + cid + '"]')
          || document.querySelector('a[href="/channels/' + gid + '/' + cid + '"]');
        if (!chEl) {
          return { ok: false, message: 'Voice channel not found. Click Refresh and try again.' };
        }
        chEl.click();
        // Wait up to 8s for voice connection to establish
        for (let i = 0; i < 16; i++) {
          await new Promise(r => setTimeout(r, 500));
          const st = readStatus();
          if (st.inVoice) {
            // Click the voice channel a second time (or RTC link) so Discord opens the Call / Cameras Grid
            const rtcLink = document.querySelector('[class*="rtcConnectionStatus"] a, [class*="connection_"] a[href*="/channels/"]');
            try { (rtcLink || chEl).click(); } catch (e) {}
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
      const btn = findButtonByLabels(['Turn Off Camera', 'Turn On Camera', 'Video']);
      if (!btn) return { ok: false, message: 'Join a Voice Channel first.' };
      btn.click();
      setTimeout(reportNow, 350);
      return { ok: true };
    },
    toggleMute: () => {
      const btn = findButtonByLabels(['Mute']);
      if (!btn) return { ok: false, message: 'Sign in to Discord first.' };
      btn.click();
      setTimeout(reportNow, 200);
      return { ok: true };
    },
    toggleDeafen: () => {
      const btn = findButtonByLabels(['Deafen']);
      if (!btn) return { ok: false, message: 'Sign in to Discord first.' };
      btn.click();
      setTimeout(reportNow, 200);
      return { ok: true };
    },
    disconnect: () => {
      window.__sdDiscordActions.stopStream();
      const btn = findButtonByLabels(['Disconnect', 'Leave Voice']);
      if (btn) btn.click();
      setTimeout(reportNow, 350);
      return { ok: true };
    },
    listDevices: async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const mics = all
          .filter(d => d.kind === 'audioinput' && !(d.label || '').toLowerCase().includes('streamingdevice_system_audio') && !(d.label || '').toLowerCase().includes('sd_discord_sys_audio'))
          .map(d => ({ deviceId: d.deviceId, label: d.label || 'Microphone' }));
        const cams = all
          .filter(d => d.kind === 'videoinput')
          .map(d => ({ deviceId: d.deviceId, label: d.label || 'USB Camera' }));
        return { ok: true, mics, cams };
      } catch (e) {
        return { ok: false, mics: [], cams: [], message: e.message };
      }
    },
    setPipMode: async (enabled) => {
      ensurePipStyles();
      if (enabled) {
        // Temporarily ensure sidebar is visible so clicking the RTC/voice channel link actually navigates to the Call / Cameras Grid
        document.body.classList.remove('sd-flyout-pip');
        const rtcLink = document.querySelector('[class*="rtcConnectionStatus"] a, [class*="connection_"] a[href*="/channels/"], [class*="modeConnected"] a');
        if (rtcLink) {
          try { rtcLink.click(); } catch (e) {}
          await new Promise(r => setTimeout(r, 220));
        }
        document.body.classList.add('sd-flyout-pip');
      } else {
        document.body.classList.remove('sd-flyout-pip');
      }
      return { ok: true };
    }
  };

  patchMediaDevices();
  ensurePipStyles();
  setInterval(reportNow, 1500);
  setTimeout(reportNow, 800);
})();
`;

function injectMainWorldHook() {
  webFrame.executeJavaScript(MAIN_WORLD_HOOK, true).catch((err) => {
    console.error('[discord-preload] Hook injection error:', err);
  });
}

window.addEventListener('DOMContentLoaded', injectMainWorldHook);
window.addEventListener('load', injectMainWorldHook);

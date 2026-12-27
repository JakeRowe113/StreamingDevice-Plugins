/**
 * discord-stream/discord-preload.js
 * Preload script injected into the persistent https://discord.com/app window.
 *
 * 1. Bridges live status, USB mic/camera devices, and stream config with backend.js.
 * 2. Wraps navigator.mediaDevices.getDisplayMedia so Go Live captures the entire
 *    X11 display + stereo 48kHz system audio from PipeWire.
 * 3. Routes Discord's voice <audio> elements directly to the hardware TV speaker
 *    (via setSinkId) when Echo-Free mode is active so VC participants talk freely
 *    on your TV with zero echo back into the Go Live stream.
 * 4. Wraps getUserMedia to honor preferred USB mic / camera selected in the rail.
 * 5. Supports compact Picture-in-Picture CSS mode (`sd-flyout-pip`) so the active
 *    call's camera grid can float cleanly over any StreamingDevice app.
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
  prepareAudioBridge: () => ipcRenderer.invoke('discord-stream-internal-prepare-audio').catch(() => ({ ok: false })),
  reportStatus: (status) => {
    try { ipcRenderer.send('discord-stream-internal-status', status); } catch (e) {}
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
    const matchDevice = (list) => {
      const inputs = list.filter(d => d.kind === 'audioinput');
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
      return '';
    };
    try {
      let devices = await navigator.mediaDevices.enumerateDevices();
      let id = matchDevice(devices);
      if (id) return id;
      await new Promise(r => setTimeout(r, 320));
      devices = await navigator.mediaDevices.enumerateDevices();
      return matchDevice(devices);
    } catch (e) {
      return '';
    }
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

    // 1. Wrap getUserMedia to honor user's chosen USB mic & camera from the control rail
    if (typeof navigator.mediaDevices.getUserMedia === 'function' && !navigator.mediaDevices.getUserMedia.__sdPatched) {
      const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const wrappedGUM = async function (constraints) {
        if (constraints && typeof constraints === 'object' && !constraints.__sdInternal) {
          const cfg = window.__sdDiscordBridge ? window.__sdDiscordBridge.getConfig() : {};
          const next = Object.assign({}, constraints);
          if (next.audio && cfg.micDeviceId) {
            if (next.audio === true) {
              next.audio = { deviceId: { ideal: cfg.micDeviceId } };
            } else if (typeof next.audio === 'object' && !next.audio.deviceId) {
              next.audio = Object.assign({}, next.audio, { deviceId: { ideal: cfg.micDeviceId } });
            }
          }
          if (next.video && cfg.camDeviceId) {
            if (next.video === true) {
              next.video = { deviceId: { ideal: cfg.camDeviceId } };
            } else if (typeof next.video === 'object' && !next.video.deviceId) {
              next.video = Object.assign({}, next.video, { deviceId: { ideal: cfg.camDeviceId } });
            }
          }
          return origGUM(next);
        }
        if (constraints && constraints.__sdInternal) {
          const clean = Object.assign({}, constraints);
          delete clean.__sdInternal;
          return origGUM(clean);
        }
        return origGUM(constraints);
      };
      wrappedGUM.__sdPatched = true;
      navigator.mediaDevices.getUserMedia = wrappedGUM;
    }

    // 2. Wrap getDisplayMedia to supply full X11 display + PipeWire system audio
    if (typeof navigator.mediaDevices.getDisplayMedia === 'function' && !navigator.mediaDevices.getDisplayMedia.__sdPatched) {
      const origGDM = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      const wrappedGDM = async function (constraints) {
        const bridge = window.__sdDiscordBridge;
        const cfg = bridge ? bridge.getConfig() : { resolution: 1080, fps: 30, includeAudio: true, echoFree: true };
        let audioInfo = null;
        if (cfg.includeAudio && bridge) {
          audioInfo = await bridge.prepareAudioBridge();
          if (audioInfo && audioInfo.echoFree && audioInfo.hwSinkDesc) {
            routeDiscordAudioToHardwareSink(audioInfo.hwSinkDesc);
          }
        }

        const targetHeight = Number(cfg.resolution) === 720 ? 720 : 1080;
        const targetWidth = targetHeight === 720 ? 1280 : 1920;
        const targetFps = Number(cfg.fps) === 60 ? 60 : 30;

        const videoReq = (constraints && typeof constraints.video === 'object')
          ? Object.assign({}, constraints.video, {
              width: { ideal: targetWidth, max: targetWidth },
              height: { ideal: targetHeight, max: targetHeight },
              frameRate: { ideal: targetFps, max: targetFps }
            })
          : {
              width: { ideal: targetWidth, max: targetWidth },
              height: { ideal: targetHeight, max: targetHeight },
              frameRate: { ideal: targetFps, max: targetFps }
            };

        const stream = await origGDM({ video: videoReq, audio: false });
        stopCompanionAudio();
        activeDisplayStream = stream;

        const vTrack = stream.getVideoTracks()[0];
        if (vTrack) {
          try {
            await vTrack.applyConstraints({
              width: { ideal: targetWidth },
              height: { ideal: targetHeight },
              frameRate: { ideal: targetFps }
            });
          } catch (e) {}

          vTrack.addEventListener('ended', () => {
            stopCompanionAudio();
            if (activeDisplayStream === stream) activeDisplayStream = null;
            if (bridge) bridge.notifyStreamEnded();
            reportNow();
          });
        }

        if (cfg.includeAudio) {
          const label = (audioInfo && audioInfo.sourceLabel) || cfg.audioSourceLabel || 'StreamingDevice_System_Audio';
          const devId = await findSystemAudioDeviceId(label);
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
              console.warn('[DiscordStream] Could not attach system audio track:', e);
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
    const loggedIn = Boolean(muteBtn || deafenBtn || document.querySelector('[aria-label="User Settings"]'));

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
        const items = Array.from(document.querySelectorAll('[data-list-item-id^="guildsnav___"]'));
        const guilds = [];
        const seen = new Set();
        for (const el of items) {
          const rawId = (el.getAttribute('data-list-item-id') || '').replace('guildsnav___', '');
          if (!/^\d+$/.test(rawId) || seen.has(rawId)) continue;
          seen.add(rawId);
          const rawName = el.getAttribute('data-dnd-name')
            || el.getAttribute('aria-label')
            || (el.querySelector('img') && el.querySelector('img').getAttribute('alt'))
            || (el.textContent || '').trim()
            || ('Server ' + rawId.slice(-4));
          const name = rawName.replace(/,\s*\d+\s+unread.*$/i, '').replace(/,\s*\d+\s+mention.*$/i, '').trim();
          const img = el.querySelector('img');
          const icon = img ? (img.getAttribute('src') || '') : '';
          guilds.push({ id: rawId, name, icon });
        }
        return { ok: true, guilds };
      } catch (e) {
        return { ok: false, guilds: [], message: e.message };
      }
    },
    listVoiceChannels: async (guildId) => {
      try {
        const gid = String(guildId || '').trim();
        if (!/^\d+$/.test(gid)) return { ok: false, channels: [], message: 'Invalid server ID' };
        const guildEl = document.querySelector(\`[data-list-item-id="guildsnav___\${gid}"]\`);
        if (guildEl) {
          guildEl.click();
          await new Promise(r => setTimeout(r, 550));
        }
        const items = Array.from(document.querySelectorAll('[data-list-item-id^="channels___"]'));
        const channels = [];
        const seen = new Set();
        for (const el of items) {
          const cid = (el.getAttribute('data-list-item-id') || '').replace('channels___', '');
          if (!/^\d+$/.test(cid) || seen.has(cid)) continue;
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          const parentAria = (el.parentElement && el.parentElement.getAttribute('aria-label') || '').toLowerCase();
          const isVoice = aria.includes('voice channel')
            || parentAria.includes('voice channel')
            || aria.includes('stage channel')
            || Boolean(el.querySelector('[class*="icon_"] path[d*="M11.383"]'))
            || Boolean(el.closest('[class*="modeConnected"]'));
          if (!isVoice) continue;
          seen.add(cid);
          let name = (el.querySelector('[class*="name_"], [class*="channelName_"]')?.textContent || '').trim();
          if (!name) {
            name = (el.getAttribute('aria-label') || el.textContent || '')
              .replace(/\s*\(voice channel\).*$/i, '')
              .replace(/\s*\(stage channel\).*$/i, '')
              .trim();
          }
          channels.push({ id: cid, guildId: gid, name: name || \`Voice \${cid.slice(-4)}\` });
        }
        return { ok: true, guildId: gid, channels };
      } catch (e) {
        return { ok: false, channels: [], message: e.message };
      }
    },
    connectChannel: async (opts) => {
      try {
        const gid = String((opts && opts.guildId) || '').trim();
        const cid = String((opts && opts.channelId) || '').trim();
        const autoStream = Boolean(opts && opts.autoStream);
        if (!/^\d+$/.test(gid) || !/^\d+$/.test(cid)) {
          return { ok: false, message: 'Select a server and voice channel first.' };
        }
        const guildEl = document.querySelector(\`[data-list-item-id="guildsnav___\${gid}"]\`);
        if (guildEl) {
          guildEl.click();
          await new Promise(r => setTimeout(r, 450));
        }
        const chEl = document.querySelector(\`[data-list-item-id="channels___\${cid}"]\`)
          || document.querySelector(\`a[href="/channels/\${gid}/\${cid}"]\`);
        if (!chEl) {
          return { ok: false, message: 'Could not find that voice channel. Try refreshing channels.' };
        }
        chEl.click();
        setTimeout(reportNow, 600);

        if (autoStream) {
          // Wait up to 8 seconds for voice connection, then trigger Go Live automatically
          for (let i = 0; i < 16; i++) {
            await new Promise(r => setTimeout(r, 500));
            const st = readStatus();
            if (st.inVoice) {
              if (!st.streaming) {
                window.__sdDiscordActions.goLive();
              }
              break;
            }
          }
        }
        setTimeout(reportNow, 1200);
        return { ok: true };
      } catch (e) {
        return { ok: false, message: e.message };
      }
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
    setPipMode: (enabled) => {
      ensurePipStyles();
      document.body.classList.toggle('sd-flyout-pip', Boolean(enabled));
      if (enabled) {
        // Focus the active Voice Channel view so the camera/participant grid is visible
        const rtcLink = document.querySelector('[class*="rtcConnectionStatus"] a, [class*="connection_"] a[href*="/channels/"]');
        if (rtcLink) {
          try { rtcLink.click(); } catch (e) {}
        }
      }
      return { ok: true };
    },
    goLive: () => {
      if (isStreamLive()) return { ok: true, already: true };
      const btn = findButtonByLabels(['Share Your Screen', 'Screen']);
      if (!btn) {
        return { ok: false, message: 'Join a Discord Voice Channel first, then click Go Live.' };
      }
      btn.click();
      setTimeout(() => {
        const modalBtns = Array.from(document.querySelectorAll('[role="dialog"] button, [class*="modal"] button'));
        const confirmBtn = modalBtns.find(b => /^go live$/i.test((b.textContent || '').trim()));
        if (confirmBtn) confirmBtn.click();
      }, 650);
      setTimeout(reportNow, 1200);
      return { ok: true };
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
      if (!btn) return { ok: false, message: 'Join a Voice Channel first to toggle your camera.' };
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
      const btn = findButtonByLabels(['Disconnect']);
      if (btn) btn.click();
      setTimeout(reportNow, 350);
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
  webFrame.executeJavaScript(MAIN_WORLD_HOOK, true).catch(() => {});
}

window.addEventListener('DOMContentLoaded', injectMainWorldHook);
injectMainWorldHook();

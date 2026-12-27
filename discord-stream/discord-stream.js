/**
 * discord-stream/discord-stream.js
 * Renderer controller for the Discord Stream plugin page.
 */
(function () {
  const { ipcRenderer } = require('electron');

  let currentState = null;
  let toastTimer = null;

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el || !msg) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function getViewportRect() {
    const vp = document.getElementById('discord-viewport');
    if (!vp) return { x: 320, y: 0, width: Math.max(320, window.innerWidth - 320), height: window.innerHeight };
    const r = vp.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height)
    };
  }

  function applyState(st) {
    if (!st) return;
    currentState = st;
    const cfg = st.config || { resolution: 1080, fps: 30, includeAudio: true, echoFree: true };

    const dot = document.getElementById('status-dot');
    const title = document.getElementById('status-title');
    const sub = document.getElementById('status-sub');
    const goLiveBtn = document.getElementById('btn-go-live');
    const muteBtn = document.getElementById('btn-mute');
    const camBtn = document.getElementById('btn-camera');
    const deafenBtn = document.getElementById('btn-deafen');
    const discBtn = document.getElementById('btn-disconnect');
    const homeBtn = document.getElementById('btn-back-home');

    if (st.streaming) {
      if (dot) dot.className = 'status-dot live';
      if (title) title.textContent = st.channelName ? `LIVE • #${st.channelName}` : 'LIVE • Streaming Screen';
      const audioNote = cfg.includeAudio
        ? (st.audioAttached ? 'System Audio ON' : (st.audioBridgeError ? `Video only (${st.audioBridgeError})` : 'System Audio Ready'))
        : 'Video Only';
      if (sub) sub.textContent = `${cfg.resolution}p ${cfg.fps}fps • ${audioNote}${st.guildName ? ` • ${st.guildName}` : ''}`;
      if (goLiveBtn) {
        goLiveBtn.className = 'btn danger';
        goLiveBtn.textContent = '■ Stop Streaming';
      }
      if (homeBtn) homeBtn.textContent = '← Keep Live & Go Home';
    } else if (st.inVoice) {
      if (dot) dot.className = 'status-dot voice';
      if (title) title.textContent = st.channelName ? `Connected • #${st.channelName}` : 'Connected to Voice';
      if (sub) sub.textContent = st.guildName
        ? `${st.guildName} — Click "Stream Entire Interface" to go live.`
        : 'Click "Stream Entire Interface" to start broadcasting.';
      if (goLiveBtn) {
        goLiveBtn.className = 'btn blurple';
        goLiveBtn.textContent = 'Stream Entire Interface';
      }
      if (homeBtn) homeBtn.textContent = '← Home';
    } else {
      if (dot) dot.className = 'status-dot';
      if (title) title.textContent = st.loggedIn ? 'Not in Voice' : 'Sign in to Discord';
      if (sub) sub.textContent = st.loggedIn
        ? 'Join any Voice Channel on the right, then click Stream Entire Interface.'
        : 'Sign in on the right (QR code or email), then join a Voice Channel.';
      if (goLiveBtn) {
        goLiveBtn.className = 'btn blurple';
        goLiveBtn.textContent = 'Stream Entire Interface';
      }
      if (homeBtn) homeBtn.textContent = '← Home';
    }

    if (discBtn) discBtn.style.display = (st.inVoice || st.streaming) ? '' : 'none';
    if (muteBtn) {
      muteBtn.textContent = st.muted ? 'Unmute' : 'Mute';
      muteBtn.classList.toggle('active-toggle', Boolean(st.muted));
    }
    if (camBtn) {
      camBtn.textContent = st.cameraOn ? 'Camera On' : 'Camera Off';
      camBtn.classList.toggle('cam-on', Boolean(st.cameraOn));
    }
    if (deafenBtn) {
      deafenBtn.textContent = st.deafened ? 'Undeafen' : 'Deafen';
      deafenBtn.classList.toggle('active-toggle', Boolean(st.deafened));
    }

    const selMic = document.getElementById('sel-mic');
    const selCam = document.getElementById('sel-cam');
    if (selMic && typeof cfg.micDeviceId === 'string') selMic.value = cfg.micDeviceId;
    if (selCam && typeof cfg.camDeviceId === 'string') selCam.value = cfg.camDeviceId;

    document.getElementById('res-720')?.classList.toggle('active', Number(cfg.resolution) === 720);
    document.getElementById('res-1080')?.classList.toggle('active', Number(cfg.resolution) !== 720);
    document.getElementById('fps-30')?.classList.toggle('active', Number(cfg.fps) !== 60);
    document.getElementById('fps-60')?.classList.toggle('active', Number(cfg.fps) === 60);

    const chkAudio = document.getElementById('chk-audio');
    const chkEcho = document.getElementById('chk-echofree');
    if (chkAudio) chkAudio.checked = Boolean(cfg.includeAudio);
    if (chkEcho) chkEcho.checked = Boolean(cfg.echoFree);
  }

  window.returnHome = async function () {
    await ipcRenderer.invoke('discord-stream-hide').catch(() => {});
    window.location.href = window.__HOST_HOME_URL || 'index.html';
  };

  window.toggleGoLive = async function () {
    if (currentState && currentState.streaming) {
      const res = await ipcRenderer.invoke('discord-stream-stop-stream').catch(() => null);
      showToast(res && res.ok ? 'Stopped Discord stream' : ((res && res.message) || 'Could not stop stream'));
      return;
    }
    const res = await ipcRenderer.invoke('discord-stream-go-live').catch(() => null);
    if (res && res.ok) {
      showToast('Starting full-interface stream...');
    } else {
      showToast((res && res.message) || 'Join a Voice Channel in Discord first.');
    }
  };

  window.toggleMute = async function () {
    const res = await ipcRenderer.invoke('discord-stream-toggle-mute').catch(() => null);
    if (res && !res.ok && res.message) showToast(res.message);
  };

  window.toggleCamera = async function () {
    const res = await ipcRenderer.invoke('discord-stream-toggle-camera').catch(() => null);
    if (res && !res.ok && res.message) showToast(res.message);
  };

  window.refreshDevices = async function (silent = false) {
    const res = await ipcRenderer.invoke('discord-stream-list-devices').catch(() => null);
    if (!res || !res.ok) {
      if (!silent) showToast('Wait for Discord to finish loading, then click Refresh');
      return;
    }
    const selMic = document.getElementById('sel-mic');
    const selCam = document.getElementById('sel-cam');
    const cfg = (currentState && currentState.config) || {};
    if (selMic) {
      const opts = ['<option value="">System Default Mic</option>']
        .concat((res.mics || []).map(m => `<option value="${String(m.deviceId).replace(/"/g, '&quot;')}">${String(m.label || 'Microphone').replace(/</g, '&lt;')}</option>`));
      selMic.innerHTML = opts.join('');
      if (cfg.micDeviceId) selMic.value = cfg.micDeviceId;
    }
    if (selCam) {
      const opts = ['<option value="">System Default Camera</option>']
        .concat((res.cams || []).map(c => `<option value="${String(c.deviceId).replace(/"/g, '&quot;')}">${String(c.label || 'USB Camera').replace(/</g, '&lt;')}</option>`));
      selCam.innerHTML = opts.join('');
      if (cfg.camDeviceId) selCam.value = cfg.camDeviceId;
    }
    if (!silent) showToast(`Found ${(res.mics || []).length} mic(s) & ${(res.cams || []).length} camera(s)`);
  };

  window.setMicDevice = async function (micDeviceId) {
    await ipcRenderer.invoke('discord-stream-set-options', { micDeviceId }).catch(() => {});
    showToast('Preferred microphone saved');
  };

  window.setCamDevice = async function (camDeviceId) {
    await ipcRenderer.invoke('discord-stream-set-options', { camDeviceId }).catch(() => {});
    showToast('Preferred camera saved');
  };

  window.toggleDeafen = async function () {
    const res = await ipcRenderer.invoke('discord-stream-toggle-deafen').catch(() => null);
    if (res && !res.ok && res.message) showToast(res.message);
  };

  window.disconnectVc = async function () {
    await ipcRenderer.invoke('discord-stream-disconnect').catch(() => {});
    showToast('Disconnected from Voice Channel');
  };

  window.setResolution = async function (resolution) {
    await ipcRenderer.invoke('discord-stream-set-options', { resolution }).catch(() => {});
    showToast(`Stream resolution set to ${resolution}p`);
  };

  window.setFps = async function (fps) {
    await ipcRenderer.invoke('discord-stream-set-options', { fps }).catch(() => {});
    showToast(`Stream frame rate set to ${fps} fps`);
  };

  window.setIncludeAudio = async function (includeAudio) {
    await ipcRenderer.invoke('discord-stream-set-options', { includeAudio: Boolean(includeAudio) }).catch(() => {});
    showToast(includeAudio ? 'System audio enabled (applies on next Go Live)' : 'System audio disabled');
  };

  window.setEchoFree = async function (echoFree) {
    await ipcRenderer.invoke('discord-stream-set-options', { echoFree: Boolean(echoFree) }).catch(() => {});
    showToast(echoFree ? 'Echo-free TV audio ON (applies on next Go Live)' : 'Standard monitor audio mode');
  };

  window.reloadDiscord = async function () {
    await ipcRenderer.invoke('discord-stream-reload').catch(() => {});
    showToast('Reloading Discord...');
  };

  window.signOutDiscord = async function () {
    if (!window.confirm('Sign out of Discord on this device?')) return;
    await ipcRenderer.invoke('discord-stream-logout').catch(() => {});
    showToast('Signed out of Discord');
  };

  // Dock the persistent Discord window into the right viewport and keep it aligned
  const vp = document.getElementById('discord-viewport');
  if (vp && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      ipcRenderer.invoke('discord-stream-resize', getViewportRect()).catch(() => {});
    });
    ro.observe(vp);
  }
  window.addEventListener('resize', () => {
    ipcRenderer.invoke('discord-stream-resize', getViewportRect()).catch(() => {});
  });

  window.addEventListener('beforeunload', () => {
    ipcRenderer.invoke('discord-stream-hide').catch(() => {});
  });

  ipcRenderer.on('discord-stream-state', (_e, st) => applyState(st));

  // Initial show & sync
  ipcRenderer.invoke('discord-stream-show', getViewportRect())
    .then((res) => { if (res && res.state) applyState(res.state); })
    .catch(() => {});
  ipcRenderer.invoke('discord-stream-get-state').then(applyState).catch(() => {});
  setTimeout(() => window.refreshDevices(true), 2500);
})();

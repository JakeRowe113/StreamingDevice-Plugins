/**
 * discord-stream/discord-stream.js (v2.0.0)
 * Simple 3-step Discord Stream UI: Select Server -> Select Channel -> Stream.
 */
(function () {
  const { ipcRenderer } = require('electron');

  let currentState = null;
  let manualRaw = false;
  let showingRaw = false;
  let guilds = [];
  let channels = [];
  let selectedGuildId = '';
  let selectedChannelId = '';
  let selectedChannelName = '';
  let guildsLoadedOnce = false;
  let connecting = false;
  let toastTimer = null;

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el || !msg) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
  }

  function getRawRect() {
    return { x: 0, y: 70, width: window.innerWidth, height: Math.max(240, window.innerHeight - 70) };
  }

  function syncRawVisibility() {
    const shouldShowRaw = Boolean(manualRaw);
    document.body.classList.toggle('show-raw', shouldShowRaw);
    const backBtn = document.getElementById('btn-back-picker');
    if (backBtn) backBtn.style.display = shouldShowRaw ? '' : 'none';

    if (shouldShowRaw && !showingRaw) {
      showingRaw = true;
      ipcRenderer.invoke('discord-stream-show', getRawRect()).catch(() => {});
    } else if (!shouldShowRaw && showingRaw) {
      showingRaw = false;
      ipcRenderer.invoke('discord-stream-hide').catch(() => {});
      if (currentState && currentState.loggedIn) {
        setTimeout(() => window.loadGuilds(false), 350);
      }
    }
  }

  window.setRawDiscord = function (show) {
    manualRaw = Boolean(show);
    syncRawVisibility();
  };

  window.openSettings = function () {
    if (showingRaw) {
      showingRaw = false;
      ipcRenderer.invoke('discord-stream-hide').catch(() => {});
    }
    document.getElementById('settings-overlay')?.classList.add('open');
    window.refreshDevices(true);
  };

  window.closeSettings = function () {
    document.getElementById('settings-overlay')?.classList.remove('open');
    syncRawVisibility();
  };

  function renderCta() {
    const btnStream = document.getElementById('btn-stream-now');
    const btnVoice = document.getElementById('btn-voice-only');
    const ready = Boolean(selectedGuildId && selectedChannelId) && !connecting;
    if (btnStream) {
      btnStream.disabled = !ready;
      btnStream.textContent = connecting
        ? 'Connecting & Starting Stream...'
        : (selectedChannelName ? `▶ Stream to #${selectedChannelName}` : '▶ Stream');
    }
    if (btnVoice) btnVoice.disabled = !ready;
  }

  function renderGuilds() {
    const strip = document.getElementById('guild-strip');
    if (!strip) return;
    if (guilds.length === 0) {
      strip.innerHTML = '<div class="empty-box" style="width: 100%;">No servers loaded yet — click Refresh or check sign-in in ⚙ Settings.</div>';
      return;
    }
    strip.innerHTML = guilds.map(g => {
      const sel = g.id === selectedGuildId ? 'selected' : '';
      const initials = (g.name || 'S').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
      const icon = g.icon ? `<img src="${esc(g.icon)}" alt="">` : esc(initials);
      return `
        <button class="guild-btn ${sel}" onclick="selectGuild('${esc(g.id)}')">
          <span class="guild-icon">${icon}</span>
          <span>${esc(g.name)}</span>
        </button>
      `;
    }).join('');
  }

  function renderChannels() {
    const grid = document.getElementById('channel-grid');
    const lbl = document.getElementById('channels-label');
    const g = guilds.find(x => x.id === selectedGuildId);
    if (lbl) lbl.textContent = g ? `2. Voice Channel — ${g.name}` : '2. Voice Channel';
    if (!grid) return;
    if (!selectedGuildId) {
      grid.innerHTML = '<div class="empty-box" style="grid-column: 1 / -1;">Select a server above.</div>';
      renderCta();
      return;
    }
    if (channels.length === 0) {
      grid.innerHTML = '<div class="empty-box" style="grid-column: 1 / -1;">No voice channels found in this server.</div>';
      renderCta();
      return;
    }
    grid.innerHTML = channels.map(c => {
      const sel = c.id === selectedChannelId ? 'selected' : '';
      return `
        <button class="channel-btn ${sel}" onclick="selectChannel('${esc(c.id)}', '${esc(c.name)}')">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0; opacity: 0.75;"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
          <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${esc(c.name)}</span>
        </button>
      `;
    }).join('');
    renderCta();
  }

  window.loadGuilds = async function (userTriggered = false) {
    const res = await ipcRenderer.invoke('discord-stream-list-guilds').catch(() => null);
    if (res && res.ok && Array.isArray(res.guilds)) {
      guilds = res.guilds;
      guildsLoadedOnce = guilds.length > 0;
      const cfg = (currentState && currentState.config) || {};
      if (!selectedGuildId && cfg.lastGuildId && guilds.some(g => g.id === cfg.lastGuildId)) {
        selectedGuildId = cfg.lastGuildId;
      } else if (!selectedGuildId && guilds.length > 0) {
        selectedGuildId = guilds[0].id;
      }
      renderGuilds();
      if (selectedGuildId) await window.selectGuild(selectedGuildId);
      if (userTriggered) showToast(`Loaded ${guilds.length} server${guilds.length === 1 ? '' : 's'}`);
    } else if (userTriggered) {
      showToast('Discord is still loading — try again in a second.');
    }
  };

  window.selectGuild = async function (guildId) {
    selectedGuildId = guildId;
    channels = [];
    renderGuilds();
    const grid = document.getElementById('channel-grid');
    if (grid) grid.innerHTML = '<div class="empty-box" style="grid-column: 1 / -1;">Loading voice channels...</div>';

    const res = await ipcRenderer.invoke('discord-stream-list-channels', guildId).catch(() => null);
    if (res && res.ok && Array.isArray(res.channels)) {
      channels = res.channels;
      const cfg = (currentState && currentState.config) || {};
      if (cfg.lastChannelId && channels.some(c => c.id === cfg.lastChannelId)) {
        const hit = channels.find(c => c.id === cfg.lastChannelId);
        selectedChannelId = hit.id;
        selectedChannelName = hit.name;
      } else if (channels.length > 0) {
        selectedChannelId = channels[0].id;
        selectedChannelName = channels[0].name;
      } else {
        selectedChannelId = '';
        selectedChannelName = '';
      }
    }
    renderChannels();
  };

  window.selectChannel = function (id, name) {
    selectedChannelId = id;
    selectedChannelName = name;
    renderChannels();
  };

  window.connectSelected = async function (autoStream) {
    if (!selectedGuildId || !selectedChannelId || connecting) return;
    connecting = true;
    renderCta();
    try {
      const res = await ipcRenderer.invoke('discord-stream-connect-channel', {
        guildId: selectedGuildId,
        channelId: selectedChannelId,
        channelName: selectedChannelName,
        autoStream: Boolean(autoStream)
      });
      if (res && !res.ok) {
        showToast(res.message || 'Could not connect to channel.');
      } else {
        showToast(autoStream ? `Live in #${selectedChannelName}!` : `Joined #${selectedChannelName}`);
      }
    } finally {
      connecting = false;
      renderCta();
    }
  };

  function applyState(st) {
    if (!st) return;
    const wasLoggedIn = Boolean(currentState && currentState.loggedIn);
    currentState = st;
    const cfg = st.config || { resolution: 1080, fps: 30, includeAudio: true, echoFree: true };

    // Automatically exit raw Discord login screen as soon as sign-in completes!
    if (!wasLoggedIn && st.loggedIn && manualRaw) {
      manualRaw = false;
      showToast('Signed in! Loading your servers...');
    }

    if (!document.getElementById('settings-overlay')?.classList.contains('open')) {
      syncRawVisibility();
    }

    if (st.loggedIn && (!wasLoggedIn || !guildsLoadedOnce)) {
      setTimeout(() => window.loadGuilds(false), 700);
      setTimeout(() => { if (!guildsLoadedOnce) window.loadGuilds(false); }, 2500);
    }

    // Top status pill
    const pill = document.getElementById('top-status-pill');
    const pillText = document.getElementById('top-status-text');
    if (pill && pillText) {
      if (st.streaming) {
        pill.className = 'status-pill live';
        pillText.textContent = st.channelName ? `LIVE • #${st.channelName}` : 'LIVE';
      } else if (st.inVoice) {
        pill.className = 'status-pill voice';
        pillText.textContent = st.channelName ? `In VC • #${st.channelName}` : 'In Voice';
      } else {
        pill.className = 'status-pill';
        pillText.textContent = st.loggedIn ? 'Ready' : (st.loading ? 'Loading...' : 'Sign In');
      }
    }

    // Switch between Sign-In view, Picker view, and Live Call view
    const inCall = Boolean(st.inVoice || st.streaming);
    const needSignIn = !st.loggedIn && !inCall;
    document.getElementById('view-signin')?.classList.toggle('active', needSignIn);
    document.getElementById('view-picker')?.classList.toggle('active', !needSignIn && !inCall);
    document.getElementById('view-live')?.classList.toggle('active', inCall);

    if (inCall) {
      const badge = document.getElementById('live-badge');
      const badgeText = document.getElementById('live-badge-text');
      const title = document.getElementById('live-channel-title');
      const sub = document.getElementById('live-channel-sub');
      const streamBtn = document.getElementById('btn-live-stream');
      if (badge) badge.className = st.streaming ? 'status-pill live' : 'status-pill voice';
      if (badgeText) badgeText.textContent = st.streaming ? 'LIVE STREAMING' : 'IN VOICE CHANNEL';
      if (title) title.textContent = st.channelName ? `#${st.channelName}` : 'Voice Channel';
      if (sub) {
        const parts = [];
        if (st.guildName) parts.push(st.guildName);
        if (st.streaming) {
          parts.push(`${cfg.resolution}p ${cfg.fps}fps`);
          parts.push(cfg.includeAudio ? (st.audioAttached ? 'System Audio ON' : 'System Audio') : 'Video Only');
        } else {
          parts.push('Connected to Voice');
        }
        const pCount = Array.isArray(st.participants) ? st.participants.length : 0;
        if (pCount > 0) {
          parts.push(`${pCount} other${pCount === 1 ? '' : 's'} in call`);
        }
        if (st.activeCameras > 0) {
          parts.push(`${st.activeCameras} camera${st.activeCameras === 1 ? '' : 's'}`);
        }
        sub.textContent = parts.join(' • ');
      }
      if (streamBtn) {
        streamBtn.textContent = st.streaming ? '■ Stop Stream' : '▶ Start Stream';
        streamBtn.className = st.streaming ? 'btn active-red' : 'btn active-blue';
      }
      const popupBtn = document.getElementById('btn-live-popup');
      if (popupBtn) {
        const pCount = Array.isArray(st.participants) ? st.participants.length : 0;
        popupBtn.textContent = st.flyoutExpanded
          ? 'Minimize Popup'
          : (st.activeCameras > 0
            ? `Show Cameras (${st.activeCameras})`
            : (pCount > 0 ? `Show Call (${pCount})` : 'Open Call Popup'));
        popupBtn.classList.toggle('active-blue', Boolean(st.flyoutExpanded));
      }
      const muteBtn = document.getElementById('btn-live-mute');
      const camBtn = document.getElementById('btn-live-cam');
      const deafenBtn = document.getElementById('btn-live-deafen');
      if (muteBtn) { muteBtn.textContent = st.muted ? 'Unmute' : 'Mute'; muteBtn.classList.toggle('active-red', Boolean(st.muted)); }
      if (camBtn) { camBtn.textContent = st.cameraOn ? 'Camera On' : 'Camera Off'; camBtn.classList.toggle('active-blue', Boolean(st.cameraOn)); }
      if (deafenBtn) { deafenBtn.textContent = st.deafened ? 'Undeafen' : 'Deafen'; deafenBtn.classList.toggle('active-red', Boolean(st.deafened)); }
    }

    // Sync Settings drawer controls
    document.getElementById('res-720')?.classList.toggle('active', Number(cfg.resolution) === 720);
    document.getElementById('res-1080')?.classList.toggle('active', Number(cfg.resolution) !== 720);
    document.getElementById('fps-30')?.classList.toggle('active', Number(cfg.fps) !== 60);
    document.getElementById('fps-60')?.classList.toggle('active', Number(cfg.fps) === 60);
    const chkAudio = document.getElementById('chk-audio');
    const chkEcho = document.getElementById('chk-echofree');
    if (chkAudio) chkAudio.checked = Boolean(cfg.includeAudio);
    if (chkEcho) chkEcho.checked = Boolean(cfg.echoFree);
    const popSize = st.popupSize || cfg.popupSize || 'md';
    document.getElementById('pop-sm')?.classList.toggle('active', popSize === 'sm');
    document.getElementById('pop-md')?.classList.toggle('active', popSize === 'md');
    document.getElementById('pop-lg')?.classList.toggle('active', popSize === 'lg');
  }

  window.returnHome = async function () {
    showingRaw = false;
    await ipcRenderer.invoke('discord-stream-hide').catch(() => {});
    window.location.href = window.__HOST_HOME_URL || 'index.html';
  };

  window.toggleGoLive = async function () {
    if (currentState && currentState.streaming) {
      await ipcRenderer.invoke('discord-stream-stop-stream').catch(() => {});
      showToast('Stopped screen stream');
    } else {
      const res = await ipcRenderer.invoke('discord-stream-go-live').catch(() => null);
      showToast(res && res.ok ? 'Starting screen stream...' : ((res && res.message) || 'Could not start stream'));
    }
  };

  window.toggleMute = async function () { await ipcRenderer.invoke('discord-stream-toggle-mute').catch(() => {}); };
  window.toggleCamera = async function () { await ipcRenderer.invoke('discord-stream-toggle-camera').catch(() => {}); };
  window.toggleDeafen = async function () { await ipcRenderer.invoke('discord-stream-toggle-deafen').catch(() => {}); };
  window.togglePopup = async function () { await ipcRenderer.invoke('discord-stream-toggle-flyout').catch(() => {}); };
  window.setPopupSize = (popupSize) => ipcRenderer.invoke('discord-stream-set-options', { popupSize }).catch(() => {});
  window.resetPopupPosition = async function () {
    await ipcRenderer.invoke('discord-stream-reset-popup-pos').catch(() => {});
    showToast('Popup position reset to top-right');
  };
  window.disconnectVc = async function () {
    await ipcRenderer.invoke('discord-stream-disconnect').catch(() => {});
    showToast('Left Voice Channel');
  };

  window.refreshDevices = async function (silent = false) {
    const res = await ipcRenderer.invoke('discord-stream-list-devices').catch(() => null);
    if (!res || !res.ok) return;
    const cfg = (currentState && currentState.config) || {};
    const selMic = document.getElementById('sel-mic');
    const selCam = document.getElementById('sel-cam');
    if (selMic) {
      selMic.innerHTML = ['<option value="">System Default Microphone</option>']
        .concat((res.mics || []).map(m => `<option value="${esc(m.deviceId)}">${esc(m.label || 'Microphone')}</option>`)).join('');
      if (cfg.micDeviceId) selMic.value = cfg.micDeviceId;
    }
    if (selCam) {
      selCam.innerHTML = ['<option value="">System Default Camera</option>']
        .concat((res.cams || []).map(c => `<option value="${esc(c.deviceId)}">${esc(c.label || 'USB Camera')}</option>`)).join('');
      if (cfg.camDeviceId) selCam.value = cfg.camDeviceId;
    }
    if (!silent) showToast(`Found ${(res.mics || []).length} mic(s) & ${(res.cams || []).length} camera(s)`);
  };

  window.setMicDevice = (micDeviceId) => ipcRenderer.invoke('discord-stream-set-options', { micDeviceId }).catch(() => {});
  window.setCamDevice = (camDeviceId) => ipcRenderer.invoke('discord-stream-set-options', { camDeviceId }).catch(() => {});
  window.setResolution = (resolution) => ipcRenderer.invoke('discord-stream-set-options', { resolution }).catch(() => {});
  window.setFps = (fps) => ipcRenderer.invoke('discord-stream-set-options', { fps }).catch(() => {});
  window.setIncludeAudio = (includeAudio) => ipcRenderer.invoke('discord-stream-set-options', { includeAudio: Boolean(includeAudio) }).catch(() => {});
  window.setEchoFree = (echoFree) => ipcRenderer.invoke('discord-stream-set-options', { echoFree: Boolean(echoFree) }).catch(() => {});

  window.reloadDiscord = async function () {
    guildsLoadedOnce = false;
    await ipcRenderer.invoke('discord-stream-reload').catch(() => {});
    showToast('Reloading Discord...');
  };

  window.signOutDiscord = async function () {
    if (!window.confirm('Sign out of Discord on this device?')) return;
    window.closeSettings();
    guilds = [];
    channels = [];
    guildsLoadedOnce = false;
    manualRaw = false;
    await ipcRenderer.invoke('discord-stream-logout').catch(() => {});
    showToast('Signed out');
  };

  window.addEventListener('resize', () => {
    if (showingRaw) ipcRenderer.invoke('discord-stream-resize', getRawRect()).catch(() => {});
  });
  window.addEventListener('beforeunload', () => {
    ipcRenderer.invoke('discord-stream-hide').catch(() => {});
  });

  ipcRenderer.on('discord-stream-state', (_e, st) => applyState(st));

  ipcRenderer.invoke('discord-stream-ensure-bg')
    .then((res) => { if (res && res.state) applyState(res.state); })
    .catch(() => {});
  setTimeout(() => {
    if (currentState && currentState.loggedIn && !guildsLoadedOnce) window.loadGuilds(false);
  }, 2000);
})();

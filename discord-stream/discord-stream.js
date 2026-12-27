/**
 * discord-stream/discord-stream.js
 * Bot-like Console Channel Picker controller for the Discord Stream plugin.
 * Shows raw Discord only for initial sign-in (or when toggled manually);
 * once signed in, gives a clean Server -> Voice Channel -> Connect & Stream UI.
 */
(function () {
  const { ipcRenderer } = require('electron');

  let currentState = null;
  let forceRawDiscord = false;
  let showingRaw = false;
  let guilds = [];
  let channels = [];
  let selectedGuildId = '';
  let selectedChannelId = '';
  let selectedChannelName = '';
  let guildsLoadedOnce = false;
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
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function getViewportRect() {
    const vp = document.getElementById('discord-viewport');
    if (!vp) return { x: 326, y: 0, width: Math.max(320, window.innerWidth - 326), height: window.innerHeight };
    const r = vp.getBoundingClientRect();
    if (r.width < 100) return { x: 326, y: 0, width: Math.max(320, window.innerWidth - 326), height: window.innerHeight };
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  }

  function syncRawMode(loggedIn) {
    const shouldShowRaw = Boolean(forceRawDiscord || !loggedIn);
    document.body.classList.toggle('show-raw-discord', shouldShowRaw);
    const rawBtn = document.getElementById('btn-toggle-raw');
    if (rawBtn) {
      rawBtn.textContent = shouldShowRaw ? '← Back to Channel Picker' : 'Show Raw Discord UI';
    }
    if (shouldShowRaw && !showingRaw) {
      showingRaw = true;
      ipcRenderer.invoke('discord-stream-show', getViewportRect()).catch(() => {});
    } else if (!shouldShowRaw && showingRaw) {
      showingRaw = false;
      ipcRenderer.invoke('discord-stream-hide').catch(() => {});
    }
  }

  function renderConnectBar() {
    const lbl = document.getElementById('selected-channel-label');
    const btnVoice = document.getElementById('btn-connect-voice');
    const btnStream = document.getElementById('btn-connect-stream');
    const hasSel = Boolean(selectedGuildId && selectedChannelId);
    const g = guilds.find(x => x.id === selectedGuildId);
    if (lbl) {
      lbl.textContent = hasSel
        ? `${g ? `${g.name} / ` : ''}#${selectedChannelName}`
        : 'Select a voice channel above';
    }
    if (btnVoice) btnVoice.disabled = !hasSel;
    if (btnStream) btnStream.disabled = !hasSel;
  }

  function renderGuilds() {
    const grid = document.getElementById('guild-grid');
    if (!grid) return;
    if (guilds.length === 0) {
      grid.innerHTML = '<div class="empty-state">No servers loaded yet. Click <strong>Refresh Channels</strong> or open Raw Discord to verify sign-in.</div>';
      return;
    }
    grid.innerHTML = guilds.map(g => {
      const sel = g.id === selectedGuildId ? 'selected' : '';
      const initials = (g.name || 'S').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
      const av = g.icon ? `<img src="${esc(g.icon)}" alt="">` : esc(initials);
      return `
        <button class="guild-card ${sel}" onclick="selectGuild('${esc(g.id)}')">
          <div class="guild-avatar">${av}</div>
          <div class="guild-name">${esc(g.name)}</div>
        </button>
      `;
    }).join('');
  }

  function renderChannels() {
    const grid = document.getElementById('channel-grid');
    const heading = document.getElementById('channels-heading');
    const g = guilds.find(x => x.id === selectedGuildId);
    if (heading) heading.textContent = g ? `2. Voice Channels in ${g.name}` : '2. Select Voice Channel';
    if (!grid) return;
    if (!selectedGuildId) {
      grid.innerHTML = '<div class="empty-state">Pick a server above to see its voice channels.</div>';
      return;
    }
    if (channels.length === 0) {
      grid.innerHTML = '<div class="empty-state">No voice channels found in this server. Click <strong>Refresh Channels</strong> to retry.</div>';
      return;
    }
    grid.innerHTML = channels.map(c => {
      const sel = c.id === selectedChannelId ? 'selected' : '';
      return `
        <button class="channel-card ${sel}" onclick="selectChannel('${esc(c.id)}', '${esc(c.name)}')">
          <div class="channel-icon">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
          </div>
          <div style="font-size: 0.9rem; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${esc(c.name)}</div>
        </button>
      `;
    }).join('');
    renderConnectBar();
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
      if (selectedGuildId) {
        await window.selectGuild(selectedGuildId, true);
      }
      if (userTriggered) showToast(`Loaded ${guilds.length} server${guilds.length === 1 ? '' : 's'}`);
    } else if (userTriggered) {
      showToast('Waiting for Discord to finish loading...');
    }
  };

  window.selectGuild = async function (guildId, silent = false) {
    selectedGuildId = guildId;
    channels = [];
    renderGuilds();
    const grid = document.getElementById('channel-grid');
    if (grid) grid.innerHTML = '<div class="empty-state">Loading voice channels...</div>';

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
    if (!silent && channels.length === 0) showToast('No voice channels found in that server');
  };

  window.selectChannel = function (channelId, channelName) {
    selectedChannelId = channelId;
    selectedChannelName = channelName;
    renderChannels();
  };

  window.connectSelected = async function (autoStream) {
    if (!selectedGuildId || !selectedChannelId) {
      showToast('Select a server and voice channel first');
      return;
    }
    showToast(autoStream ? `Connecting to #${selectedChannelName} & starting stream...` : `Joining #${selectedChannelName}...`);
    const res = await ipcRenderer.invoke('discord-stream-connect-channel', {
      guildId: selectedGuildId,
      channelId: selectedChannelId,
      channelName: selectedChannelName,
      autoStream: Boolean(autoStream)
    }).catch(() => null);
    if (res && !res.ok && res.message) {
      showToast(res.message);
    }
  };

  window.toggleRawDiscord = function () {
    forceRawDiscord = !forceRawDiscord;
    syncRawMode(Boolean(currentState && currentState.loggedIn));
  };

  function applyState(st) {
    if (!st) return;
    const wasLoggedIn = Boolean(currentState && currentState.loggedIn);
    currentState = st;
    const cfg = st.config || { resolution: 1080, fps: 30, includeAudio: true, echoFree: true };

    syncRawMode(Boolean(st.loggedIn));
    if (st.loggedIn && (!wasLoggedIn || !guildsLoadedOnce)) {
      setTimeout(() => window.loadGuilds(false), 600);
      setTimeout(() => window.refreshDevices(true), 1200);
    }

    const card = document.getElementById('status-card');
    const dot = document.getElementById('status-dot');
    const title = document.getElementById('status-title');
    const sub = document.getElementById('status-sub');
    const goLiveBtn = document.getElementById('btn-go-live');
    const muteBtn = document.getElementById('btn-mute');
    const camBtn = document.getElementById('btn-camera');
    const deafenBtn = document.getElementById('btn-deafen');
    const discBtn = document.getElementById('btn-disconnect');
    const homeBtn = document.getElementById('btn-back-home');

    if (card) {
      card.classList.toggle('is-live-alert', Boolean(st.streaming));
      card.classList.toggle('in-voice-alert', Boolean(st.inVoice && !st.streaming));
    }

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
      if (homeBtn) homeBtn.textContent = '← Keep Live & Home';
    } else if (st.inVoice) {
      if (dot) dot.className = 'status-dot voice';
      if (title) title.textContent = st.channelName ? `IN VC • #${st.channelName}` : 'IN VOICE CHANNEL';
      if (sub) sub.textContent = st.guildName
        ? `${st.guildName} — You are currently live in voice.`
        : 'Connected to Voice Channel.';
      if (goLiveBtn) {
        goLiveBtn.className = 'btn blurple';
        goLiveBtn.textContent = 'Stream Entire Interface';
      }
      if (homeBtn) homeBtn.textContent = '← Keep Call & Home';
    } else {
      if (dot) dot.className = 'status-dot';
      if (title) title.textContent = st.loggedIn ? 'Not in Voice' : 'Sign in to Discord';
      if (sub) sub.textContent = st.loggedIn
        ? 'Pick a server & voice channel on the right to connect.'
        : 'Sign in on the right (QR code or email) once.';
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
    showingRaw = false;
    await ipcRenderer.invoke('discord-stream-hide').catch(() => {});
    window.location.href = window.__HOST_HOME_URL || 'index.html';
  };

  window.toggleGoLive = async function () {
    if (currentState && currentState.streaming) {
      const res = await ipcRenderer.invoke('discord-stream-stop-stream').catch(() => null);
      showToast(res && res.ok ? 'Stopped Discord stream' : ((res && res.message) || 'Could not stop stream'));
      return;
    }
    if (!currentState || !currentState.inVoice) {
      if (selectedGuildId && selectedChannelId) {
        return window.connectSelected(true);
      }
      showToast('Pick a voice channel on the right first');
      return;
    }
    const res = await ipcRenderer.invoke('discord-stream-go-live').catch(() => null);
    showToast(res && res.ok ? 'Starting full-interface stream...' : ((res && res.message) || 'Could not start stream'));
  };

  window.toggleMute = async function () {
    const res = await ipcRenderer.invoke('discord-stream-toggle-mute').catch(() => null);
    if (res && !res.ok && res.message) showToast(res.message);
  };

  window.toggleCamera = async function () {
    const res = await ipcRenderer.invoke('discord-stream-toggle-camera').catch(() => null);
    if (res && !res.ok && res.message) showToast(res.message);
  };

  window.toggleDeafen = async function () {
    const res = await ipcRenderer.invoke('discord-stream-toggle-deafen').catch(() => null);
    if (res && !res.ok && res.message) showToast(res.message);
  };

  window.disconnectVc = async function () {
    await ipcRenderer.invoke('discord-stream-disconnect').catch(() => {});
    showToast('Left Voice Channel');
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
      selMic.innerHTML = ['<option value="">System Default Mic</option>']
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

  window.setMicDevice = async function (micDeviceId) {
    await ipcRenderer.invoke('discord-stream-set-options', { micDeviceId }).catch(() => {});
    showToast('Preferred microphone saved');
  };

  window.setCamDevice = async function (camDeviceId) {
    await ipcRenderer.invoke('discord-stream-set-options', { camDeviceId }).catch(() => {});
    showToast('Preferred camera saved');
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
    showToast(includeAudio ? 'System audio enabled' : 'System audio disabled');
  };

  window.setEchoFree = async function (echoFree) {
    await ipcRenderer.invoke('discord-stream-set-options', { echoFree: Boolean(echoFree) }).catch(() => {});
    showToast(echoFree ? 'Echo-free TV audio ON' : 'Standard monitor audio mode');
  };

  window.reloadDiscord = async function () {
    guildsLoadedOnce = false;
    await ipcRenderer.invoke('discord-stream-reload').catch(() => {});
    showToast('Reloading Discord...');
  };

  window.signOutDiscord = async function () {
    if (!window.confirm('Sign out of Discord on this device?')) return;
    guilds = [];
    channels = [];
    guildsLoadedOnce = false;
    await ipcRenderer.invoke('discord-stream-logout').catch(() => {});
    showToast('Signed out of Discord');
  };

  const vp = document.getElementById('discord-viewport');
  if (vp && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (showingRaw) ipcRenderer.invoke('discord-stream-resize', getViewportRect()).catch(() => {});
    });
    ro.observe(vp);
  }
  window.addEventListener('resize', () => {
    if (showingRaw) ipcRenderer.invoke('discord-stream-resize', getViewportRect()).catch(() => {});
  });
  window.addEventListener('beforeunload', () => {
    ipcRenderer.invoke('discord-stream-hide').catch(() => {});
  });

  ipcRenderer.on('discord-stream-state', (_e, st) => applyState(st));

  // Boot Discord quietly in the background (shows raw UI automatically if not signed in)
  ipcRenderer.invoke('discord-stream-ensure-bg')
    .then((res) => { if (res && res.state) applyState(res.state); })
    .catch(() => {});
  setTimeout(() => {
    if (currentState && currentState.loggedIn && !guildsLoadedOnce) {
      window.loadGuilds(false);
    }
  }, 2200);
})();

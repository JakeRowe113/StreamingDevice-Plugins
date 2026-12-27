/**
 * discord-desktop/discord-desktop.js (v1.0.0)
 * Simple control page for the native Linux Vesktop Discord Desktop plugin.
 */
(function () {
  const { ipcRenderer } = require('electron');

  let currentState = null;
  let toastTimer = null;

  const SIZE_LABELS = { sm: 'S', md: 'M', lg: 'L' };
  const CORNER_LABELS = {
    'top-right': 'Top-Right',
    'bottom-right': 'Bottom-Right',
    'bottom-left': 'Bottom-Left',
    'top-left': 'Top-Left'
  };

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el || !msg) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
  }

  function applyState(st) {
    if (!st) return;
    currentState = st;

    const pill = document.getElementById('top-status-pill');
    const pillText = document.getElementById('top-status-text');
    const badge = document.getElementById('hero-badge');
    const badgeText = document.getElementById('hero-badge-text');
    const title = document.getElementById('hero-title');
    const primaryBtn = document.getElementById('btn-primary');
    const runningRow = document.getElementById('running-actions');
    const errBox = document.getElementById('err-box');
    const infoBox = document.getElementById('info-box');
    const micWarn = document.getElementById('mic-warn');

    const busy = Boolean(st.installing || st.launching);

    if (pill && pillText) {
      if (st.installing) {
        pill.className = 'status-pill busy';
        pillText.textContent = 'Downloading...';
      } else if (st.launching) {
        pill.className = 'status-pill busy';
        pillText.textContent = 'Starting...';
      } else if (st.running) {
        pill.className = 'status-pill running';
        pillText.textContent = st.popoutOpen ? 'Running • Popout Active' : 'Running';
      } else if (st.installed) {
        pill.className = 'status-pill';
        pillText.textContent = st.clientLabel || 'Ready';
      } else {
        pill.className = 'status-pill';
        pillText.textContent = 'Not Installed';
      }
    }

    if (badge && badgeText) {
      badge.className = st.running ? 'status-pill running' : (busy ? 'status-pill busy' : 'status-pill');
      badgeText.textContent = st.running
        ? (st.popoutOpen ? `${st.clientLabel} • Call Popout Pinned` : `${st.clientLabel} Running in Background`)
        : (st.installed ? `${st.clientLabel} Ready` : 'Vesktop Runtime Required');
    }

    if (title) {
      title.textContent = st.running ? 'Discord Desktop is Running' : 'Discord Desktop';
    }

    if (primaryBtn) {
      primaryBtn.disabled = busy;
      if (st.installing) {
        primaryBtn.textContent = 'Downloading Vesktop...';
      } else if (st.launching) {
        primaryBtn.textContent = 'Starting Discord Desktop...';
      } else if (!st.installed) {
        primaryBtn.textContent = '⬇ Download & Install Vesktop (~116 MB)';
      } else if (st.running) {
        primaryBtn.textContent = '↗ Switch to Discord Desktop';
      } else {
        primaryBtn.textContent = '▶ Open Discord Desktop';
      }
    }

    if (runningRow) {
      runningRow.style.display = st.running ? 'flex' : 'none';
    }

    const szBtn = document.getElementById('btn-pop-size');
    const cnBtn = document.getElementById('btn-pop-corner');
    if (szBtn) szBtn.textContent = `Popout Size: ${SIZE_LABELS[st.popoutSize] || 'M'}`;
    if (cnBtn) cnBtn.textContent = `Corner: ${CORNER_LABELS[st.popoutCorner] || 'Top-Right'}`;

    if (errBox) {
      errBox.textContent = st.lastError || '';
      errBox.classList.toggle('visible', Boolean(st.lastError));
    }
    if (infoBox) {
      infoBox.textContent = st.statusMessage || '';
      infoBox.classList.toggle('visible', Boolean(st.statusMessage));
    }
    if (micWarn) {
      micWarn.classList.toggle('visible', st.hasPhysicalMic === false && st.installed);
    }

    // Sync Settings drawer segmented controls
    ['sm', 'md', 'lg'].forEach((k) => {
      document.getElementById(`sz-${k}`)?.classList.toggle('active', (st.popoutSize || 'md') === k);
    });
    ['top-right', 'bottom-right', 'bottom-left', 'top-left'].forEach((k) => {
      document.getElementById(`cn-${k}`)?.classList.toggle('active', (st.popoutCorner || 'top-right') === k);
    });
    const reinstBtn = document.getElementById('btn-reinstall');
    if (reinstBtn) reinstBtn.disabled = busy;
  }

  window.primaryAction = async function () {
    if (!currentState) return;
    if (!currentState.installed) {
      await window.installVesktop();
      return;
    }
    const ch = currentState.running ? 'discord-desktop-focus-discord' : 'discord-desktop-open';
    const res = await ipcRenderer.invoke(ch).catch(() => null);
    if (res && !res.ok && res.message) {
      showToast(res.message);
    }
  };

  window.installVesktop = async function () {
    window.closeSettings();
    showToast('Downloading native Vesktop for Linux...');
    const res = await ipcRenderer.invoke('discord-desktop-install').catch(() => null);
    if (res && res.ok) {
      showToast(`Vesktop v${res.version} installed!`);
    } else if (res && res.message) {
      showToast(res.message);
    }
  };

  window.quitDiscord = async function () {
    await ipcRenderer.invoke('discord-desktop-quit').catch(() => {});
    showToast('Closed Discord Desktop');
  };

  window.cyclePopoutSize = async function () {
    const res = await ipcRenderer.invoke('discord-desktop-cycle-popout-size').catch(() => null);
    if (res && res.ok) showToast(`Call Popout size: ${SIZE_LABELS[res.popoutSize] || res.popoutSize}`);
  };

  window.cyclePopoutCorner = async function () {
    const res = await ipcRenderer.invoke('discord-desktop-cycle-popout-corner').catch(() => null);
    if (res && res.ok) showToast(`Call Popout corner: ${CORNER_LABELS[res.popoutCorner] || res.popoutCorner}`);
  };

  window.setPopoutSize = (sz) => ipcRenderer.invoke('discord-desktop-cycle-popout-size', sz).catch(() => {});
  window.setPopoutCorner = (cn) => ipcRenderer.invoke('discord-desktop-cycle-popout-corner', cn).catch(() => {});

  window.resetSwitcherPos = async function () {
    await ipcRenderer.invoke('discord-desktop-reset-switcher-pos').catch(() => {});
    showToast('Switcher bar reset to top-right');
  };

  window.openSettings = () => document.getElementById('settings-overlay')?.classList.add('open');
  window.closeSettings = () => document.getElementById('settings-overlay')?.classList.remove('open');

  window.refreshLogs = async function () {
    const pre = document.getElementById('log-content');
    if (pre) pre.textContent = 'Loading...';
    const res = await ipcRenderer.invoke('discord-desktop-get-log').catch(() => null);
    if (pre) pre.textContent = (res && res.log) || 'No log entries yet.';
  };

  window.openLogs = function () {
    document.getElementById('log-overlay')?.classList.add('open');
    window.refreshLogs();
  };
  window.closeLogs = () => document.getElementById('log-overlay')?.classList.remove('open');

  window.returnHome = function () {
    window.location.href = window.__HOST_HOME_URL || 'index.html';
  };

  ipcRenderer.on('discord-desktop-state', (_e, st) => applyState(st));
  ipcRenderer.invoke('discord-desktop-get-state').then(applyState).catch(() => {});
})();

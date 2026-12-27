/**
 * discord-stream/discord-stream.js (v3.0.0 — Vesktop Desktop Edition)
 */
(function () {
  const { ipcRenderer } = require('electron');

  function applyState(st) {
    if (!st) return;
    const pill = document.getElementById('status-pill');
    const openBtn = document.getElementById('btn-open');
    const instBtn = document.getElementById('btn-install');
    const tvBtn = document.getElementById('btn-tv');
    const quitBtn = document.getElementById('btn-quit');
    const msg = document.getElementById('status-msg');

    if (pill) {
      pill.className = st.running ? 'pill running' : 'pill';
      pill.textContent = st.installing
        ? 'Installing Vesktop...'
        : (st.running ? `● Running (${st.clientLabel})` : (st.installed ? `Ready (${st.clientLabel})` : 'Not Installed'));
    }

    if (openBtn) {
      openBtn.style.display = st.installed ? '' : 'none';
      openBtn.textContent = st.running ? 'Bring Discord to Front' : 'Open Discord';
    }
    if (instBtn) {
      instBtn.style.display = st.installed ? 'none' : '';
      instBtn.disabled = Boolean(st.installing);
      instBtn.textContent = st.installing ? 'Installing Vesktop...' : 'Install Discord (Vesktop)';
    }
    if (tvBtn) tvBtn.style.display = st.running ? '' : 'none';
    if (quitBtn) quitBtn.style.display = st.running ? '' : 'none';
    if (msg && st.lastMessage) msg.textContent = st.lastMessage;
  }

  window.goHome = function () {
    window.location.href = window.__HOST_HOME_URL || 'index.html';
  };

  window.openDiscord = async function () {
    const res = await ipcRenderer.invoke('discord-stream-open').catch(() => null);
    if (res && res.state) applyState(res.state);
    if (res && !res.ok && res.message) {
      const msg = document.getElementById('status-msg');
      if (msg) msg.textContent = res.message;
    }
  };

  window.installVesktop = async function () {
    const msg = document.getElementById('status-msg');
    if (msg) msg.textContent = 'Downloading Vesktop from Flathub (this may take a minute)...';
    const res = await ipcRenderer.invoke('discord-stream-install').catch(() => null);
    if (res && res.state) applyState(res.state);
    if (msg) msg.textContent = (res && res.ok) ? 'Installed! Click Open Discord to launch.' : ((res && res.message) || 'Install failed.');
  };

  window.quitDiscord = async function () {
    const res = await ipcRenderer.invoke('discord-stream-quit').catch(() => null);
    if (res && res.state) applyState(res.state);
  };

  ipcRenderer.on('discord-stream-state', (_e, st) => applyState(st));
  ipcRenderer.invoke('discord-stream-get-state').then((st) => {
    applyState(st);
    // Auto-launch Vesktop immediately when opening the Discord Stream tile if already installed!
    if (st && st.installed && !st.running) {
      window.openDiscord();
    }
  }).catch(() => {});
})();

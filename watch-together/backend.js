/**
 * watch-together/backend.js
 * Main-process backend module for the Watch Together plugin.
 * Coordinates LAN playback synchronization across StreamingDevice hosts.
 */
const { WatchSyncEngine } = require('./watch-sync');

function init(hostApi) {
  const engine = new WatchSyncEngine({ deviceName: hostApi.getDeviceName() });

  engine.on('status', (status) => {
    hostApi.sendToMain('watch-sync-status', status);
    const wc = hostApi.getActiveGuestWebContents();
    if (wc && !wc.isDestroyed()) {
      try { wc.send('watch-sync-active', Boolean(status && status.active)); } catch (e) {}
    }
  });

  engine.on('apply-state', (state) => {
    const wc = hostApi.getActiveGuestWebContents();
    if (wc && !wc.isDestroyed()) {
      try {
        wc.send('watch-sync-command', {
          state,
          clockOffsetMs: engine.clockOffsetMs || 0
        });
      } catch (e) {}
    }
  });

  engine.on('navigate', ({ url, ua }) => {
    if (url) hostApi.loadViewerUrl(url, ua || '');
  });

  const offName = hostApi.onDeviceNameChanged((name) => {
    if (typeof engine.setDeviceName === 'function') engine.setDeviceName(name);
  });

  const offNav = hostApi.onGuestNavigate(({ url, ua }) => {
    if (engine.role !== 'idle' && url) {
      engine.reportLocalUrlChange(url, ua || '');
    }
  });

  const offAttach = hostApi.onGuestAttach((wc) => {
    if (engine.role !== 'idle' && wc && !wc.isDestroyed()) {
      try { wc.send('watch-sync-active', true); } catch (e) {}
      if (engine.roomState && engine.roomState.hostTimeMs) {
        setTimeout(() => {
          if (!wc.isDestroyed() && engine.role !== 'idle') {
            try {
              wc.send('watch-sync-command', {
                state: engine.roomState,
                clockOffsetMs: engine.clockOffsetMs || 0
              });
            } catch (e) {}
          }
        }, 1200);
      }
    }
  });

  hostApi.handle('watch-sync-get-status', () => {
    engine.startDiscovery();
    return engine.getStatus();
  });
  hostApi.handle('watch-sync-host', async (_e, opts = {}) => await engine.hostRoom(opts));
  hostApi.handle('watch-sync-join', async (_e, opts = {}) => await engine.joinRoom(opts));
  hostApi.handle('watch-sync-leave', () => {
    engine.leaveRoom();
    return { ok: true, status: engine.getStatus() };
  });
  hostApi.handle('watch-sync-update-settings', (_e, opts = {}) => engine.updateRoomSettings(opts));
  hostApi.handle('watch-sync-launch-url', (_e, payload = {}) => {
    const url = String(payload.url || '').trim();
    const ua = String(payload.ua || '').trim();
    if (!url) return { ok: false, error: 'Missing URL' };
    if (engine.role !== 'idle') engine.reportLocalUrlChange(url, ua);
    hostApi.loadViewerUrl(url, ua);
    return { ok: true };
  });
  hostApi.on('watch-sync-video-event', (_e, evt) => {
    if (engine.role === 'idle') return;
    engine.reportLocalVideoEvent(evt);
  });

  return () => {
    try { if (offName) offName(); } catch (e) {}
    try { if (offNav) offNav(); } catch (e) {}
    try { if (offAttach) offAttach(); } catch (e) {}
    try { engine.leaveRoom(); engine.stopDiscovery(); } catch (e) {}
  };
}

module.exports = { init };

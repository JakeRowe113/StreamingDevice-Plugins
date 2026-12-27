/**
 * discord-stream/backend.js
 * Main-process backend for the Discord Stream plugin.
 *
 * Features:
 * - Persistent background Discord Electron window (persist:discord-stream,
 *   backgroundThrottling: false) for uninterrupted VC & Go Live streaming.
 * - Zero-picker full-interface screen share via desktopCapturer.
 * - Echo-free PipeWire stereo system audio (apps -> capture sink -> TV + Go Live,
 *   while Discord VC voices play directly to TV hardware speakers via setSinkId).
 * - USB Mic & Camera device selection + Camera On/Off control.
 * - Collapsible Active Call Flyout overlay (floating pill -> live PiP Camera Grid
 *   + quick Mute/Cam/Deafen/Stream/Disconnect bar over any app).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserWindow, session, desktopCapturer } = require('electron');
const { SystemAudioBridge, SOURCE_DESC } = require('./audio-bridge');

const PARTITION = 'persist:discord-stream';
const DISCORD_URL = 'https://discord.com/app';
const CONFIG_PATH = path.join(os.homedir(), '.config', 'streaming-device', 'discord-stream.json');
const CHROME_LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_CONFIG = {
  resolution: 1080,
  fps: 30,
  includeAudio: true,
  echoFree: true,
  micDeviceId: '',
  camDeviceId: '',
  lastGuildId: '',
  lastChannelId: '',
  lastChannelName: ''
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return Object.assign({}, DEFAULT_CONFIG, parsed);
    }
  } catch (e) {}
  return Object.assign({}, DEFAULT_CONFIG);
}

function saveConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  } catch (e) {}
}

function init(hostApi) {
  const audioBridge = new SystemAudioBridge();
  let config = loadConfig();
  let discordWin = null;
  let flyoutWin = null;
  let docked = false;
  let flyoutExpanded = false;
  let lastDockRect = null;
  let sessionConfigured = false;
  let audioBridgeReady = false;
  let audioBridgeError = '';
  let hwSinkDesc = '';

  let state = {
    windowCreated: false,
    loading: false,
    docked: false,
    flyoutVisible: false,
    flyoutExpanded: false,
    loggedIn: false,
    inVoice: false,
    channelName: '',
    guildName: '',
    streaming: false,
    muted: false,
    deafened: false,
    cameraOn: false,
    activeCameras: 0,
    audioAttached: false,
    audioBridgeReady: false,
    audioBridgeError: '',
    config: Object.assign({}, config)
  };

  function broadcastState() {
    state.docked = docked;
    state.flyoutExpanded = flyoutExpanded;
    state.flyoutVisible = Boolean((state.inVoice || state.streaming) && !docked);
    state.audioBridgeReady = audioBridgeReady;
    state.audioBridgeError = audioBridgeError;
    state.config = Object.assign({}, config);
    const snap = Object.assign({}, state);
    hostApi.sendToMain('discord-stream-state', snap);
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.webContents.send('discord-stream-state', snap); } catch (e) {}
    }
  }

  function pushConfigToDiscord() {
    if (!discordWin || discordWin.isDestroyed()) return;
    try {
      // Keep Discord voice audio unmuted so people in the call play through the TV speakers;
      // echo-free separation is handled by PipeWire + setSinkId().
      discordWin.webContents.setAudioMuted(false);
      discordWin.webContents.send('discord-stream-config-update', Object.assign({}, config, {
        audioSourceLabel: SOURCE_DESC,
        hwSinkDesc
      }));
    } catch (e) {}
  }

  function configureSession() {
    if (sessionConfigured) return;
    sessionConfigured = true;
    const ses = session.fromPartition(PARTITION);

    const ALLOWED_PERMS = new Set([
      'media',
      'mediaKeySystem',
      'display-capture',
      'audioCapture',
      'videoCapture',
      'speaker-selection',
      'notifications',
      'clipboard-read',
      'clipboard-sanitized-write',
      'fullscreen'
    ]);

    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(ALLOWED_PERMS.has(permission));
    });

    ses.setPermissionCheckHandler((_wc, permission) => {
      return ALLOWED_PERMS.has(permission);
    });

    ses.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 }
        });
        const primary = sources && sources[0];
        if (!primary) {
          callback({});
          return;
        }
        callback({ video: primary });
      } catch (err) {
        console.error('[discord-stream] Display media capture failed:', err);
        callback({});
      }
    });
  }

  function getMainContentBounds() {
    const mainWin = typeof hostApi.getMainWindow === 'function' ? hostApi.getMainWindow() : null;
    if (!mainWin || mainWin.isDestroyed()) return { x: 0, y: 0, width: 1280, height: 720 };
    return mainWin.getContentBounds();
  }

  function computeAbsoluteBounds(rect) {
    if (!rect) return null;
    const cb = getMainContentBounds();
    return {
      x: Math.round(cb.x + Math.max(0, Number(rect.x) || 0)),
      y: Math.round(cb.y + Math.max(0, Number(rect.y) || 0)),
      width: Math.max(320, Math.round(Number(rect.width) || (cb.width - 320))),
      height: Math.max(240, Math.round(Number(rect.height) || cb.height))
    };
  }

  async function runDiscordAction(actionName, arg) {
    if (!discordWin || discordWin.isDestroyed()) {
      return { ok: false, message: 'Open Discord first.' };
    }
    try {
      const argCode = arg === undefined ? '' : JSON.stringify(arg);
      const res = await discordWin.webContents.executeJavaScript(
        `window.__sdDiscordActions && typeof window.__sdDiscordActions[${JSON.stringify(actionName)}] === 'function' ? window.__sdDiscordActions[${JSON.stringify(actionName)}](${argCode}) : { ok: false, message: 'Discord is still loading.' }`,
        true
      );
      return res || { ok: false, message: 'Action unavailable.' };
    } catch (err) {
      return { ok: false, message: err.message || 'Could not trigger Discord action.' };
    }
  }

  function pinAboveKiosk(win, focus = false) {
    if (!win || win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      if (typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      if (focus) win.show();
      else win.showInactive();
      if (typeof win.moveTop === 'function') win.moveTop();
    } catch (e) {}
  }

  function ensureFlyoutWindow() {
    if (flyoutWin && !flyoutWin.isDestroyed()) return flyoutWin;
    const win = new BrowserWindow({
      width: 216,
      height: 44,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      focusable: false,
      hasShadow: false,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
      }
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.loadFile(path.join(__dirname, 'discord-flyout.html')).catch(() => {});
    win.once('ready-to-show', () => {
      if ((state.inVoice || state.streaming) && !docked) {
        syncFlyoutAndPipLayout();
      }
    });
    win.webContents.on('did-finish-load', () => {
      try { win.webContents.send('discord-stream-state', Object.assign({}, state)); } catch (e) {}
      if ((state.inVoice || state.streaming) && !docked) {
        syncFlyoutAndPipLayout();
      }
    });
    win.on('closed', () => {
      flyoutWin = null;
    });
    flyoutWin = win;
    return win;
  }

  function syncFlyoutAndPipLayout() {
    const shouldShowFlyout = Boolean((state.inVoice || state.streaming) && !docked);
    if (!shouldShowFlyout) {
      flyoutExpanded = false;
      if (flyoutWin && !flyoutWin.isDestroyed()) {
        try { flyoutWin.hide(); } catch (e) {}
      }
      if (!docked && discordWin && !discordWin.isDestroyed()) {
        runDiscordAction('setPipMode', false).catch(() => {});
        try {
          discordWin.setAlwaysOnTop(false);
          discordWin.hide();
        } catch (e) {}
      }
      return;
    }

    const cb = getMainContentBounds();
    const fWin = ensureFlyoutWindow();
    const margin = 16;

    if (flyoutExpanded) {
      const panelW = Math.min(400, Math.max(320, Math.round(cb.width * 0.28)));
      const barH = 50;
      const pipH = Math.min(480, Math.max(260, Math.round(cb.height * 0.56)));
      const x = Math.round(cb.x + cb.width - panelW - margin);
      const y = Math.round(cb.y + margin);

      try { fWin.setBounds({ x, y, width: panelW, height: barH }, false); } catch (e) {}
      pinAboveKiosk(fWin, false);

      if (discordWin && !discordWin.isDestroyed()) {
        runDiscordAction('setPipMode', true).catch(() => {});
        try { discordWin.setBounds({ x, y: y + barH + 4, width: panelW, height: pipH }, false); } catch (e) {}
        pinAboveKiosk(discordWin, false);
      }
    } else {
      const pillW = 248;
      const pillH = 44;
      const x = Math.round(cb.x + cb.width - pillW - margin);
      const y = Math.round(cb.y + margin);

      try { fWin.setBounds({ x, y, width: pillW, height: pillH }, false); } catch (e) {}
      pinAboveKiosk(fWin, false);

      if (discordWin && !discordWin.isDestroyed()) {
        runDiscordAction('setPipMode', false).catch(() => {});
        try {
          discordWin.setAlwaysOnTop(false);
          discordWin.hide();
        } catch (e) {}
      }
    }
  }

  function syncDockedBounds() {
    if (docked) {
      if (!discordWin || discordWin.isDestroyed() || !lastDockRect) return;
      const b = computeAbsoluteBounds(lastDockRect);
      if (b) {
        try { discordWin.setBounds(b, false); } catch (e) {}
      }
    } else {
      syncFlyoutAndPipLayout();
    }
  }

  function hideDiscordWindow() {
    docked = false;
    syncFlyoutAndPipLayout();
    broadcastState();
  }

  function ensureDiscordWindow() {
    if (discordWin && !discordWin.isDestroyed()) return discordWin;
    configureSession();

    const win = new BrowserWindow({
      width: 960,
      height: 720,
      show: false,
      frame: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      backgroundColor: '#1e1f22',
      webPreferences: {
        partition: PARTITION,
        preload: path.join(__dirname, 'discord-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });

    win.webContents.setUserAgent(CHROME_LINUX_UA);
    win.webContents.setAudioMuted(false);

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\/(discord\.com|discordapp\.com)/i.test(url)) {
        win.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    });

    win.webContents.on('did-start-loading', () => {
      state.loading = true;
      broadcastState();
    });

    win.webContents.on('did-finish-load', () => {
      state.loading = false;
      pushConfigToDiscord();
      broadcastState();
    });

    win.on('closed', () => {
      discordWin = null;
      docked = false;
      flyoutExpanded = false;
      state.windowCreated = false;
      state.inVoice = false;
      state.streaming = false;
      state.cameraOn = false;
      syncFlyoutAndPipLayout();
      audioBridge.teardown().catch(() => {});
      audioBridgeReady = false;
      broadcastState();
    });

    discordWin = win;
    state.windowCreated = true;
    state.loading = true;
    broadcastState();
    win.loadURL(DISCORD_URL).catch(() => {});
    return win;
  }

  const mainWin = typeof hostApi.getMainWindow === 'function' ? hostApi.getMainWindow() : null;
  const onMainBoundsChange = () => syncDockedBounds();
  const onMainNavigate = (_e, url) => {
    if (docked && !String(url || '').includes('discord-stream.html')) {
      hideDiscordWindow();
    }
  };
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.on('move', onMainBoundsChange);
    mainWin.on('resize', onMainBoundsChange);
    mainWin.webContents.on('did-start-navigation', onMainNavigate);
  }

  // Internal IPC from discord-preload.js
  hostApi.handle('discord-stream-internal-prepare-audio', async () => {
    if (!config.includeAudio) {
      audioBridgeReady = false;
      audioBridgeError = '';
      broadcastState();
      return { ok: false, disabled: true };
    }
    const res = await audioBridge.ensureReady({ echoFree: Boolean(config.echoFree) });
    audioBridgeReady = Boolean(res.ok);
    audioBridgeError = res.ok ? '' : (res.reason || 'Audio bridge unavailable');
    hwSinkDesc = res.hwSinkDesc || '';
    pushConfigToDiscord();
    broadcastState();
    return res;
  });

  hostApi.on('discord-stream-internal-status', (_e, incoming) => {
    if (!incoming || typeof incoming !== 'object') return;
    const wasStreaming = state.streaming;
    const wasInVoice = state.inVoice;
    state.loggedIn = Boolean(incoming.loggedIn);
    state.inVoice = Boolean(incoming.inVoice);
    state.channelName = String(incoming.channelName || '');
    state.guildName = String(incoming.guildName || '');
    state.streaming = Boolean(incoming.streaming);
    state.muted = Boolean(incoming.muted);
    state.deafened = Boolean(incoming.deafened);
    state.cameraOn = Boolean(incoming.cameraOn);
    state.activeCameras = Number(incoming.activeCameras) || 0;
    state.audioAttached = Boolean(incoming.audioAttached);

    if (!wasStreaming && state.streaming) {
      const ch = state.channelName ? `#${state.channelName}` : 'Voice Channel';
      hostApi.showSystemToast({
        eyebrow: 'Discord Stream',
        title: 'Live in Discord VC',
        body: `Streaming entire interface to ${ch} (${config.resolution}p ${config.fps}fps${config.includeAudio ? ' + Audio' : ''})`,
        type: 'success',
        durationMs: 6000
      });
    } else if (wasStreaming && !state.streaming) {
      audioBridge.teardown().catch(() => {});
      audioBridgeReady = false;
      hwSinkDesc = '';
      hostApi.showSystemToast({
        eyebrow: 'Discord Stream',
        title: 'Stream Stopped',
        body: state.inVoice ? 'Still connected to Voice Channel.' : 'Disconnected from Discord stream.',
        type: 'info',
        durationMs: 4500
      });
    }

    if (wasInVoice !== state.inVoice || wasStreaming !== state.streaming) {
      syncFlyoutAndPipLayout();
    }

    broadcastState();
  });

  hostApi.on('discord-stream-internal-stream-ended', () => {
    if (state.streaming) {
      state.streaming = false;
      state.audioAttached = false;
      audioBridge.teardown().catch(() => {});
      audioBridgeReady = false;
      hwSinkDesc = '';
      broadcastState();
    }
  });

  // Public IPC for discord-stream.html, discord-flyout.html, and Home banner
  hostApi.handle('discord-stream-get-state', () => Object.assign({}, state));

  hostApi.handle('discord-stream-ensure-bg', () => {
    ensureDiscordWindow();
    pushConfigToDiscord();
    broadcastState();
    return { ok: true, state: Object.assign({}, state) };
  });

  hostApi.handle('discord-stream-list-guilds', async () => {
    ensureDiscordWindow();
    return await runDiscordAction('listGuilds');
  });

  hostApi.handle('discord-stream-list-channels', async (_e, guildId) => {
    ensureDiscordWindow();
    return await runDiscordAction('listVoiceChannels', guildId);
  });

  hostApi.handle('discord-stream-connect-channel', async (_e, opts = {}) => {
    ensureDiscordWindow();
    const guildId = String(opts.guildId || '');
    const channelId = String(opts.channelId || '');
    const channelName = String(opts.channelName || '');
    const autoStream = Boolean(opts.autoStream);

    if (guildId) config.lastGuildId = guildId;
    if (channelId) config.lastChannelId = channelId;
    if (channelName) config.lastChannelName = channelName;
    saveConfig(config);

    if (autoStream && config.includeAudio) {
      const res = await audioBridge.ensureReady({ echoFree: Boolean(config.echoFree) });
      audioBridgeReady = Boolean(res.ok);
      audioBridgeError = res.ok ? '' : (res.reason || '');
      hwSinkDesc = res.hwSinkDesc || '';
      broadcastState();
    }
    pushConfigToDiscord();
    return await runDiscordAction('connectChannel', { guildId, channelId, autoStream });
  });

  hostApi.handle('discord-stream-show', (_e, rect) => {
    const win = ensureDiscordWindow();
    if (rect) lastDockRect = rect;
    docked = true;
    flyoutExpanded = false;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.hide(); } catch (e) {}
    }
    runDiscordAction('setPipMode', false).catch(() => {});
    const b = computeAbsoluteBounds(lastDockRect);
    if (b) {
      try { win.setBounds(b, false); } catch (e) {}
    }
    pinAboveKiosk(win, true);
    pushConfigToDiscord();
    broadcastState();
    return { ok: true, state: Object.assign({}, state) };
  });

  hostApi.handle('discord-stream-resize', (_e, rect) => {
    if (rect) lastDockRect = rect;
    syncDockedBounds();
    return { ok: true };
  });

  hostApi.handle('discord-stream-hide', () => {
    hideDiscordWindow();
    return { ok: true, state: Object.assign({}, state) };
  });

  hostApi.handle('discord-stream-toggle-flyout', (_e, forceExpanded) => {
    if (!(state.inVoice || state.streaming) || docked) return { ok: false };
    flyoutExpanded = typeof forceExpanded === 'boolean' ? forceExpanded : !flyoutExpanded;
    syncFlyoutAndPipLayout();
    broadcastState();
    return { ok: true, expanded: flyoutExpanded };
  });

  hostApi.handle('discord-stream-open-page', () => {
    if (!mainWin || mainWin.isDestroyed()) return { ok: false };
    const htmlPath = path.join(__dirname, 'discord-stream.html');
    const appDir = encodeURIComponent(process.cwd());
    const home = encodeURIComponent(`file://${encodeURI(path.join(process.cwd(), 'index.html'))}`);
    mainWin.loadURL(`file://${encodeURI(htmlPath)}?appDir=${appDir}&home=${home}`).catch(() => {});
    return { ok: true };
  });

  hostApi.handle('discord-stream-list-devices', async () => {
    return await runDiscordAction('listDevices');
  });

  hostApi.handle('discord-stream-set-options', (_e, opts = {}) => {
    if (opts.resolution === 720 || opts.resolution === 1080) config.resolution = opts.resolution;
    if (opts.fps === 30 || opts.fps === 60) config.fps = opts.fps;
    if (typeof opts.includeAudio === 'boolean') config.includeAudio = opts.includeAudio;
    if (typeof opts.echoFree === 'boolean') config.echoFree = opts.echoFree;
    if (typeof opts.micDeviceId === 'string') config.micDeviceId = opts.micDeviceId;
    if (typeof opts.camDeviceId === 'string') config.camDeviceId = opts.camDeviceId;
    saveConfig(config);
    pushConfigToDiscord();
    broadcastState();
    return { ok: true, config: Object.assign({}, config) };
  });

  hostApi.handle('discord-stream-go-live', async () => {
    ensureDiscordWindow();
    if (config.includeAudio) {
      const res = await audioBridge.ensureReady({ echoFree: Boolean(config.echoFree) });
      audioBridgeReady = Boolean(res.ok);
      audioBridgeError = res.ok ? '' : (res.reason || '');
      hwSinkDesc = res.hwSinkDesc || '';
      broadcastState();
    }
    pushConfigToDiscord();
    return await runDiscordAction('goLive');
  });

  hostApi.handle('discord-stream-stop-stream', async () => {
    const res = await runDiscordAction('stopStream');
    await audioBridge.teardown().catch(() => {});
    audioBridgeReady = false;
    hwSinkDesc = '';
    state.streaming = false;
    state.audioAttached = false;
    broadcastState();
    return res;
  });

  hostApi.handle('discord-stream-toggle-camera', async () => await runDiscordAction('toggleCamera'));
  hostApi.handle('discord-stream-toggle-mute', async () => await runDiscordAction('toggleMute'));
  hostApi.handle('discord-stream-toggle-deafen', async () => await runDiscordAction('toggleDeafen'));

  hostApi.handle('discord-stream-disconnect', async () => {
    const res = await runDiscordAction('disconnect');
    await audioBridge.teardown().catch(() => {});
    audioBridgeReady = false;
    hwSinkDesc = '';
    flyoutExpanded = false;
    state.streaming = false;
    state.inVoice = false;
    state.cameraOn = false;
    state.channelName = '';
    state.guildName = '';
    state.audioAttached = false;
    syncFlyoutAndPipLayout();
    broadcastState();
    return res;
  });

  hostApi.handle('discord-stream-reload', () => {
    if (discordWin && !discordWin.isDestroyed()) {
      discordWin.loadURL(DISCORD_URL).catch(() => {});
    }
    return { ok: true };
  });

  hostApi.handle('discord-stream-logout', async () => {
    await runDiscordAction('disconnect').catch(() => {});
    await audioBridge.teardown().catch(() => {});
    audioBridgeReady = false;
    hwSinkDesc = '';
    flyoutExpanded = false;
    try {
      const ses = session.fromPartition(PARTITION);
      await ses.clearStorageData();
    } catch (e) {}
    if (discordWin && !discordWin.isDestroyed()) {
      discordWin.loadURL(DISCORD_URL).catch(() => {});
    }
    state.loggedIn = false;
    state.inVoice = false;
    state.streaming = false;
    state.cameraOn = false;
    state.channelName = '';
    state.guildName = '';
    syncFlyoutAndPipLayout();
    broadcastState();
    return { ok: true };
  });

  return () => {
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.removeListener('move', onMainBoundsChange);
        mainWin.removeListener('resize', onMainBoundsChange);
        mainWin.webContents.removeListener('did-start-navigation', onMainNavigate);
      } catch (e) {}
    }
    audioBridge.teardown().catch(() => {});
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.destroy(); } catch (e) {}
    }
    flyoutWin = null;
    if (discordWin && !discordWin.isDestroyed()) {
      try { discordWin.destroy(); } catch (e) {}
    }
    discordWin = null;
  };
}

module.exports = { init };

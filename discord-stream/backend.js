/**
 * discord-stream/backend.js (v2.0.0)
 * Clean, gesture-safe main-process backend for Discord Stream.
 *
 * Flow:
 * 1. Runs https://discord.com/app quietly in a persistent background window
 *    (partition: persist:discord-stream, backgroundThrottling: false).
 * 2. connectChannel({ guildId, channelId, autoStream }):
 *    - Prepares PipeWire echo-free audio bridge BEFORE starting Go Live.
 *    - Joins the Voice Channel via joinChannel().
 *    - If autoStream is true, invokes clickShareScreenNow() in a fresh
 *      executeJavaScript(..., true) user-gesture call so Chromium's
 *      getDisplayMedia() succeeds immediately with Electron's desktopCapturer.
 * 3. Manages the floating Call & Cameras Flyout whenever inVoice && !docked.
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
      return Object.assign({}, DEFAULT_CONFIG, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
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
  let popoutWin = null;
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
    lastError: '',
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
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMS.has(permission));

    ses.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 }
        });
        const primary = sources && sources[0];
        if (!primary) {
          state.lastError = 'No X11 screen source available for capture.';
          broadcastState();
          callback({});
          return;
        }
        callback({ video: primary });
      } catch (err) {
        state.lastError = err.message || 'Display capture failed';
        broadcastState();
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
      width: Math.max(320, Math.round(Number(rect.width) || cb.width)),
      height: Math.max(240, Math.round(Number(rect.height) || cb.height))
    };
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

  async function runDiscordAction(actionName, arg) {
    if (!discordWin || discordWin.isDestroyed()) {
      return { ok: false, message: 'Discord is still starting up.' };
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

  function ensureFlyoutWindow() {
    if (flyoutWin && !flyoutWin.isDestroyed()) return flyoutWin;
    const win = new BrowserWindow({
      width: 248,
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
      if ((state.inVoice || state.streaming) && !docked) syncFlyoutAndPipLayout();
    });
    win.webContents.on('did-finish-load', () => {
      try { win.webContents.send('discord-stream-state', Object.assign({}, state)); } catch (e) {}
      if ((state.inVoice || state.streaming) && !docked) syncFlyoutAndPipLayout();
    });
    win.on('closed', () => { flyoutWin = null; });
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
      if (popoutWin && !popoutWin.isDestroyed()) {
        try {
          popoutWin.setAlwaysOnTop(false);
          popoutWin.hide();
        } catch (e) {}
      }
      if (!docked && discordWin && !discordWin.isDestroyed()) {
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
      const panelW = Math.min(420, Math.max(340, Math.round(cb.width * 0.3)));
      const barH = 50;
      const popH = Math.min(500, Math.max(280, Math.round(cb.height * 0.56)));
      const x = Math.round(cb.x + cb.width - panelW - margin);
      const y = Math.round(cb.y + margin);

      try { fWin.setBounds({ x, y, width: panelW, height: barH }, false); } catch (e) {}
      pinAboveKiosk(fWin, false);

      if (popoutWin && !popoutWin.isDestroyed()) {
        try { popoutWin.setBounds({ x, y: y + barH + 4, width: panelW, height: popH }, false); } catch (e) {}
        pinAboveKiosk(popoutWin, false);
      } else {
        // Trigger Discord's own native Pop Out cameras window
        runDiscordAction('openNativePopout').catch(() => {});
      }
    } else {
      const pillW = 248;
      const pillH = 44;
      const x = Math.round(cb.x + cb.width - pillW - margin);
      const y = Math.round(cb.y + margin);

      try { fWin.setBounds({ x, y, width: pillW, height: pillH }, false); } catch (e) {}
      pinAboveKiosk(fWin, false);

      if (popoutWin && !popoutWin.isDestroyed()) {
        try {
          popoutWin.setAlwaysOnTop(false);
          popoutWin.hide();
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
      width: 1120,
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

    win.webContents.setWindowOpenHandler(({ url, frameName }) => {
      const u = String(url || '');
      const fn = String(frameName || '');
      // Allow Discord's native Call / Cameras Popout window!
      if (!u || u === 'about:blank' || /discord\.com\/popout/i.test(u) || /popout/i.test(fn)) {
        const cb = getMainContentBounds();
        const panelW = Math.min(420, Math.max(340, Math.round(cb.width * 0.3)));
        const popH = Math.min(500, Math.max(280, Math.round(cb.height * 0.56)));
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: panelW,
            height: popH,
            x: Math.round(cb.x + cb.width - panelW - 16),
            y: Math.round(cb.y + 70),
            frame: false,
            alwaysOnTop: true,
            skipTaskbar: true,
            resizable: true,
            movable: true,
            backgroundColor: '#1e1f22',
            webPreferences: {
              partition: PARTITION,
              backgroundThrottling: false
            }
          }
        };
      }
      if (/^https:\/\/(discord\.com|discordapp\.com)/i.test(u)) {
        win.loadURL(u).catch(() => {});
      }
      return { action: 'deny' };
    });

    win.webContents.on('did-create-window', (childWin) => {
      if (popoutWin && !popoutWin.isDestroyed() && popoutWin !== childWin) {
        try { popoutWin.destroy(); } catch (e) {}
      }
      popoutWin = childWin;
      flyoutExpanded = true;
      pinAboveKiosk(childWin, false);
      childWin.once('ready-to-show', () => {
        if (!docked && (state.inVoice || state.streaming)) {
          syncFlyoutAndPipLayout();
        }
      });
      childWin.on('closed', () => {
        if (popoutWin === childWin) popoutWin = null;
        flyoutExpanded = false;
        syncFlyoutAndPipLayout();
        broadcastState();
      });
      syncFlyoutAndPipLayout();
      broadcastState();
    });

    win.webContents.on('did-start-loading', () => {
      state.loading = true;
      broadcastState();
    });

    const checkUrlLoggedIn = () => {
      if (!win || win.isDestroyed()) return;
      const url = win.webContents.getURL() || '';
      const isChannels = /discord\.com\/channels\//i.test(url);
      if (isChannels && !state.loggedIn) {
        state.loggedIn = true;
        broadcastState();
      } else if (/discord\.com\/(login|register)/i.test(url) && state.loggedIn) {
        state.loggedIn = false;
        broadcastState();
      }
    };

    win.webContents.on('did-finish-load', () => {
      state.loading = false;
      pushConfigToDiscord();
      checkUrlLoggedIn();
      broadcastState();
    });

    win.webContents.on('did-navigate', () => {
      checkUrlLoggedIn();
    });

    win.webContents.on('did-navigate-in-page', () => {
      checkUrlLoggedIn();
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

  async function prepareAudioIfEnabled() {
    if (!config.includeAudio) {
      audioBridgeReady = false;
      audioBridgeError = '';
      hwSinkDesc = '';
      pushConfigToDiscord();
      return;
    }
    const res = await audioBridge.ensureReady({ echoFree: Boolean(config.echoFree) });
    audioBridgeReady = Boolean(res.ok);
    audioBridgeError = res.ok ? '' : (res.reason || 'Audio bridge unavailable');
    hwSinkDesc = res.hwSinkDesc || '';
    pushConfigToDiscord();
    // Brief settle so Chromium's PipeWire device list sees the new remap-source
    if (res.ok) await new Promise(r => setTimeout(r, 260));
  }

  const mainWin = typeof hostApi.getMainWindow === 'function' ? hostApi.getMainWindow() : null;
  const onMainBoundsChange = () => syncDockedBounds();
  const onMainFocus = () => {
    if (!docked && (state.inVoice || state.streaming)) {
      if (flyoutWin && !flyoutWin.isDestroyed()) pinAboveKiosk(flyoutWin, false);
      if (flyoutExpanded && popoutWin && !popoutWin.isDestroyed()) pinAboveKiosk(popoutWin, false);
    }
  };
  const onMainNavigate = (_e, url) => {
    if (docked && !String(url || '').includes('discord-stream.html')) {
      hideDiscordWindow();
    } else if (!docked && (state.inVoice || state.streaming)) {
      setTimeout(onMainFocus, 450);
    }
  };
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.on('move', onMainBoundsChange);
    mainWin.on('resize', onMainBoundsChange);
    mainWin.on('focus', onMainFocus);
    mainWin.webContents.on('did-start-navigation', onMainNavigate);
    mainWin.webContents.on('did-finish-load', onMainFocus);
  }

  // Internal IPC from discord-preload.js
  hostApi.on('discord-stream-internal-error', (_e, msg) => {
    if (!msg) return;
    state.lastError = String(msg);
    hostApi.showSystemToast({
      eyebrow: 'Discord Stream',
      title: 'Stream Notice',
      body: state.lastError,
      type: 'error',
      durationMs: 6000
    });
    broadcastState();
  });

  hostApi.on('discord-stream-internal-status', (_e, incoming) => {
    if (!incoming || typeof incoming !== 'object') return;
    const wasStreaming = state.streaming;
    const wasInVoice = state.inVoice;
    const urlNow = (discordWin && !discordWin.isDestroyed()) ? (discordWin.webContents.getURL() || '') : '';
    state.loggedIn = Boolean(incoming.loggedIn || /discord\.com\/channels\//i.test(urlNow));
    state.inVoice = Boolean(incoming.inVoice);
    state.channelName = String(incoming.channelName || '');
    state.guildName = String(incoming.guildName || '');
    state.streaming = Boolean(incoming.streaming);
    state.muted = Boolean(incoming.muted);
    state.deafened = Boolean(incoming.deafened);
    state.cameraOn = Boolean(incoming.cameraOn);
    state.activeCameras = Number(incoming.activeCameras) || 0;
    state.audioAttached = Boolean(incoming.audioAttached);
    if (state.streaming) state.lastError = '';

    if (!wasStreaming && state.streaming) {
      const ch = state.channelName ? `#${state.channelName}` : 'Voice Channel';
      hostApi.showSystemToast({
        eyebrow: 'Discord Stream',
        title: 'Live in Discord VC',
        body: `Streaming to ${ch} (${config.resolution}p ${config.fps}fps${config.includeAudio ? ' + Audio' : ''})`,
        type: 'success',
        durationMs: 5500
      });
    } else if (wasStreaming && !state.streaming) {
      audioBridge.teardown().catch(() => {});
      audioBridgeReady = false;
      hwSinkDesc = '';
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
      syncFlyoutAndPipLayout();
      broadcastState();
    }
  });

  // Public IPC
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
    state.lastError = '';
    const guildId = String(opts.guildId || '');
    const channelId = String(opts.channelId || '');
    const channelName = String(opts.channelName || '');
    const autoStream = Boolean(opts.autoStream);

    if (guildId) config.lastGuildId = guildId;
    if (channelId) config.lastChannelId = channelId;
    if (channelName) config.lastChannelName = channelName;
    saveConfig(config);

    if (autoStream) {
      await prepareAudioIfEnabled();
    }
    const joinRes = await runDiscordAction('joinChannel', { guildId, channelId });
    if (!joinRes || !joinRes.ok) {
      return joinRes || { ok: false, message: 'Could not join voice channel.' };
    }
    if (autoStream) {
      // Fresh executeJavaScript(..., true) user gesture right after voice connects!
      await new Promise(r => setTimeout(r, 400));
      return await runDiscordAction('clickShareScreenNow');
    }
    return { ok: true };
  });

  hostApi.handle('discord-stream-show', (_e, rect) => {
    const win = ensureDiscordWindow();
    if (rect) lastDockRect = rect;
    docked = true;
    flyoutExpanded = false;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.hide(); } catch (e) {}
    }
    if (popoutWin && !popoutWin.isDestroyed()) {
      try {
        popoutWin.setAlwaysOnTop(false);
        popoutWin.hide();
      } catch (e) {}
    }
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

  hostApi.handle('discord-stream-list-devices', async () => await runDiscordAction('listDevices'));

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
    state.lastError = '';
    await prepareAudioIfEnabled();
    return await runDiscordAction('clickShareScreenNow');
  });

  hostApi.handle('discord-stream-stop-stream', async () => {
    const res = await runDiscordAction('stopStream');
    await audioBridge.teardown().catch(() => {});
    audioBridgeReady = false;
    hwSinkDesc = '';
    state.streaming = false;
    state.audioAttached = false;
    syncFlyoutAndPipLayout();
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
        mainWin.removeListener('focus', onMainFocus);
        mainWin.webContents.removeListener('did-start-navigation', onMainNavigate);
        mainWin.webContents.removeListener('did-finish-load', onMainFocus);
      } catch (e) {}
    }
    audioBridge.teardown().catch(() => {});
    if (popoutWin && !popoutWin.isDestroyed()) {
      try { popoutWin.destroy(); } catch (e) {}
    }
    popoutWin = null;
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

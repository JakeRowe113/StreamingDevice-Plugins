/**
 * discord-stream/backend.js (v3.2.0)
 * Resilient main-process backend for Discord Stream.
 *
 * Key architecture:
 * 1. Persistent hidden Discord Web window (partition: persist:discord-stream,
 *    backgroundThrottling: false) with W3C-standard WebRTC track interception.
 * 2. Opaque, Openbox-safe floating Camera Popup window (`flyoutWin`):
 *    - Uses `parent: mainWindow` (WM_TRANSIENT_FOR) while mainWindow is visible
 *      so Openbox keeps it strictly ABOVE fullscreen kiosk `mainWindow` at all times.
 *    - Detaches cleanly when mainWindow hides (Chrome Mode / Steam Link / Disc Player)
 *      and re-attaches when mainWindow returns.
 *    - Locks min/max size around every resize so Openbox `<maximized>yes</maximized>`
 *      can NEVER hijack or maximize it.
 *    - Smooth 60fps cursor-tracked dragging via `screen.getCursorScreenPoint()`.
 * 3. Relays WebRTC SDP/ICE signaling between `discordWin` and `flyoutWin` so
 *    remote participants' live cameras render directly inside our custom popup UI
 *    with zero reliance on fragile Discord Popout windows or CSS scraping.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserWindow, session, desktopCapturer, screen } = require('electron');
const { SystemAudioBridge, SOURCE_DESC } = require('./audio-bridge');

const PARTITION = 'persist:discord-stream';
const DISCORD_URL = 'https://discord.com/app';
const CONFIG_PATH = path.join(os.homedir(), '.config', 'streaming-device', 'discord-stream.json');
const CHROME_LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const POPUP_SIZES = {
  sm: { width: 340, height: 226 },
  md: { width: 480, height: 304 },
  lg: { width: 660, height: 406 }
};
const PILL_SIZE = { width: 276, height: 46 };
const SCREEN_MARGIN = 12;

const DEFAULT_CONFIG = {
  resolution: 1080,
  fps: 30,
  includeAudio: true,
  echoFree: true,
  micDeviceId: '',
  camDeviceId: '',
  lastGuildId: '',
  lastChannelId: '',
  lastChannelName: '',
  popupSize: 'md',
  popupX: null,
  popupY: null
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const loaded = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const cfg = Object.assign({}, DEFAULT_CONFIG, loaded);
      if (!POPUP_SIZES[cfg.popupSize]) cfg.popupSize = 'md';
      return cfg;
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
  let userMinimized = false;
  let userPinnedExpanded = false;
  let autoCollapseTimer = null;
  let stackingGuardTimer = null;
  let dragState = null;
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
    popupSize: config.popupSize || 'md',
    loggedIn: false,
    inVoice: false,
    channelName: '',
    guildName: '',
    streaming: false,
    muted: false,
    deafened: false,
    cameraOn: false,
    activeCameras: 0,
    cameraNames: [],
    participants: [],
    audioAttached: false,
    audioBridgeReady: false,
    audioBridgeError: '',
    lastError: '',
    config: Object.assign({}, config)
  };

  function getMainWindow() {
    const w = typeof hostApi.getMainWindow === 'function' ? hostApi.getMainWindow() : null;
    return (w && !w.isDestroyed()) ? w : null;
  }

  function getDisplayBounds() {
    try {
      const mw = getMainWindow();
      if (mw && mw.isVisible()) {
        const mb = mw.getBounds();
        const disp = screen.getDisplayMatching(mb);
        if (disp && disp.bounds) return disp.bounds;
      }
      const primary = screen.getPrimaryDisplay();
      if (primary && primary.bounds) return primary.bounds;
    } catch (e) {}
    return { x: 0, y: 0, width: 1920, height: 1080 };
  }

  function getMainContentBounds() {
    const mw = getMainWindow();
    if (!mw) return getDisplayBounds();
    try { return mw.getContentBounds(); } catch (e) { return getDisplayBounds(); }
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

  function getDesiredFlyoutSize() {
    if (!flyoutExpanded) return PILL_SIZE;
    return POPUP_SIZES[config.popupSize] || POPUP_SIZES.md;
  }

  function clampPosition(x, y, width, height) {
    const disp = getDisplayBounds();
    const minX = disp.x + 6;
    const minY = disp.y + 6;
    const maxX = Math.max(minX, disp.x + disp.width - width - 6);
    const maxY = Math.max(minY, disp.y + disp.height - height - 6);
    return {
      x: Math.round(Math.max(minX, Math.min(maxX, x))),
      y: Math.round(Math.max(minY, Math.min(maxY, y)))
    };
  }

  function computeFlyoutBounds(prevBounds) {
    const disp = getDisplayBounds();
    const target = getDesiredFlyoutSize();
    const w = Math.min(target.width, disp.width - 24);
    const h = Math.min(target.height, disp.height - 24);

    let x;
    let y;
    if (prevBounds && Number.isFinite(prevBounds.x) && Number.isFinite(prevBounds.y)) {
      // Anchor to nearest edge so expanding/collapsing grows inward smoothly instead of clipping off-screen
      const prevCenterX = prevBounds.x + (prevBounds.width / 2);
      const prevCenterY = prevBounds.y + (prevBounds.height / 2);
      const dispCenterX = disp.x + (disp.width / 2);
      const dispCenterY = disp.y + (disp.height / 2);
      x = prevCenterX > dispCenterX ? (prevBounds.x + prevBounds.width - w) : prevBounds.x;
      y = prevCenterY > dispCenterY ? (prevBounds.y + prevBounds.height - h) : prevBounds.y;
    } else if (Number.isFinite(config.popupX) && Number.isFinite(config.popupY)) {
      x = config.popupX;
      y = config.popupY;
    } else {
      x = disp.x + disp.width - w - SCREEN_MARGIN;
      y = disp.y + SCREEN_MARGIN;
    }

    const clamped = clampPosition(x, y, w, h);
    return { x: clamped.x, y: clamped.y, width: w, height: h };
  }

  function applyFlyoutBounds(win, rect) {
    if (!win || win.isDestroyed() || !rect) return null;
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    const clamped = clampPosition(rect.x, rect.y, w, h);
    try {
      const cur = win.getBounds();
      if (cur.width !== w || cur.height !== h) {
        // Widen min/max to cover old+new, resize atomically, then immediately lock min==max
        // so Openbox's <maximized>yes</maximized> rule can NEVER maximize the popup.
        win.setMaximumSize(Math.max(cur.width, w), Math.max(cur.height, h));
        win.setMinimumSize(Math.min(cur.width, w), Math.min(cur.height, h));
        win.setBounds({ x: clamped.x, y: clamped.y, width: w, height: h }, false);
        win.setMinimumSize(w, h);
        win.setMaximumSize(w, h);
      } else if (cur.x !== clamped.x || cur.y !== clamped.y) {
        win.setPosition(clamped.x, clamped.y, false);
      }
    } catch (e) {
      try { win.setBounds({ x: clamped.x, y: clamped.y, width: w, height: h }, false); } catch (e2) {}
    }
    return { x: clamped.x, y: clamped.y, width: w, height: h };
  }

  function syncFlyoutParent(win) {
    if (!win || win.isDestroyed() || typeof win.setParentWindow !== 'function') return;
    const mw = getMainWindow();
    const shouldAttach = Boolean(mw && mw.isVisible());
    try {
      const currentParent = typeof win.getParentWindow === 'function' ? win.getParentWindow() : null;
      if (shouldAttach && currentParent !== mw) {
        win.setParentWindow(mw);
      } else if (!shouldAttach && currentParent) {
        win.setParentWindow(null);
      }
    } catch (e) {}
  }

  function pinOverlayAboveAll(win, focus = false) {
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

  function broadcastState() {
    state.docked = docked;
    state.flyoutExpanded = flyoutExpanded;
    state.popupSize = config.popupSize || 'md';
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
        docked,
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

  async function startScreenShareWithRetry() {
    let lastRes = { ok: false, message: 'Could not start screen share.' };
    for (let attempt = 0; attempt < 4; attempt++) {
      lastRes = await runDiscordAction('clickShareScreenNow');
      if (lastRes && lastRes.ok) break;
      if (lastRes && lastRes.notFound) {
        await new Promise(r => setTimeout(r, 450));
      } else {
        break;
      }
    }
    if (!lastRes || !lastRes.ok) return lastRes;

    // If Discord opens a Go Live confirmation dialog first, confirm it inside a FRESH user gesture!
    await new Promise(r => setTimeout(r, 650));
    if (!state.streaming) {
      await runDiscordAction('confirmGoLiveModal').catch(() => {});
    }
    return lastRes;
  }

  function ensureFlyoutWindow() {
    if (flyoutWin && !flyoutWin.isDestroyed()) return flyoutWin;
    const initBounds = computeFlyoutBounds(null);
    const mw = getMainWindow();
    const attachParent = Boolean(mw && mw.isVisible());

    const win = new BrowserWindow({
      x: initBounds.x,
      y: initBounds.y,
      width: initBounds.width,
      height: initBounds.height,
      parent: attachParent ? mw : undefined,
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: '#0c0d14',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      movable: true,
      focusable: false,
      hasShadow: false,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        backgroundThrottling: false
      }
    });

    try {
      win.setMinimumSize(initBounds.width, initBounds.height);
      win.setMaximumSize(initBounds.width, initBounds.height);
    } catch (e) {}

    win.setAlwaysOnTop(true, 'screen-saver');
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.loadFile(path.join(__dirname, 'discord-flyout.html')).catch(() => {});

    win.once('ready-to-show', () => {
      if ((state.inVoice || state.streaming) && !docked) {
        syncFlyoutLayout();
      }
    });
    win.webContents.on('did-finish-load', () => {
      try { win.webContents.send('discord-stream-state', Object.assign({}, state)); } catch (e) {}
      if ((state.inVoice || state.streaming) && !docked) {
        syncFlyoutLayout();
      }
    });
    win.on('closed', () => {
      flyoutWin = null;
      dragState = null;
      stopStackingGuard();
    });

    flyoutWin = win;
    return win;
  }

  function startStackingGuard() {
    if (stackingGuardTimer) return;
    stackingGuardTimer = setInterval(() => {
      if (dragState) return;
      if (!flyoutWin || flyoutWin.isDestroyed()) {
        stopStackingGuard();
        return;
      }
      if ((state.inVoice || state.streaming) && !docked) {
        syncFlyoutParent(flyoutWin);
        if (flyoutWin.isVisible()) {
          try {
            flyoutWin.setAlwaysOnTop(true, 'screen-saver');
            if (typeof flyoutWin.moveTop === 'function') flyoutWin.moveTop();
          } catch (e) {}
        }
      } else {
        stopStackingGuard();
      }
    }, 2500);
  }

  function stopStackingGuard() {
    if (stackingGuardTimer) {
      clearInterval(stackingGuardTimer);
      stackingGuardTimer = null;
    }
  }

  function clearAutoCollapseTimer() {
    if (autoCollapseTimer) {
      clearTimeout(autoCollapseTimer);
      autoCollapseTimer = null;
    }
  }

  function syncFlyoutLayout(forceReposition = false) {
    const shouldShow = Boolean((state.inVoice || state.streaming) && !docked);
    if (!shouldShow) {
      clearAutoCollapseTimer();
      stopStackingGuard();
      dragState = null;
      if (flyoutWin && !flyoutWin.isDestroyed()) {
        try { flyoutWin.hide(); } catch (e) {}
      }
      if (discordWin && !discordWin.isDestroyed() && !state.inVoice && !state.streaming) {
        try { discordWin.webContents.send('discord-cam-relay-to-discord', { type: 'stop' }); } catch (e) {}
      }
      return;
    }

    const fWin = ensureFlyoutWindow();
    const wasVisible = fWin.isVisible();
    const prevBounds = (!forceReposition && wasVisible) ? fWin.getBounds() : null;
    const targetBounds = computeFlyoutBounds(prevBounds);

    syncFlyoutParent(fWin);
    applyFlyoutBounds(fWin, targetBounds);
    pinOverlayAboveAll(fWin, false);

    // On initial map, Openbox can nudge transient windows; re-assert target position cleanly
    if (!wasVisible) {
      setTimeout(() => {
        if (flyoutWin === fWin && !fWin.isDestroyed() && !dragState && fWin.isVisible()) {
          applyFlyoutBounds(fWin, targetBounds);
        }
      }, 120);
    }

    startStackingGuard();
  }

  function syncDockedBounds() {
    if (docked) {
      if (!discordWin || discordWin.isDestroyed() || !lastDockRect) return;
      const b = computeAbsoluteBounds(lastDockRect);
      if (b) {
        try { discordWin.setBounds(b, false); } catch (e) {}
      }
    } else if (state.inVoice || state.streaming) {
      syncFlyoutLayout();
    }
  }

  function hideDiscordWindow() {
    docked = false;
    if (discordWin && !discordWin.isDestroyed()) {
      try {
        if (typeof discordWin.setParentWindow === 'function') discordWin.setParentWindow(null);
        discordWin.setAlwaysOnTop(false);
        discordWin.hide();
      } catch (e) {}
    }
    pushConfigToDiscord();
    syncFlyoutLayout();
    broadcastState();
  }

  function ensureDiscordWindow() {
    if (discordWin && !discordWin.isDestroyed()) return discordWin;
    configureSession();

    const win = new BrowserWindow({
      width: 1280,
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
      const u = String(url || '');
      if (/^https:\/\/(discord\.com|discordapp\.com)/i.test(u) && !/\/popout/i.test(u)) {
        win.loadURL(u).catch(() => {});
      }
      return { action: 'deny' };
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
      ensureHardwareSinkKnown().catch(() => {});
      pushConfigToDiscord();
      checkUrlLoggedIn();
      broadcastState();
    });

    win.webContents.on('did-navigate', () => checkUrlLoggedIn());
    win.webContents.on('did-navigate-in-page', () => checkUrlLoggedIn());

    win.on('closed', () => {
      discordWin = null;
      docked = false;
      flyoutExpanded = false;
      userMinimized = false;
      userPinnedExpanded = false;
      state.windowCreated = false;
      state.inVoice = false;
      state.streaming = false;
      state.cameraOn = false;
      state.activeCameras = 0;
      state.cameraNames = [];
      state.participants = [];
      syncFlyoutLayout();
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

  async function ensureHardwareSinkKnown() {
    if (!hwSinkDesc) {
      const hw = await audioBridge.getHardwareSinkInfo().catch(() => null);
      if (hw && hw.desc) {
        hwSinkDesc = hw.desc;
        pushConfigToDiscord();
      }
    }
    return hwSinkDesc;
  }

  async function prepareAudioIfEnabled() {
    // Always identify and push real hardware TV output sink FIRST so Discord voice playback
    // is pinned directly to hardware speakers BEFORE PipeWire switches default sink!
    await ensureHardwareSinkKnown();
    if (!config.includeAudio) {
      audioBridgeReady = false;
      audioBridgeError = '';
      pushConfigToDiscord();
      return;
    }
    if (config.echoFree) {
      // Give discordWin a brief moment to lock setSinkId onto hardware speakers before virtual sink activates
      await new Promise(r => setTimeout(r, 180));
    }
    const res = await audioBridge.ensureReady({ echoFree: Boolean(config.echoFree) });
    audioBridgeReady = Boolean(res.ok);
    audioBridgeError = res.ok ? '' : (res.reason || 'Audio bridge unavailable');
    if (res.hwSinkDesc) hwSinkDesc = res.hwSinkDesc;
    pushConfigToDiscord();
    if (res.ok) await new Promise(r => setTimeout(r, 260));
  }

  // Track mainWindow lifecycle so the floating popup stays visible EVERYWHERE
  const mainWin = getMainWindow();
  const onMainBoundsChange = () => syncDockedBounds();
  const onMainFocus = () => {
    if (!docked && (state.inVoice || state.streaming) && flyoutWin && !flyoutWin.isDestroyed()) {
      syncFlyoutParent(flyoutWin);
      pinOverlayAboveAll(flyoutWin, false);
    }
  };
  const onMainHide = () => {
    if (!docked && (state.inVoice || state.streaming) && flyoutWin && !flyoutWin.isDestroyed()) {
      try {
        if (typeof flyoutWin.setParentWindow === 'function') flyoutWin.setParentWindow(null);
      } catch (e) {}
      pinOverlayAboveAll(flyoutWin, false);
    }
  };
  const onMainShow = () => {
    if (!docked && (state.inVoice || state.streaming) && flyoutWin && !flyoutWin.isDestroyed()) {
      syncFlyoutParent(flyoutWin);
      pinOverlayAboveAll(flyoutWin, false);
    }
  };
  const onMainNavigate = (_e, url) => {
    if (docked && !String(url || '').includes('discord-stream.html')) {
      hideDiscordWindow();
    } else if (!docked && (state.inVoice || state.streaming)) {
      setTimeout(onMainFocus, 350);
    }
  };

  if (mainWin) {
    mainWin.on('move', onMainBoundsChange);
    mainWin.on('resize', onMainBoundsChange);
    mainWin.on('focus', onMainFocus);
    mainWin.on('hide', onMainHide);
    mainWin.on('show', onMainShow);
    mainWin.webContents.on('did-start-navigation', onMainNavigate);
    mainWin.webContents.on('did-finish-load', onMainFocus);
  }

  // =========================================================================
  // WEBRTC CAMERA RELAY SIGNALING BRIDGE (discordWin <-> flyoutWin)
  // =========================================================================
  hostApi.on('discord-cam-relay-to-flyout', (_e, msg) => {
    if (!msg || !flyoutWin || flyoutWin.isDestroyed()) return;
    try { flyoutWin.webContents.send('discord-cam-relay-to-flyout', msg); } catch (e) {}
  });

  hostApi.on('discord-cam-relay-to-discord', (_e, msg) => {
    if (!msg || !discordWin || discordWin.isDestroyed()) return;
    try { discordWin.webContents.send('discord-cam-relay-to-discord', msg); } catch (e) {}
  });

  // =========================================================================
  // SMOOTH CURSOR-TRACKED POPUP DRAGGING (WORKS ON OPENBOX X11!)
  // =========================================================================
  hostApi.on('discord-flyout-drag-start', () => {
    if (!flyoutWin || flyoutWin.isDestroyed()) return;
    try {
      const cursor = screen.getCursorScreenPoint();
      const bounds = flyoutWin.getBounds();
      dragState = {
        offsetX: cursor.x - bounds.x,
        offsetY: cursor.y - bounds.y,
        width: bounds.width,
        height: bounds.height,
        lastTs: Date.now()
      };
    } catch (e) {
      dragState = null;
    }
  });

  hostApi.on('discord-flyout-drag-move', () => {
    if (!dragState || !flyoutWin || flyoutWin.isDestroyed()) return;
    try {
      const cursor = screen.getCursorScreenPoint();
      const clamped = clampPosition(
        cursor.x - dragState.offsetX,
        cursor.y - dragState.offsetY,
        dragState.width,
        dragState.height
      );
      dragState.lastTs = Date.now();
      flyoutWin.setPosition(clamped.x, clamped.y, false);
    } catch (e) {}
  });

  hostApi.on('discord-flyout-drag-end', () => {
    if (!dragState) return;
    dragState = null;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try {
        const b = flyoutWin.getBounds();
        config.popupX = b.x;
        config.popupY = b.y;
        saveConfig(config);
      } catch (e) {}
    }
  });

  // =========================================================================
  // INTERNAL STATUS IPC FROM discord-preload.js
  // =========================================================================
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
    const prevCameras = state.activeCameras;
    const urlNow = (discordWin && !discordWin.isDestroyed()) ? (discordWin.webContents.getURL() || '') : '';

    state.loggedIn = Boolean(incoming.loggedIn || /discord\.com\/channels\//i.test(urlNow));
    state.inVoice = Boolean(incoming.inVoice);
    state.channelName = String(incoming.channelName || '');
    state.guildName = String(incoming.guildName || '');
    state.streaming = Boolean(incoming.streaming);
    state.muted = Boolean(incoming.muted);
    state.deafened = Boolean(incoming.deafened);
    state.cameraOn = Boolean(incoming.cameraOn);
    state.activeCameras = Math.max(0, Number(incoming.activeCameras) || 0);
    state.cameraNames = Array.isArray(incoming.cameraNames) ? incoming.cameraNames.slice(0, 12) : [];
    state.participants = Array.isArray(incoming.participants)
      ? incoming.participants.slice(0, 20).map(p => ({
        id: String((p && p.id) || ''),
        name: String((p && p.name) || 'Participant'),
        avatar: String((p && p.avatar) || ''),
        hasCamera: Boolean(p && p.hasCamera),
        speaking: Boolean(p && p.speaking),
        muted: Boolean(p && p.muted)
      }))
      : [];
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
    }

    let layoutChanged = false;

    // Reset manual popup toggles when entering or leaving a call
    if (!wasInVoice && state.inVoice) {
      userMinimized = false;
      userPinnedExpanded = false;
      flyoutExpanded = state.activeCameras > 0;
      layoutChanged = true;
    } else if (wasInVoice && !state.inVoice && !state.streaming) {
      clearAutoCollapseTimer();
      userMinimized = false;
      userPinnedExpanded = false;
      flyoutExpanded = false;
      layoutChanged = true;
    } else if (wasStreaming !== state.streaming) {
      layoutChanged = true;
    }

    // Smart auto-expand when a remote camera turns on (unless user explicitly minimized)
    if (state.inVoice && prevCameras === 0 && state.activeCameras > 0) {
      clearAutoCollapseTimer();
      if (!userMinimized && !flyoutExpanded) {
        flyoutExpanded = true;
        layoutChanged = true;
      }
    } else if (state.inVoice && prevCameras > 0 && state.activeCameras === 0) {
      // If auto-expanded (not manually pinned), fold back to clean compact pill after 3s grace
      if (flyoutExpanded && !userPinnedExpanded) {
        clearAutoCollapseTimer();
        autoCollapseTimer = setTimeout(() => {
          autoCollapseTimer = null;
          if (state.inVoice && state.activeCameras === 0 && flyoutExpanded && !userPinnedExpanded) {
            flyoutExpanded = false;
            syncFlyoutLayout();
            broadcastState();
          }
        }, 3000);
      }
    }

    if (layoutChanged) {
      syncFlyoutLayout();
    }
    broadcastState();
  });

  hostApi.on('discord-stream-internal-stream-ended', () => {
    if (state.streaming) {
      state.streaming = false;
      state.audioAttached = false;
      audioBridge.teardown().catch(() => {});
      audioBridgeReady = false;
      syncFlyoutLayout();
      broadcastState();
    }
  });

  // =========================================================================
  // PUBLIC IPC HANDLERS
  // =========================================================================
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

    await ensureHardwareSinkKnown();
    if (autoStream) {
      await prepareAudioIfEnabled();
    }
    const joinRes = await runDiscordAction('joinChannel', { guildId, channelId });
    if (!joinRes || !joinRes.ok) {
      return joinRes || { ok: false, message: 'Could not join voice channel.' };
    }
    if (autoStream) {
      await new Promise(r => setTimeout(r, 350));
      return await startScreenShareWithRetry();
    }
    return { ok: true };
  });

  hostApi.handle('discord-stream-show', (_e, rect) => {
    const win = ensureDiscordWindow();
    if (rect) lastDockRect = rect;
    docked = true;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.hide(); } catch (e) {}
    }
    const mw = getMainWindow();
    if (mw && mw.isVisible() && typeof win.setParentWindow === 'function') {
      try { win.setParentWindow(mw); } catch (e) {}
    }
    const b = computeAbsoluteBounds(lastDockRect);
    if (b) {
      try { win.setBounds(b, false); } catch (e) {}
    }
    pinOverlayAboveAll(win, true);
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
    clearAutoCollapseTimer();
    const next = typeof forceExpanded === 'boolean' ? forceExpanded : !flyoutExpanded;
    flyoutExpanded = next;
    userMinimized = !next;
    userPinnedExpanded = next;
    syncFlyoutLayout();
    broadcastState();
    return { ok: true, expanded: flyoutExpanded };
  });

  hostApi.handle('discord-stream-cycle-popup-size', (_e, explicitSize) => {
    const order = ['sm', 'md', 'lg'];
    let next;
    if (explicitSize && POPUP_SIZES[explicitSize]) {
      next = explicitSize;
    } else {
      const idx = order.indexOf(config.popupSize || 'md');
      next = order[(idx + 1) % order.length];
    }
    config.popupSize = next;
    saveConfig(config);
    if ((state.inVoice || state.streaming) && !docked && flyoutExpanded) {
      syncFlyoutLayout();
    }
    broadcastState();
    return { ok: true, popupSize: next };
  });

  hostApi.handle('discord-stream-reset-popup-pos', () => {
    config.popupX = null;
    config.popupY = null;
    saveConfig(config);
    if ((state.inVoice || state.streaming) && !docked) {
      syncFlyoutLayout(true);
    }
    broadcastState();
    return { ok: true };
  });

  hostApi.handle('discord-stream-open-page', () => {
    const mw = getMainWindow();
    if (!mw) return { ok: false };
    const htmlPath = path.join(__dirname, 'discord-stream.html');
    const appDir = encodeURIComponent(process.cwd());
    const home = encodeURIComponent(`file://${encodeURI(path.join(process.cwd(), 'index.html'))}`);
    mw.loadURL(`file://${encodeURI(htmlPath)}?appDir=${appDir}&home=${home}`).catch(() => {});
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
    if (opts.popupSize && POPUP_SIZES[opts.popupSize]) {
      config.popupSize = opts.popupSize;
      if ((state.inVoice || state.streaming) && !docked && flyoutExpanded) {
        syncFlyoutLayout();
      }
    }
    saveConfig(config);
    pushConfigToDiscord();
    broadcastState();
    return { ok: true, config: Object.assign({}, config) };
  });

  hostApi.handle('discord-stream-go-live', async () => {
    ensureDiscordWindow();
    state.lastError = '';
    await prepareAudioIfEnabled();
    return await startScreenShareWithRetry();
  });

  hostApi.handle('discord-stream-stop-stream', async () => {
    const res = await runDiscordAction('stopStream');
    await audioBridge.teardown().catch(() => {});
    audioBridgeReady = false;
    state.streaming = false;
    state.audioAttached = false;
    syncFlyoutLayout();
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
    clearAutoCollapseTimer();
    flyoutExpanded = false;
    userMinimized = false;
    userPinnedExpanded = false;
    state.streaming = false;
    state.inVoice = false;
    state.cameraOn = false;
    state.activeCameras = 0;
    state.cameraNames = [];
    state.participants = [];
    state.channelName = '';
    state.guildName = '';
    state.audioAttached = false;
    syncFlyoutLayout();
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
    clearAutoCollapseTimer();
    flyoutExpanded = false;
    userMinimized = false;
    userPinnedExpanded = false;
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
    state.activeCameras = 0;
    state.cameraNames = [];
    state.participants = [];
    state.channelName = '';
    state.guildName = '';
    syncFlyoutLayout();
    broadcastState();
    return { ok: true };
  });

  return () => {
    clearAutoCollapseTimer();
    stopStackingGuard();
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.removeListener('move', onMainBoundsChange);
        mainWin.removeListener('resize', onMainBoundsChange);
        mainWin.removeListener('focus', onMainFocus);
        mainWin.removeListener('hide', onMainHide);
        mainWin.removeListener('show', onMainShow);
        mainWin.webContents.removeListener('did-start-navigation', onMainNavigate);
        mainWin.webContents.removeListener('did-finish-load', onMainFocus);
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

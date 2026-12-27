/**
 * discord-desktop/backend.js (v1.0.0)
 * Native Linux Discord Desktop (Vesktop) plugin backend.
 *
 * Key architecture & why it works reliably on Linux X11 + Openbox + PipeWire:
 * 1. Runs self-contained native Vesktop binary (<pluginDir>/vesktop/vesktop) — NO Flatpak,
 *    NO bwrap/AppArmor userns sandbox crash, NO sudo required.
 * 2. Launches with AppArmor-safe X11 flags (`--no-sandbox --disable-gpu-sandbox --ozone-platform=x11`)
 *    and waits for Vesktop's actual X11 window to map BEFORE hiding StreamingDevice (zero black flash!).
 * 3. Uses bundled `x11-helper.py` (system libX11.so.6 EWMH) — no `wmctrl` required:
 *    - Seamlessly switches between maximized Vesktop and borderless full-display TV Apps.
 *    - Drops mainWindow from `kiosk: true` (FULLSCREEN layer) to borderless 100% display
 *      (NORMAL layer) while Vesktop is running so Vesktop's native Call Popout (`ABOVE` layer)
 *      stays PERMANENTLY on top of Home, YouTube, Netflix, Plex, Jellyfin, and Settings!
 *    - Automatically unmaximizes Openbox-maximized Call Popout windows, applies saved
 *      size/corner presets (S/M/L, 4 corners), and pins ABOVE without overwriting user drags.
 * 4. Manages an opaque, Openbox-safe, cursor-tracked draggable Floating Switcher Bar.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { BrowserWindow, screen } = require('electron');
const {
  installVesktopToDir,
  findVesktopBinary,
  ensureKioskFriendlyVesktopSettings
} = require('./lifecycle');

const CONFIG_PATH = path.join(os.homedir(), '.config', 'streaming-device', 'discord-desktop.json');
const LOG_PATH = path.join(os.homedir(), '.config', 'streaming-device', 'discord-desktop.log');
const X11_HELPER = path.join(__dirname, 'x11-helper.py');

const POPOUT_SIZES = {
  sm: { width: 360, height: 240 },
  md: { width: 480, height: 310 },
  lg: { width: 660, height: 420 }
};
const CORNERS = ['top-right', 'bottom-right', 'bottom-left', 'top-left'];
const SWITCHER_SIZE = { width: 292, height: 44 };
const SWITCHER_POPOUT_SIZE = { width: 356, height: 44 };

const DEFAULT_CONFIG = {
  popoutSize: 'md',
  popoutCorner: 'top-right',
  switcherX: null,
  switcherY: null
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const cfg = Object.assign({}, DEFAULT_CONFIG, parsed);
      if (!POPOUT_SIZES[cfg.popoutSize]) cfg.popoutSize = 'md';
      if (!CORNERS.includes(cfg.popoutCorner)) cfg.popoutCorner = 'top-right';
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

function execCmd(bin, args, env, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, env: env || process.env }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').toString(),
        stderr: (stderr || '').toString()
      });
    });
  });
}

function buildSessionEnv() {
  const env = Object.assign({}, process.env);
  if (!env.DISPLAY) env.DISPLAY = ':0';
  if (!env.XAUTHORITY) {
    const homeXauth = path.join(os.homedir(), '.Xauthority');
    if (fs.existsSync(homeXauth)) env.XAUTHORITY = homeXauth;
  }
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
    const rtDir = `/run/user/${process.getuid()}`;
    if (fs.existsSync(rtDir)) env.XDG_RUNTIME_DIR = rtDir;
  }
  if (!env.DBUS_SESSION_BUS_ADDRESS && env.XDG_RUNTIME_DIR && fs.existsSync(`${env.XDG_RUNTIME_DIR}/bus`)) {
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${env.XDG_RUNTIME_DIR}/bus`;
  }
  env.ELECTRON_OZONE_PLATFORM_HINT = 'x11';
  env.OZONE_PLATFORM = 'x11';
  return env;
}

function init(hostApi) {
  const pluginDir = hostApi.pluginDir || __dirname;
  let config = loadConfig();
  let proc = null;
  let flyoutWin = null;
  let pollTimer = null;
  let dragState = null;
  let installing = false;
  let launching = false;
  let launchGraceUntil = 0;
  let configuredPopoutWids = new Set();

  let state = {
    installed: false,
    installing: false,
    launching: false,
    clientLabel: 'Checking...',
    clientVersion: '',
    clientSource: '',
    running: false,
    focusedOnDiscord: false,
    popoutOpen: false,
    popoutCount: 0,
    hasPhysicalMic: true,
    popoutSize: config.popoutSize || 'md',
    popoutCorner: config.popoutCorner || 'top-right',
    lastError: '',
    statusMessage: ''
  };

  function getMainWindow() {
    const w = typeof hostApi.getMainWindow === 'function' ? hostApi.getMainWindow() : null;
    return (w && !w.isDestroyed()) ? w : null;
  }

  function getDisplayBounds() {
    try {
      const mw = getMainWindow();
      if (mw && mw.isVisible()) {
        const disp = screen.getDisplayMatching(mw.getBounds());
        if (disp && disp.bounds) return disp.bounds;
      }
      const primary = screen.getPrimaryDisplay();
      if (primary && primary.bounds) return primary.bounds;
    } catch (e) {}
    return { x: 0, y: 0, width: 1920, height: 1080 };
  }

  function broadcastState() {
    state.popoutSize = config.popoutSize || 'md';
    state.popoutCorner = config.popoutCorner || 'top-right';
    const snap = Object.assign({}, state);
    hostApi.sendToMain('discord-desktop-state', snap);
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.webContents.send('discord-desktop-state', snap); } catch (e) {}
    }
  }

  async function runX11Helper(args, timeout = 3000) {
    const res = await execCmd('python3', [X11_HELPER, ...args], buildSessionEnv(), timeout);
    try {
      const parsed = JSON.parse((res.stdout || '').trim() || '{}');
      return parsed;
    } catch (e) {
      return { ok: false, error: (res.stderr || res.stdout || 'X11 helper error').trim() };
    }
  }

  async function detectDesktopClient() {
    // 1. Prefer self-contained plugin-managed Vesktop tarball
    const bundledBin = findVesktopBinary(path.join(pluginDir, 'vesktop'));
    if (bundledBin) {
      let ver = '';
      try {
        const vFile = path.join(path.dirname(bundledBin), 'version.json');
        if (fs.existsSync(vFile)) {
          ver = JSON.parse(fs.readFileSync(vFile, 'utf8')).version || '';
        }
      } catch (e) {}
      return {
        installed: true,
        source: 'bundled',
        version: ver,
        label: ver ? `Vesktop v${ver}` : 'Vesktop (Bundled)',
        bin: bundledBin,
        args: ['--no-sandbox', '--disable-gpu-sandbox', '--ozone-platform=x11', '--disable-dev-shm-usage']
      };
    }

    // 2. Fallback: native system-installed Vesktop or Discord
    const sysVesktop = await execCmd('which', ['vesktop'], null, 2000);
    if (sysVesktop.ok && sysVesktop.stdout.trim()) {
      return {
        installed: true,
        source: 'system-vesktop',
        version: '',
        label: 'Vesktop (System)',
        bin: sysVesktop.stdout.trim().split('\n')[0],
        args: ['--no-sandbox', '--disable-gpu-sandbox', '--ozone-platform=x11']
      };
    }
    const sysDiscord = await execCmd('which', ['discord'], null, 2000);
    if (sysDiscord.ok && sysDiscord.stdout.trim()) {
      return {
        installed: true,
        source: 'system-discord',
        version: '',
        label: 'Official Discord (System)',
        bin: sysDiscord.stdout.trim().split('\n')[0],
        args: ['--no-sandbox', '--disable-gpu-sandbox', '--ozone-platform=x11']
      };
    }

    return {
      installed: false,
      source: 'none',
      version: '',
      label: 'Not Installed',
      bin: '',
      args: []
    };
  }

  async function checkPhysicalMic() {
    if (process.platform !== 'linux') return true;
    const res = await execCmd('pactl', ['list', 'short', 'sources'], buildSessionEnv(), 2500);
    if (!res.ok || !res.stdout) return true;
    const lines = res.stdout.split('\n').map(l => l.trim()).filter(Boolean);
    const hasReal = lines.some((line) => {
      const cols = line.split(/\s+/);
      const name = (cols[1] || '').toLowerCase();
      return name && !name.endsWith('.monitor') && !name.includes('sd_discord_');
    });
    return hasReal;
  }

  function computePopoutRect() {
    const disp = getDisplayBounds();
    const size = POPOUT_SIZES[config.popoutSize] || POPOUT_SIZES.md;
    const w = Math.min(size.width, disp.width - 32);
    const h = Math.min(size.height, disp.height - 84);
    const margin = 16;
    const topMargin = 66; // Sit cleanly below the 44px switcher pill at top-right!
    const corner = config.popoutCorner || 'top-right';

    let x = disp.x + disp.width - w - margin;
    let y = disp.y + topMargin;
    if (corner === 'top-left') {
      x = disp.x + margin;
      y = disp.y + topMargin;
    } else if (corner === 'bottom-right') {
      x = disp.x + disp.width - w - margin;
      y = disp.y + disp.height - h - margin;
    } else if (corner === 'bottom-left') {
      x = disp.x + margin;
      y = disp.y + disp.height - h - margin;
    }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) };
  }

  // =========================================================================
  // FLOATING OPAQUE DRAGGABLE SWITCHER BAR (OPENBOX SAFE)
  // =========================================================================
  function getSwitcherDesiredSize() {
    return state.popoutOpen ? SWITCHER_POPOUT_SIZE : SWITCHER_SIZE;
  }

  function clampSwitcherPos(x, y, width, height) {
    const disp = getDisplayBounds();
    const minX = disp.x + 8;
    const minY = disp.y + 8;
    const maxX = Math.max(minX, disp.x + disp.width - width - 8);
    const maxY = Math.max(minY, disp.y + disp.height - height - 8);
    return {
      x: Math.round(Math.max(minX, Math.min(maxX, x))),
      y: Math.round(Math.max(minY, Math.min(maxY, y)))
    };
  }

  function applySwitcherBounds(win, rect) {
    if (!win || win.isDestroyed() || !rect) return;
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    const clamped = clampSwitcherPos(rect.x, rect.y, w, h);
    try {
      const cur = win.getBounds();
      if (cur.width !== w || cur.height !== h) {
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
  }

  function syncSwitcherParent(win) {
    if (!win || win.isDestroyed() || typeof win.setParentWindow !== 'function') return;
    const mw = getMainWindow();
    const shouldAttach = Boolean(mw && mw.isVisible() && !state.focusedOnDiscord);
    try {
      const curParent = typeof win.getParentWindow === 'function' ? win.getParentWindow() : null;
      if (shouldAttach && curParent !== mw) win.setParentWindow(mw);
      else if (!shouldAttach && curParent) win.setParentWindow(null);
    } catch (e) {}
  }

  function ensureFlyoutWindow() {
    if (flyoutWin && !flyoutWin.isDestroyed()) return flyoutWin;
    const disp = getDisplayBounds();
    const sz = getSwitcherDesiredSize();
    const initX = Number.isFinite(config.switcherX) ? config.switcherX : (disp.x + disp.width - sz.width - 14);
    const initY = Number.isFinite(config.switcherY) ? config.switcherY : (disp.y + 12);
    const clamped = clampSwitcherPos(initX, initY, sz.width, sz.height);

    const win = new BrowserWindow({
      x: clamped.x,
      y: clamped.y,
      width: sz.width,
      height: sz.height,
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
      win.setMinimumSize(sz.width, sz.height);
      win.setMaximumSize(sz.width, sz.height);
    } catch (e) {}

    win.setAlwaysOnTop(true, 'screen-saver');
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.loadFile(path.join(__dirname, 'discord-desktop-flyout.html')).catch(() => {});
    win.once('ready-to-show', () => {
      if (state.running) showSwitcher();
    });
    win.webContents.on('did-finish-load', () => {
      try { win.webContents.send('discord-desktop-state', Object.assign({}, state)); } catch (e) {}
      if (state.running) showSwitcher();
    });
    win.on('closed', () => {
      flyoutWin = null;
      dragState = null;
    });
    flyoutWin = win;
    return win;
  }

  function showSwitcher() {
    if (!state.running) {
      hideSwitcher();
      return;
    }
    const win = ensureFlyoutWindow();
    const disp = getDisplayBounds();
    const sz = getSwitcherDesiredSize();
    const cur = win.isVisible() ? win.getBounds() : null;
    let targetX;
    let targetY;
    if (cur) {
      const rightAligned = (cur.x + cur.width / 2) > (disp.x + disp.width / 2);
      targetX = rightAligned ? (cur.x + cur.width - sz.width) : cur.x;
      targetY = cur.y;
    } else if (Number.isFinite(config.switcherX) && Number.isFinite(config.switcherY)) {
      targetX = config.switcherX;
      targetY = config.switcherY;
    } else {
      targetX = disp.x + disp.width - sz.width - 14;
      targetY = disp.y + 12;
    }
    syncSwitcherParent(win);
    applySwitcherBounds(win, { x: targetX, y: targetY, width: sz.width, height: sz.height });
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.showInactive();
      if (typeof win.moveTop === 'function') win.moveTop();
    } catch (e) {}
  }

  function hideSwitcher() {
    dragState = null;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try {
        if (typeof flyoutWin.setParentWindow === 'function') flyoutWin.setParentWindow(null);
        flyoutWin.hide();
      } catch (e) {}
    }
  }

  // =========================================================================
  // WINDOW MANAGEMENT: VESKTOP <-> STREAMINGDEVICE TV & CALL POPOUT
  // =========================================================================
  async function listVesktopWindows() {
    const res = await runX11Helper(['list'], 2500);
    if (res && res.ok && Array.isArray(res.windows)) return res.windows;
    return [];
  }

  async function isVesktopProcessAlive() {
    if (proc && proc.exitCode === null) return true;
    const wins = await listVesktopWindows();
    if (wins.length > 0) return true;
    const pg = await execCmd('pgrep', ['-f', 'vesktop|/Discord'], null, 2000);
    return Boolean(pg.ok && pg.stdout.trim());
  }

  async function managePopoutWindows(windows, forcePlace = false) {
    const popouts = windows.filter(w => w.isPopout);
    const liveIds = new Set(popouts.map(p => p.wid));
    for (const oldWid of Array.from(configuredPopoutWids)) {
      if (!liveIds.has(oldWid)) configuredPopoutWids.delete(oldWid);
    }

    if (popouts.length === 0) return 0;

    const rect = computePopoutRect();
    for (let i = 0; i < popouts.length; i++) {
      const p = popouts[i];
      const needsFirstPlace = forcePlace || !configuredPopoutWids.has(p.wid) || p.maximized;
      if (needsFirstPlace) {
        const offsetX = i * 24;
        const offsetY = i * 24;
        await runX11Helper([
          'pin-popout',
          String(p.wid),
          String(Math.max(8, rect.x - offsetX)),
          String(Math.max(8, rect.y + offsetY)),
          String(rect.width),
          String(rect.height)
        ], 2500);
        configuredPopoutWids.add(p.wid);
      } else if (!p.above) {
        // Keep ABOVE without disturbing where the user dragged the popout!
        await runX11Helper(['raise', String(p.wid)], 2000);
      }
    }
    return popouts.length;
  }

  function showMainWindowBorderlessNormal() {
    // Borderless full-display window in Openbox NORMAL layer so Vesktop's Popout (ABOVE layer)
    // stays PERMANENTLY visible over Home, YouTube, Netflix, Plex, Jellyfin, and Settings!
    const mw = getMainWindow();
    if (!mw) return;
    const disp = getDisplayBounds();
    try {
      mw.setAlwaysOnTop(false);
      mw.setKiosk(false);
      mw.setFullScreen(false);
      mw.setBounds({ x: disp.x, y: disp.y, width: disp.width, height: disp.height }, false);
      mw.show();
      mw.focus();
    } catch (e) {}
  }

  function restoreMainWindowKiosk() {
    const mw = getMainWindow();
    if (!mw) return;
    try {
      mw.show();
      mw.setKiosk(true);
      mw.setAlwaysOnTop(true);
      mw.focus();
    } catch (e) {}
  }

  async function focusDiscordWindow() {
    const windows = await listVesktopWindows();
    const mainVesktop = windows.find(w => !w.isPopout) || windows[0];
    if (!mainVesktop) return false;

    if (flyoutWin && !flyoutWin.isDestroyed() && typeof flyoutWin.setParentWindow === 'function') {
      try { flyoutWin.setParentWindow(null); } catch (e) {}
    }

    const mw = getMainWindow();
    if (mw) {
      try {
        mw.setAlwaysOnTop(false);
        mw.setKiosk(false);
        mw.hide();
      } catch (e) {}
    }

    await runX11Helper(['focus', String(mainVesktop.wid), '1'], 2500);
    state.focusedOnDiscord = true;
    showSwitcher();
    broadcastState();
    return true;
  }

  async function focusTvWindow() {
    const windows = await listVesktopWindows();
    // Minimize ONLY the main Discord window — keep any Call Popout floating on top!
    for (const w of windows) {
      if (!w.isPopout) {
        await runX11Helper(['minimize', String(w.wid)], 2000);
      }
    }

    state.focusedOnDiscord = false;
    showMainWindowBorderlessNormal();

    const popCount = await managePopoutWindows(windows, false);
    state.popoutCount = popCount;
    state.popoutOpen = popCount > 0;
    showSwitcher();
    broadcastState();

    // Re-raise any popout briefly after mainWindow maps so stacking is rock-solid
    if (popCount > 0) {
      setTimeout(async () => {
        if (!state.running || state.focusedOnDiscord) return;
        const fresh = await listVesktopWindows();
        await managePopoutWindows(fresh, false);
        showSwitcher();
      }, 350);
    }
    return { ok: true };
  }

  // =========================================================================
  // LAUNCH, INSTALL, MONITOR & QUIT
  // =========================================================================
  function readTailLog(maxLines = 60) {
    try {
      if (!fs.existsSync(LOG_PATH)) return 'No launch log yet.';
      const raw = fs.readFileSync(LOG_PATH, 'utf8');
      return raw.split('\n').slice(-maxLines).join('\n').trim() || 'Log is empty.';
    } catch (e) {
      return `Could not read log: ${e.message}`;
    }
  }

  async function refreshStatus() {
    const info = await detectDesktopClient();
    const wasRunning = state.running;
    const windows = await listVesktopWindows();
    const alive = windows.length > 0 || (await isVesktopProcessAlive()) || (Date.now() < launchGraceUntil);

    state.installed = info.installed;
    state.clientLabel = info.label;
    state.clientVersion = info.version;
    state.clientSource = info.source;
    state.installing = installing;
    state.launching = launching;
    state.running = alive;

    if (alive) {
      const prevPopout = state.popoutOpen;
      const popCount = await managePopoutWindows(windows, false);
      state.popoutCount = popCount;
      state.popoutOpen = popCount > 0;
      if (!dragState) {
        if (!flyoutWin || !flyoutWin.isVisible() || prevPopout !== state.popoutOpen) {
          showSwitcher();
        }
      }
    } else {
      configuredPopoutWids.clear();
      state.focusedOnDiscord = false;
      state.popoutOpen = false;
      state.popoutCount = 0;
      hideSwitcher();
      if (wasRunning) {
        restoreMainWindowKiosk();
      }
    }

    broadcastState();
    return Object.assign({}, state);
  }

  async function openDiscord() {
    if (launching) return { ok: true, message: 'Already starting Discord Desktop...' };
    const info = await detectDesktopClient();
    if (!info.installed) {
      state.installed = false;
      state.lastError = 'Vesktop is not installed yet. Click Install Vesktop to download it.';
      broadcastState();
      return { ok: false, needsInstall: true, message: state.lastError };
    }

    // Already running? Just bring its window cleanly to the front!
    const existingWindows = await listVesktopWindows();
    if (existingWindows.length > 0) {
      state.running = true;
      state.lastError = '';
      await focusDiscordWindow();
      return { ok: true, state: Object.assign({}, state) };
    }

    ensureKioskFriendlyVesktopSettings();
    launching = true;
    state.launching = true;
    state.lastError = '';
    state.statusMessage = `Starting ${info.label}...`;
    broadcastState();

    const logDir = path.dirname(LOG_PATH);
    try { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }); } catch (e) {}
    try { fs.writeFileSync(LOG_PATH, `--- Launch ${info.label} at ${new Date().toISOString()} ---\n`); } catch (e) {}

    let stderrBuf = '';
    let exitedEarly = false;
    let earlyCode = null;

    const env = buildSessionEnv();
    const child = spawn(info.bin, info.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env
    });

    const appendLog = (chunk) => {
      const txt = chunk.toString('utf8');
      stderrBuf = (stderrBuf + txt).slice(-2400);
      try { fs.appendFileSync(LOG_PATH, txt); } catch (e) {}
    };
    if (child.stdout) child.stdout.on('data', appendLog);
    if (child.stderr) child.stderr.on('data', appendLog);
    child.unref();

    proc = child;
    launchGraceUntil = Date.now() + 10000;

    child.on('error', (err) => {
      exitedEarly = true;
      earlyCode = -1;
      launchGraceUntil = 0;
      if (proc === child) proc = null;
      state.lastError = `Failed to start ${info.label}: ${err.message}`;
      broadcastState();
    });

    child.on('exit', (code) => {
      if (proc === child) proc = null;
      if (code !== 0) {
        exitedEarly = true;
        earlyCode = code;
      }
      setTimeout(() => refreshStatus().catch(() => {}), 500);
    });

    // Wait for Vesktop's actual X11 window to map BEFORE hiding StreamingDevice (prevents black flash!)
    let mappedWindows = [];
    for (let i = 0; i < 36; i++) {
      if (exitedEarly) break;
      mappedWindows = await listVesktopWindows();
      if (mappedWindows.length > 0) break;
      await new Promise(r => setTimeout(r, 250));
    }

    launching = false;
    state.launching = false;

    if (exitedEarly && mappedWindows.length === 0) {
      launchGraceUntil = 0;
      const tailLines = stderrBuf.trim().split('\n').filter(Boolean).slice(-3).join(' | ');
      state.running = false;
      state.focusedOnDiscord = false;
      state.statusMessage = '';
      state.lastError = tailLines || `${info.label} exited immediately (code ${earlyCode}). Open View Log for details.`;
      broadcastState();
      hostApi.showSystemToast({
        eyebrow: 'Discord Desktop',
        title: 'Launch Error',
        body: state.lastError.slice(0, 180),
        type: 'error',
        durationMs: 8000
      });
      return { ok: false, message: state.lastError };
    }

    state.running = true;
    state.statusMessage = '';
    if (mappedWindows.length > 0) {
      await focusDiscordWindow();
    } else {
      // Alive in background but still initializing — hide mainWindow now and keep switcher visible
      const mw = getMainWindow();
      if (mw) {
        try { mw.setAlwaysOnTop(false); mw.setKiosk(false); mw.hide(); } catch (e) {}
      }
      state.focusedOnDiscord = true;
      showSwitcher();
      broadcastState();
    }

    return { ok: true, state: Object.assign({}, state) };
  }

  async function quitDiscord() {
    const info = await detectDesktopClient();
    if (info.bin) {
      await execCmd('pkill', ['-f', info.bin], null, 2500);
    }
    await execCmd('pkill', ['-f', 'vesktop'], null, 2500);
    if (proc) {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch (e) {
        try { proc.kill('SIGTERM'); } catch (e2) {}
      }
      proc = null;
    }
    launchGraceUntil = 0;
    configuredPopoutWids.clear();
    state.running = false;
    state.focusedOnDiscord = false;
    state.popoutOpen = false;
    state.popoutCount = 0;
    state.statusMessage = '';
    hideSwitcher();
    restoreMainWindowKiosk();
    broadcastState();
    return { ok: true, state: Object.assign({}, state) };
  }

  async function installOrUpdateVesktop() {
    if (installing) return { ok: false, message: 'Download already in progress...' };
    if (state.running) await quitDiscord();

    installing = true;
    state.installing = true;
    state.lastError = '';
    state.statusMessage = 'Downloading latest Vesktop for Linux...';
    broadcastState();

    try {
      const res = await installVesktopToDir(pluginDir, (msg) => {
        state.statusMessage = msg;
        broadcastState();
      });
      state.statusMessage = `Vesktop v${res.version} ready!`;
      await refreshStatus();
      return { ok: true, version: res.version, state: Object.assign({}, state) };
    } catch (err) {
      state.lastError = err && err.message ? err.message : 'Failed to install Vesktop.';
      state.statusMessage = '';
      broadcastState();
      return { ok: false, message: state.lastError };
    } finally {
      installing = false;
      state.installing = false;
      broadcastState();
    }
  }

  // =========================================================================
  // MAIN WINDOW EVENTS & DRAG IPC
  // =========================================================================
  const mainWin = getMainWindow();
  const onMainFocus = () => {
    if (!state.running || state.focusedOnDiscord) return;
    listVesktopWindows()
      .then(wins => managePopoutWindows(wins, false))
      .catch(() => {});
    if (flyoutWin && !flyoutWin.isDestroyed() && !dragState) showSwitcher();
  };
  const onMainHide = () => {
    if (!state.running) return;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try {
        if (typeof flyoutWin.setParentWindow === 'function') flyoutWin.setParentWindow(null);
      } catch (e) {}
      showSwitcher();
    }
  };
  if (mainWin) {
    mainWin.on('focus', onMainFocus);
    mainWin.on('hide', onMainHide);
    mainWin.webContents.on('did-finish-load', onMainFocus);
  }

  hostApi.on('discord-desktop-drag-start', () => {
    if (!flyoutWin || flyoutWin.isDestroyed()) return;
    try {
      const cursor = screen.getCursorScreenPoint();
      const b = flyoutWin.getBounds();
      dragState = { offsetX: cursor.x - b.x, offsetY: cursor.y - b.y, width: b.width, height: b.height };
    } catch (e) {
      dragState = null;
    }
  });

  hostApi.on('discord-desktop-drag-move', () => {
    if (!dragState || !flyoutWin || flyoutWin.isDestroyed()) return;
    try {
      const cursor = screen.getCursorScreenPoint();
      const clamped = clampSwitcherPos(
        cursor.x - dragState.offsetX,
        cursor.y - dragState.offsetY,
        dragState.width,
        dragState.height
      );
      flyoutWin.setPosition(clamped.x, clamped.y, false);
    } catch (e) {}
  });

  hostApi.on('discord-desktop-drag-end', () => {
    if (!dragState) return;
    dragState = null;
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try {
        const b = flyoutWin.getBounds();
        config.switcherX = b.x;
        config.switcherY = b.y;
        saveConfig(config);
      } catch (e) {}
    }
  });

  // =========================================================================
  // PUBLIC IPC HANDLERS
  // =========================================================================
  hostApi.handle('discord-desktop-get-state', async () => {
    state.hasPhysicalMic = await checkPhysicalMic();
    return await refreshStatus();
  });

  hostApi.handle('discord-desktop-open', async () => await openDiscord());
  hostApi.handle('discord-desktop-focus-tv', async () => await focusTvWindow());
  hostApi.handle('discord-desktop-focus-discord', async () => {
    const ok = await focusDiscordWindow();
    if (!ok) return await openDiscord();
    return { ok: true, state: Object.assign({}, state) };
  });
  hostApi.handle('discord-desktop-quit', async () => await quitDiscord());
  hostApi.handle('discord-desktop-install', async () => await installOrUpdateVesktop());
  hostApi.handle('discord-desktop-get-log', () => ({ ok: true, log: readTailLog(80), path: LOG_PATH }));

  hostApi.handle('discord-desktop-cycle-popout-size', async (_e, explicit) => {
    const order = ['sm', 'md', 'lg'];
    if (explicit && POPOUT_SIZES[explicit]) config.popoutSize = explicit;
    else config.popoutSize = order[(order.indexOf(config.popoutSize || 'md') + 1) % order.length];
    saveConfig(config);
    const wins = await listVesktopWindows();
    await managePopoutWindows(wins, true);
    broadcastState();
    return { ok: true, popoutSize: config.popoutSize };
  });

  hostApi.handle('discord-desktop-cycle-popout-corner', async (_e, explicit) => {
    if (explicit && CORNERS.includes(explicit)) config.popoutCorner = explicit;
    else config.popoutCorner = CORNERS[(CORNERS.indexOf(config.popoutCorner || 'top-right') + 1) % CORNERS.length];
    saveConfig(config);
    const wins = await listVesktopWindows();
    await managePopoutWindows(wins, true);
    broadcastState();
    return { ok: true, popoutCorner: config.popoutCorner };
  });

  hostApi.handle('discord-desktop-reset-switcher-pos', () => {
    config.switcherX = null;
    config.switcherY = null;
    saveConfig(config);
    if (state.running && flyoutWin && !flyoutWin.isDestroyed()) {
      const disp = getDisplayBounds();
      const sz = getSwitcherDesiredSize();
      applySwitcherBounds(flyoutWin, { x: disp.x + disp.width - sz.width - 14, y: disp.y + 12, width: sz.width, height: sz.height });
    }
    return { ok: true };
  });

  // Initial detection + lightweight monitor loop (only active polling when running)
  checkPhysicalMic().then((hasMic) => { state.hasPhysicalMic = hasMic; }).catch(() => {});
  refreshStatus().catch(() => {});
  pollTimer = setInterval(() => {
    if (state.running && !launching && !installing) {
      refreshStatus().catch(() => {});
    }
  }, 2000);

  return () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.removeListener('focus', onMainFocus);
        mainWin.removeListener('hide', onMainHide);
        mainWin.webContents.removeListener('did-finish-load', onMainFocus);
      } catch (e) {}
    }
    hideSwitcher();
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.destroy(); } catch (e) {}
    }
    flyoutWin = null;
  };
}

module.exports = { init };

/**
 * discord-stream/backend.js (v3.0.0 — Vesktop Desktop Edition)
 * Launches and manages the native Linux Discord desktop client (Vesktop via
 * Flatpak `dev.vencord.Vesktop`, installed only when this plugin is installed).
 *
 * - Native Linux PipeWire full-screen + system audio sharing (built into Vesktop)
 * - Native USB mic & camera support
 * - Native draggable/resizable Discord Call Popout (auto-pinned above fullscreen TV)
 * - Compact draggable floating pill to switch cleanly between Discord and TV apps
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { BrowserWindow } = require('electron');

const FLATPAK_ID = 'dev.vencord.Vesktop';
const FLATHUB_URL = 'https://dl.flathub.org/repo/flathub.flatpakrepo';
const FLATPAK_OVERRIDES = [
  '--socket=x11',
  '--socket=pulseaudio',
  '--filesystem=xdg-run/pipewire-0',
  '--device=all'
];

function execCmd(bin, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').toString(),
        stderr: (stderr || '').toString()
      });
    });
  });
}

function isFlatpakInstalledSync(appId) {
  try {
    if (fs.existsSync(path.join(os.homedir(), '.local', 'share', 'flatpak', 'app', appId))) return 'user';
    if (fs.existsSync(path.join('/var/lib/flatpak/app', appId))) return 'system';
  } catch (e) {}
  return null;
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
  return env;
}

async function detectDesktopClient() {
  const fpScope = isFlatpakInstalledSync(FLATPAK_ID);
  if (fpScope) {
    return {
      installed: true,
      kind: 'flatpak',
      scope: fpScope,
      label: `Vesktop (Flatpak ${fpScope})`,
      bin: 'flatpak',
      args: ['run', fpScope === 'system' ? '--system' : '--user', FLATPAK_ID]
    };
  }
  const vesktopBin = await execCmd('which', ['vesktop'], 2500);
  if (vesktopBin.ok && vesktopBin.stdout.trim()) {
    return { installed: true, kind: 'native', label: 'Vesktop', bin: vesktopBin.stdout.trim().split('\n')[0], args: [] };
  }
  const discordBin = await execCmd('which', ['discord'], 2500);
  if (discordBin.ok && discordBin.stdout.trim()) {
    return { installed: true, kind: 'native', label: 'Discord', bin: discordBin.stdout.trim().split('\n')[0], args: [] };
  }
  return { installed: false, kind: 'none', label: 'Not Installed', bin: '', args: [] };
}

function init(hostApi) {
  let proc = null;
  let flyoutWin = null;
  let pollTimer = null;
  let installing = false;
  let launchGraceUntil = 0;

  let state = {
    installed: false,
    installing: false,
    clientLabel: 'Checking...',
    running: false,
    focusedOnDiscord: false,
    popoutOpen: false,
    lastMessage: ''
  };

  function getMainWin() {
    return typeof hostApi.getMainWindow === 'function' ? hostApi.getMainWindow() : null;
  }

  function broadcastState() {
    const snap = Object.assign({}, state);
    hostApi.sendToMain('discord-stream-state', snap);
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.webContents.send('discord-stream-state', snap); } catch (e) {}
    }
  }

  function pinAboveKiosk(win) {
    if (!win || win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      if (typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      win.showInactive();
      if (typeof win.moveTop === 'function') win.moveTop();
    } catch (e) {}
  }

  function ensureFlyout() {
    if (flyoutWin && !flyoutWin.isDestroyed()) return flyoutWin;
    const mainWin = getMainWin();
    const cb = (mainWin && !mainWin.isDestroyed()) ? mainWin.getContentBounds() : { x: 0, y: 0, width: 1280, height: 720 };
    const win = new BrowserWindow({
      width: 242,
      height: 44,
      x: Math.round(cb.x + cb.width - 258),
      y: Math.round(cb.y + 16),
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: true,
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
      if (state.running) pinAboveKiosk(win);
    });
    win.webContents.on('did-finish-load', () => {
      try { win.webContents.send('discord-stream-state', Object.assign({}, state)); } catch (e) {}
      if (state.running) pinAboveKiosk(win);
    });
    win.on('closed', () => { flyoutWin = null; });
    flyoutWin = win;
    return win;
  }

  function hideFlyout() {
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.hide(); } catch (e) {}
    }
  }

  async function checkRunningProcess() {
    if (proc && proc.exitCode === null) return true;
    const fpPs = await execCmd('flatpak', ['ps', '--columns=application'], 2500);
    if (fpPs.ok && fpPs.stdout.includes(FLATPAK_ID)) return true;
    const pg = await execCmd('pgrep', ['-f', 'vesktop|/Discord'], 2000);
    return Boolean(pg.ok && pg.stdout.trim());
  }

  async function pinDiscordPopoutWindows() {
    // Automatically keep any native Discord / Vesktop "Popout" cameras window pinned above fullscreen TV apps
    const res = await execCmd('wmctrl', ['-l'], 2000);
    if (!res.ok || !res.stdout) return false;
    let foundPopout = false;
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue;
      if (/\bpopout\b/i.test(line)) {
        const wid = line.trim().split(/\s+/)[0];
        if (wid) {
          foundPopout = true;
          await execCmd('wmctrl', ['-i', '-r', wid, '-b', 'add,above'], 1500);
        }
      }
    }
    return foundPopout;
  }

  async function focusVesktopWindow() {
    const mainWin = getMainWin();
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.setAlwaysOnTop(false);
        mainWin.setKiosk(false);
        mainWin.hide();
      } catch (e) {}
    }
    let ok = (await execCmd('wmctrl', ['-a', 'Vesktop'], 2000)).ok;
    if (!ok) ok = (await execCmd('wmctrl', ['-a', 'Discord'], 2000)).ok;
    if (!ok) {
      await execCmd('xdotool', ['search', '--name', 'Vesktop|Discord', 'windowactivate'], 2000);
    }
    state.focusedOnDiscord = true;
    if (state.running) pinAboveKiosk(ensureFlyout());
    broadcastState();
  }

  async function focusTvWindow() {
    // Minimize/lower main Vesktop window while keeping any popped-out Cameras window visible on top!
    const res = await execCmd('wmctrl', ['-l'], 2000);
    if (res.ok && res.stdout) {
      for (const line of res.stdout.split('\n')) {
        if (!line.trim()) continue;
        if (/(vesktop|discord)/i.test(line) && !/\bpopout\b/i.test(line)) {
          const wid = line.trim().split(/\s+/)[0];
          if (wid) {
            await execCmd('xdotool', ['windowminimize', wid], 1500);
          }
        }
      }
    }
    const mainWin = getMainWin();
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.setAlwaysOnTop(false);
        mainWin.show();
        mainWin.setKiosk(true);
        mainWin.focus();
      } catch (e) {}
    }
    await pinDiscordPopoutWindows();
    state.focusedOnDiscord = false;
    if (state.running) pinAboveKiosk(ensureFlyout());
    broadcastState();
  }

  async function refreshStatus() {
    const info = await detectDesktopClient();
    const wasRunning = state.running;
    const isRunning = (await checkRunningProcess()) || (Date.now() < launchGraceUntil);
    state.installed = info.installed;
    state.clientLabel = info.label;
    state.running = isRunning;
    state.installing = installing;

    if (isRunning) {
      state.popoutOpen = await pinDiscordPopoutWindows();
      pinAboveKiosk(ensureFlyout());
    } else {
      state.focusedOnDiscord = false;
      state.popoutOpen = false;
      hideFlyout();
      if (wasRunning) {
        const mainWin = getMainWin();
        if (mainWin && !mainWin.isDestroyed()) {
          try { mainWin.show(); mainWin.focus(); } catch (e) {}
        }
      }
    }
    broadcastState();
    return Object.assign({}, state);
  }

  async function openDiscord() {
    const info = await detectDesktopClient();
    if (!info.installed) {
      return { ok: false, needsInstall: true, message: 'Vesktop is not installed yet. Click Install Discord (Vesktop) first.' };
    }

    const already = await checkRunningProcess();
    if (already) {
      await focusVesktopWindow();
      return { ok: true, state: Object.assign({}, state) };
    }

    const mainWin = getMainWin();
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.setAlwaysOnTop(false);
        mainWin.setKiosk(false);
        mainWin.hide();
      } catch (e) {}
    }

    const logDir = path.join(os.homedir(), '.config', 'streaming-device');
    const logPath = path.join(logDir, 'discord-stream.log');
    try { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }); } catch (e) {}

    let stderrBuf = '';
    const child = spawn(info.bin, info.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: buildSessionEnv()
    });
    const appendLog = (chunk) => {
      const txt = chunk.toString('utf8');
      stderrBuf = (stderrBuf + txt).slice(-1200);
      try { fs.appendFileSync(logPath, txt); } catch (e) {}
    };
    if (child.stdout) child.stdout.on('data', appendLog);
    if (child.stderr) child.stderr.on('data', appendLog);
    child.unref();
    proc = child;
    launchGraceUntil = Date.now() + 5000;

    child.on('error', (err) => {
      launchGraceUntil = 0;
      state.lastMessage = `Failed to launch ${info.label}: ${err.message}`;
      if (proc === child) proc = null;
      refreshStatus().catch(() => {});
    });

    child.on('exit', (code) => {
      if (proc === child) proc = null;
      if (code && code !== 0) {
        launchGraceUntil = 0;
        const tail = stderrBuf.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
        state.lastMessage = tail || `${info.label} exited with code ${code} (see ~/.config/streaming-device/discord-stream.log)`;
        hostApi.showSystemToast({
          eyebrow: 'Discord Stream',
          title: 'Failed to Launch Discord',
          body: state.lastMessage,
          type: 'error',
          durationMs: 7000
        });
      }
      setTimeout(() => refreshStatus().catch(() => {}), 600);
    });

    state.running = true;
    state.focusedOnDiscord = true;
    state.lastMessage = '';
    pinAboveKiosk(ensureFlyout());
    broadcastState();

    // Give Vesktop a couple seconds to map its window, then ensure switcher pill stays on top
    [1500, 3500].forEach((ms) => {
      setTimeout(() => {
        if (state.running) pinAboveKiosk(ensureFlyout());
      }, ms);
    });

    return { ok: true, state: Object.assign({}, state) };
  }

  async function quitDiscord() {
    await execCmd('flatpak', ['kill', FLATPAK_ID], 4000);
    await execCmd('pkill', ['-f', 'vesktop'], 2500);
    if (proc) {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch (e) {
        try { proc.kill('SIGTERM'); } catch (e2) {}
      }
      proc = null;
    }
    state.running = false;
    state.focusedOnDiscord = false;
    state.popoutOpen = false;
    hideFlyout();
    const mainWin = getMainWin();
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.setAlwaysOnTop(false);
        mainWin.show();
        mainWin.setKiosk(true);
        mainWin.focus();
      } catch (e) {}
    }
    broadcastState();
    return { ok: true, state: Object.assign({}, state) };
  }

  async function installVesktop() {
    if (installing) return { ok: false, message: 'Install already in progress...' };
    installing = true;
    state.installing = true;
    state.lastMessage = 'Installing Vesktop from Flathub...';
    broadcastState();
    try {
      const fpCheck = await execCmd('which', ['flatpak'], 3000);
      if (!fpCheck.ok || !fpCheck.stdout.trim()) {
        return { ok: false, message: 'Flatpak is not installed on this system. Run "sudo apt install -y flatpak" first.' };
      }
      await execCmd('flatpak', ['--user', 'remote-add', '--if-not-exists', 'flathub', FLATHUB_URL], 45000);
      const inst = await execCmd('flatpak', ['--user', 'install', '-y', '--noninteractive', 'flathub', FLATPAK_ID], 900000);
      if (!inst.ok) {
        state.lastMessage = (inst.stderr || inst.stdout || 'Flatpak install failed.').trim().split('\n').slice(-2).join(' ');
        return { ok: false, message: state.lastMessage };
      }
      await execCmd('flatpak', ['--user', 'override', FLATPAK_ID, ...FLATPAK_OVERRIDES], 10000);
      state.lastMessage = 'Vesktop installed!';
      await refreshStatus();
      return { ok: true, state: Object.assign({}, state) };
    } finally {
      installing = false;
      state.installing = false;
      broadcastState();
    }
  }

  // Keep switcher pill & popout pinned when mainWindow regains focus
  const mainWin = getMainWin();
  const onMainFocus = () => {
    if (state.running) {
      pinDiscordPopoutWindows().catch(() => {});
      if (flyoutWin && !flyoutWin.isDestroyed()) pinAboveKiosk(flyoutWin);
    }
  };
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.on('focus', onMainFocus);
    mainWin.webContents.on('did-finish-load', onMainFocus);
  }

  // Background poll every 3s while active
  refreshStatus().catch(() => {});
  pollTimer = setInterval(() => {
    if (state.running) refreshStatus().catch(() => {});
  }, 3000);

  // IPC handlers
  hostApi.handle('discord-stream-get-state', async () => await refreshStatus());
  hostApi.handle('discord-stream-open', async () => await openDiscord());
  hostApi.handle('discord-stream-focus-tv', async () => { await focusTvWindow(); return { ok: true, state: Object.assign({}, state) }; });
  hostApi.handle('discord-stream-toggle-focus', async () => {
    if (state.focusedOnDiscord) await focusTvWindow();
    else await openDiscord();
    return { ok: true, state: Object.assign({}, state) };
  });
  hostApi.handle('discord-stream-pin-popout', async () => {
    const pinned = await pinDiscordPopoutWindows();
    state.popoutOpen = pinned;
    broadcastState();
    return { ok: true, pinned };
  });
  hostApi.handle('discord-stream-quit', async () => await quitDiscord());
  hostApi.handle('discord-stream-install', async () => await installVesktop());
  hostApi.handle('discord-stream-open-page', async () => await openDiscord());

  return () => {
    if (pollTimer) clearInterval(pollTimer);
    if (mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.removeListener('focus', onMainFocus);
        mainWin.webContents.removeListener('did-finish-load', onMainFocus);
      } catch (e) {}
    }
    if (flyoutWin && !flyoutWin.isDestroyed()) {
      try { flyoutWin.destroy(); } catch (e) {}
    }
    flyoutWin = null;
  };
}

module.exports = { init };

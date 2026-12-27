/**
 * discord-desktop/lifecycle.js (v1.0.0)
 * Self-contained native Linux Vesktop downloader & uninstaller.
 *
 * Installs the official Vencord/Vesktop Linux .tar.gz archive directly inside
 * the plugin directory (~/.config/streaming-device/plugins/discord-desktop/vesktop/).
 * - Zero Flatpak / bwrap / AppArmor userns sandbox failures
 * - Zero sudo required
 * - Automatically removed if the plugin is uninstalled
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const GITHUB_RELEASE_API = 'https://api.github.com/repos/Vencord/Vesktop/releases/latest';

function execCmd(bin, args, timeout = 30000) {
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

function httpsGetJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'StreamingDevice-DiscordDesktop/1.0',
        Accept: 'application/vnd.github+json'
      },
      timeout: timeoutMs
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        httpsGetJson(res.headers.location, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} fetching release metadata`));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('Invalid JSON from GitHub releases API')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timed out contacting GitHub')));
    req.on('error', reject);
  });
}

function downloadFile(url, destPath, onProgress, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'StreamingDevice-DiscordDesktop/1.0' },
      timeout: 30000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Too many redirects downloading Vesktop'));
          return;
        }
        downloadFile(res.headers.location, destPath, onProgress, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`Download failed (HTTP ${res.statusCode})`));
        return;
      }
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
      let received = 0;
      let lastPct = -1;
      const out = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        received += chunk.length;
        if (total > 0 && typeof onProgress === 'function') {
          const pct = Math.min(100, Math.floor((received / total) * 100));
          if (pct >= lastPct + 10 || pct === 100) {
            lastPct = pct;
            onProgress(pct, received, total);
          }
        }
      });
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => resolve({ bytes: received }));
      });
      out.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch (e) {}
        reject(err);
      });
      res.on('error', (err) => {
        try { out.destroy(); } catch (e) {}
        try { fs.unlinkSync(destPath); } catch (e) {}
        reject(err);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Download timed out')));
    req.on('error', reject);
  });
}

function findVesktopBinary(vesktopDir) {
  if (!vesktopDir || !fs.existsSync(vesktopDir)) return '';
  const direct = path.join(vesktopDir, 'vesktop');
  if (fs.existsSync(direct)) return direct;
  try {
    for (const entry of fs.readdirSync(vesktopDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const nested = path.join(vesktopDir, entry.name, 'vesktop');
      if (fs.existsSync(nested)) return nested;
    }
  } catch (e) {}
  return '';
}

function ensureKioskFriendlyVesktopSettings() {
  try {
    const cfgDir = path.join(os.homedir(), '.config', 'vesktop');
    const cfgFile = path.join(cfgDir, 'settings.json');
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    let current = {};
    if (fs.existsSync(cfgFile)) {
      try { current = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {}; } catch (e) {}
    }
    // Never trap Vesktop inside a non-existent kiosk system tray
    const merged = Object.assign({
      discordBranch: 'stable',
      minimizeToTray: false,
      tray: false,
      arRPC: false,
      hardwareAcceleration: true,
      hardwareVideoAcceleration: true,
      checkUpdates: false,
      customTitleBar: false,
      splashTheming: true
    }, current, {
      minimizeToTray: false,
      tray: false
    });
    fs.writeFileSync(cfgFile, JSON.stringify(merged, null, 2), { mode: 0o600 });
  } catch (e) {}
}

async function installVesktopToDir(pluginDir, onLog) {
  const log = (msg) => { if (typeof onLog === 'function') onLog(String(msg)); };
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const vesktopDir = path.join(pluginDir, 'vesktop');
  const tmpTar = path.join(pluginDir, `vesktop-download-${Date.now()}.tar.gz`);
  const tmpExtract = path.join(pluginDir, `vesktop-extract-${Date.now()}`);

  log(`Checking latest Vesktop Linux (${arch}) release on GitHub...`);
  const release = await httpsGetJson(GITHUB_RELEASE_API, 20000);
  const version = String(release.tag_name || release.name || 'latest').replace(/^v/i, '');
  const assets = Array.isArray(release.assets) ? release.assets : [];

  const asset = assets.find((a) => {
    const n = String((a && a.name) || '').toLowerCase();
    if (!n.endsWith('.tar.gz')) return false;
    if (arch === 'arm64') return n.includes('arm64') || n.includes('aarch64');
    return !n.includes('arm64') && !n.includes('aarch64') && !n.includes('mac') && !n.includes('win');
  });

  if (!asset || !asset.browser_download_url) {
    throw new Error(`Could not find a Linux ${arch} .tar.gz asset in Vesktop release ${version}.`);
  }

  const sizeMb = asset.size ? `${Math.round(asset.size / 1048576)} MB` : '';
  log(`Downloading ${asset.name}${sizeMb ? ` (${sizeMb})` : ''}...`);

  try {
    await downloadFile(asset.browser_download_url, tmpTar, (pct) => {
      log(`Downloading Vesktop v${version}... ${pct}%`);
    });

    log(`Extracting ${asset.name}...`);
    fs.mkdirSync(tmpExtract, { recursive: true, mode: 0o755 });
    const tarRes = await execCmd('tar', ['-xzf', tmpTar, '-C', tmpExtract], 180000);
    if (!tarRes.ok) {
      throw new Error(`Failed to extract archive: ${(tarRes.stderr || 'tar error').trim()}`);
    }

    const extractedBin = findVesktopBinary(tmpExtract);
    if (!extractedBin) {
      throw new Error('Extracted archive did not contain a vesktop binary.');
    }
    const extractedRoot = path.dirname(extractedBin);

    // Swap cleanly into <pluginDir>/vesktop
    fs.rmSync(vesktopDir, { recursive: true, force: true });
    fs.renameSync(extractedRoot, vesktopDir);

    const finalBin = path.join(vesktopDir, 'vesktop');
    try { fs.chmodSync(finalBin, 0o755); } catch (e) {}
    fs.writeFileSync(
      path.join(vesktopDir, 'version.json'),
      JSON.stringify({ version, asset: asset.name, arch, installedAt: new Date().toISOString() }, null, 2)
    );

    ensureKioskFriendlyVesktopSettings();
    log(`Vesktop v${version} installed cleanly!`);
    return { ok: true, version, bin: finalBin };
  } finally {
    try { fs.rmSync(tmpTar, { force: true }); } catch (e) {}
    try { fs.rmSync(tmpExtract, { recursive: true, force: true }); } catch (e) {}
  }
}

async function onInstall({ pluginDir, log }) {
  if (process.platform !== 'linux') {
    return { ok: false, message: 'Discord Desktop (Vesktop) is only supported on Linux.' };
  }
  try {
    const res = await installVesktopToDir(pluginDir, log);
    return { ok: true, message: `Vesktop v${res.version} ready.` };
  } catch (err) {
    return { ok: false, message: err && err.message ? err.message : 'Failed to install Vesktop.' };
  }
}

async function onUninstall({ pluginDir, log }) {
  try {
    if (typeof log === 'function') log('Stopping any running Discord Desktop instance...');
    const vesktopBin = path.join(pluginDir, 'vesktop', 'vesktop');
    await execCmd('pkill', ['-f', vesktopBin], 3000);
    const vesktopDir = path.join(pluginDir, 'vesktop');
    if (fs.existsSync(vesktopDir)) {
      if (typeof log === 'function') log('Removing bundled Vesktop runtime...');
      fs.rmSync(vesktopDir, { recursive: true, force: true });
    }
  } catch (e) {}
  return { ok: true };
}

module.exports = {
  onInstall,
  onUninstall,
  installVesktopToDir,
  findVesktopBinary,
  ensureKioskFriendlyVesktopSettings
};

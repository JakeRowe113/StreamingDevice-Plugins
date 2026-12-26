/**
 * disc-player/backend.js
 * Main-process backend module for the Disc Player plugin.
 * Launches fullscreen VLC with hardware decoding and MakeMKV libmmbd 4K UHD decryption.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function init(hostApi) {
  hostApi.handle('launch-disc-player', async (_event, payload = {}) => {
    const dev = String(payload.device || '/dev/sr0').trim();
    if (!/^\/dev\/(sr\d+|cdrom|dvd)$/.test(dev)) {
      return { ok: false, message: 'Invalid optical drive path.' };
    }
    const mediaType = ['dvd', 'bluray', 'uhd', 'cd'].includes(payload.mediaType) ? payload.mediaType : 'dvd';
    const useMenus = payload.menus !== false;

    const vlcBin = ['/usr/bin/vlc', '/usr/local/bin/vlc', '/snap/bin/vlc'].find(p => {
      try { return fs.existsSync(p); } catch (e) { return false; }
    });
    if (!vlcBin) {
      return { ok: false, message: 'VLC is not installed. Open Settings (⚙) to install VLC & disc playback libraries.' };
    }

    let mrl = `dvd://${dev}`;
    const vlcArgs = [
      '--fullscreen',
      '--no-video-title-show',
      '--play-and-exit',
      '--qt-minimal-view',
      '--avcodec-hw=any'
    ];
    if (mediaType === 'bluray' || mediaType === 'uhd') {
      mrl = `bluray://${dev}`;
      if (!useMenus) vlcArgs.push('--no-bluray-menu');
    } else if (mediaType === 'cd') {
      mrl = `cdda://${dev}`;
    } else {
      mrl = useMenus ? `dvd://${dev}` : `dvdsimple://${dev}`;
    }
    vlcArgs.push(mrl);

    const extraEnv = {};
    if (mediaType === 'bluray' || mediaType === 'uhd') {
      const mmbdPath = [
        '/snap/makemkv/current/usr/lib/libmmbd.so.0',
        '/usr/lib/libmmbd.so.0',
        '/usr/lib/x86_64-linux-gnu/libmmbd.so.0',
        '/usr/local/lib/libmmbd.so.0'
      ].find(p => {
        try { return fs.existsSync(p); } catch (e) { return false; }
      });
      if (mmbdPath) {
        try {
          const shimDir = path.join(os.homedir(), '.config', 'streaming-device', 'mmbd-shim');
          fs.mkdirSync(shimDir, { recursive: true, mode: 0o755 });
          for (const linkName of ['libaacs.so.0', 'libbdplus.so.0']) {
            const linkPath = path.join(shimDir, linkName);
            try { fs.unlinkSync(linkPath); } catch (e) {}
            fs.symlinkSync(mmbdPath, linkPath);
          }
          const mmbdDir = path.dirname(mmbdPath);
          extraEnv.LD_LIBRARY_PATH = [shimDir, mmbdDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
        } catch (e) {}
      }
    }

    return hostApi.launchFullscreenApp({
      id: 'disc-player',
      bin: vlcBin,
      args: vlcArgs,
      extraEnv,
      logFile: 'disc-player.log',
      meta: { mrl }
    });
  });
}

module.exports = { init };

/**
 * discord-stream/audio-bridge.js (v4.0.0 — Display-Only Edition)
 * Ultra-simple PipeWire/PulseAudio TV audio capture bridge.
 *
 * Because Discord is permanently deafened & Chromium-muted on the TV:
 *   - ZERO Discord audio ever plays out of the TV speakers.
 *   - ZERO virtual null-sinks, ZERO module-loopback, ZERO default-sink switching!
 *   - All TV apps (YouTube, Netflix, Plex, Jellyfin, Chrome, etc.) play natively
 *     to the real hardware HDMI sink untouched.
 *   - This bridge simply exposes `${hwSink}.monitor` as `StreamingDevice_System_Audio`
 *     via a single read-only `module-remap-source` so Discord Go Live streams 100%
 *     of TV audio cleanly with zero echo and zero risk of breaking system sound.
 */
const { execFile } = require('child_process');

const LEGACY_APP_SINK = 'sd_discord_app_sink';
const LEGACY_APP_DESC = 'StreamingDevice_App_Audio';
const SOURCE_NAME = 'sd_discord_sys_audio';
const SOURCE_DESC = 'StreamingDevice_System_Audio';

function runPactl(args, timeout = 3500) {
  return new Promise((resolve) => {
    execFile('pactl', args, { timeout }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').toString().trim(),
        stderr: (stderr || '').toString().trim()
      });
    });
  });
}

class SystemAudioBridge {
  constructor() {
    this.moduleId = '';
    this.hwSink = '';
    this.hwSinkDesc = '';
  }

  async _findHardwareSink() {
    const defRes = await runPactl(['get-default-sink']);
    let candidate = defRes.ok ? defRes.stdout.split('\n')[0].trim() : '';
    if (!candidate || candidate === LEGACY_APP_SINK) {
      const listRes = await runPactl(['list', 'short', 'sinks']);
      if (listRes.ok && listRes.stdout) {
        const rows = listRes.stdout.split('\n').map(l => l.trim().split(/\s+/));
        const hw = rows.find(cols => cols[1] && cols[1] !== LEGACY_APP_SINK);
        if (hw) candidate = hw[1];
      }
    }
    if (!candidate || candidate === LEGACY_APP_SINK) return { name: '', desc: '' };

    let desc = '';
    const sinksRes = await runPactl(['list', 'sinks']);
    if (sinksRes.ok && sinksRes.stdout) {
      const blocks = sinksRes.stdout.split(/^Sink #\d+/m);
      for (const b of blocks) {
        if (b.includes(`Name: ${candidate}`)) {
          const m = b.match(/Description:\s*(.+)/);
          if (m) desc = m[1].trim();
          break;
        }
      }
    }
    return { name: candidate, desc };
  }

  async _cleanupStaleModules() {
    const hw = this.hwSink || (await this._findHardwareSink()).name;
    if (hw && hw !== LEGACY_APP_SINK) {
      await runPactl(['set-default-sink', hw]);
    }

    const res = await runPactl(['list', 'short', 'modules']);
    if (res.ok && res.stdout) {
      for (const line of res.stdout.split('\n')) {
        if (
          line.includes(SOURCE_NAME) ||
          line.includes(SOURCE_DESC) ||
          line.includes(LEGACY_APP_SINK) ||
          line.includes(LEGACY_APP_DESC)
        ) {
          const modId = line.trim().split(/\s+/)[0];
          if (modId && /^\d+$/.test(modId)) {
            await runPactl(['unload-module', modId]);
          }
        }
      }
    }
    this.moduleId = '';
  }

  async ensureReady() {
    if (process.platform !== 'linux') {
      return { ok: false, reason: 'PipeWire audio capture is Linux-only', sourceLabel: '', hwSinkDesc: '' };
    }

    const hw = await this._findHardwareSink();
    if (!hw.name) {
      return { ok: false, reason: 'No hardware TV audio output found', sourceLabel: '', hwSinkDesc: '' };
    }

    // Already active for this hardware sink
    if (this.moduleId && this.hwSink === hw.name) {
      const check = await runPactl(['list', 'short', 'sources']);
      if (check.ok && check.stdout.includes(SOURCE_NAME)) {
        return {
          ok: true,
          sink: hw.name,
          hwSinkDesc: this.hwSinkDesc || hw.desc,
          sourceName: SOURCE_NAME,
          sourceLabel: SOURCE_DESC
        };
      }
    }

    await this._cleanupStaleModules();
    this.hwSink = hw.name;
    this.hwSinkDesc = hw.desc;

    const loadRes = await runPactl([
      'load-module',
      'module-remap-source',
      `master=${hw.name}.monitor`,
      `source_name=${SOURCE_NAME}`,
      `source_properties=device.description=${SOURCE_DESC}`
    ]);

    if (!loadRes.ok || !/^\d+$/.test(loadRes.stdout)) {
      return {
        ok: false,
        reason: loadRes.stderr || 'Failed to expose TV audio monitor source',
        sourceLabel: '',
        hwSinkDesc: hw.desc
      };
    }

    this.moduleId = loadRes.stdout;
    return {
      ok: true,
      sink: hw.name,
      hwSinkDesc: hw.desc,
      sourceName: SOURCE_NAME,
      sourceLabel: SOURCE_DESC
    };
  }

  async teardown() {
    if (process.platform !== 'linux') return;
    if (this.moduleId) {
      await runPactl(['unload-module', this.moduleId]);
      this.moduleId = '';
    }
    await this._cleanupStaleModules();
  }
}

module.exports = { SystemAudioBridge, SOURCE_NAME, SOURCE_DESC };

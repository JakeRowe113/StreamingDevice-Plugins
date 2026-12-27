/**
 * discord-stream/audio-bridge.js
 * PipeWire/PulseAudio system audio bridge for Discord Go Live.
 *
 * Echo-Free Mode (default):
 *   1. Creates a virtual capture sink (`sd_discord_app_sink`) looped directly to
 *      the real TV/hardware sink (`hwSink`) so you hear all apps normally.
 *   2. Exposes `sd_discord_app_sink.monitor` as `StreamingDevice_System_Audio`
 *      for Discord Go Live.
 *   3. Sets `sd_discord_app_sink` as the active default sink while streaming,
 *      while Discord's own voice playback is routed straight to `hwSink` via
 *      HTMLMediaElement.setSinkId() — so you hear everyone in the call on your
 *      TV speakers with ZERO echo back into the stream.
 *   4. On stop/disconnect/crash recovery, immediately restores `hwSink` as default
 *      and unloads all temporary modules.
 *
 * Simple Mode (`echoFree: false`):
 *   Directly exposes `${hwSink}.monitor` as `StreamingDevice_System_Audio`.
 */
const { execFile } = require('child_process');

const APP_SINK_NAME = 'sd_discord_app_sink';
const APP_SINK_DESC = 'StreamingDevice_App_Audio';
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
    this.moduleIds = [];
    this.hwSink = '';
    this.hwSinkDesc = '';
    this.echoFreeActive = false;
  }

  async _findHardwareSink() {
    const defRes = await runPactl(['get-default-sink']);
    let candidate = defRes.ok ? defRes.stdout.split('\n')[0].trim() : '';
    if (!candidate || candidate === APP_SINK_NAME) {
      const listRes = await runPactl(['list', 'short', 'sinks']);
      if (listRes.ok && listRes.stdout) {
        const rows = listRes.stdout.split('\n').map(l => l.trim().split(/\s+/));
        const hw = rows.find(cols => cols[1] && cols[1] !== APP_SINK_NAME);
        if (hw) candidate = hw[1];
      }
    }
    if (!candidate || candidate === APP_SINK_NAME) return { name: '', desc: '' };

    // Grab human-readable description so Chromium's enumerateDevices() can match it for setSinkId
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
    // Restore real hardware sink before unloading virtual sink
    const hw = this.hwSink || (await this._findHardwareSink()).name;
    if (hw && hw !== APP_SINK_NAME) {
      await runPactl(['set-default-sink', hw]);
    }

    const res = await runPactl(['list', 'short', 'modules']);
    if (res.ok && res.stdout) {
      const lines = res.stdout.split('\n');
      for (const line of lines) {
        if (
          line.includes(SOURCE_NAME) ||
          line.includes(SOURCE_DESC) ||
          line.includes(APP_SINK_NAME) ||
          line.includes(APP_SINK_DESC)
        ) {
          const modId = line.trim().split(/\s+/)[0];
          if (modId && /^\d+$/.test(modId)) {
            await runPactl(['unload-module', modId]);
          }
        }
      }
    }
    this.moduleIds = [];
    this.echoFreeActive = false;
  }

  async ensureReady({ echoFree = true } = {}) {
    if (process.platform !== 'linux') {
      return { ok: false, reason: 'PipeWire bridge is Linux-only', sourceLabel: '', hwSinkDesc: '' };
    }

    const hw = await this._findHardwareSink();
    if (!hw.name) {
      return { ok: false, reason: 'No hardware audio sink found', sourceLabel: '', hwSinkDesc: '' };
    }

    // Already active with matching mode & hardware sink
    if (this.moduleIds.length > 0 && this.hwSink === hw.name && this.echoFreeActive === Boolean(echoFree)) {
      const check = await runPactl(['list', 'short', 'sources']);
      if (check.ok && check.stdout.includes(SOURCE_NAME)) {
        return {
          ok: true,
          sink: hw.name,
          hwSinkDesc: this.hwSinkDesc || hw.desc,
          sourceName: SOURCE_NAME,
          sourceLabel: SOURCE_DESC,
          echoFree: this.echoFreeActive
        };
      }
    }

    await this._cleanupStaleModules();
    this.hwSink = hw.name;
    this.hwSinkDesc = hw.desc;

    if (echoFree) {
      const nullRes = await runPactl([
        'load-module',
        'module-null-sink',
        `sink_name=${APP_SINK_NAME}`,
        `sink_properties=device.description=${APP_SINK_DESC}`
      ]);
      if (nullRes.ok && /^\d+$/.test(nullRes.stdout)) {
        this.moduleIds.push(nullRes.stdout);

        const loopRes = await runPactl([
          'load-module',
          'module-loopback',
          `source=${APP_SINK_NAME}.monitor`,
          `sink=${hw.name}`,
          'latency_msec=20'
        ]);
        if (loopRes.ok && /^\d+$/.test(loopRes.stdout)) {
          this.moduleIds.push(loopRes.stdout);
        }

        const remapRes = await runPactl([
          'load-module',
          'module-remap-source',
          `master=${APP_SINK_NAME}.monitor`,
          `source_name=${SOURCE_NAME}`,
          `source_properties=device.description=${SOURCE_DESC}`
        ]);
        if (remapRes.ok && /^\d+$/.test(remapRes.stdout)) {
          this.moduleIds.push(remapRes.stdout);
          await runPactl(['set-default-sink', APP_SINK_NAME]);
          this.echoFreeActive = true;
          return {
            ok: true,
            sink: hw.name,
            hwSinkDesc: hw.desc,
            sourceName: SOURCE_NAME,
            sourceLabel: SOURCE_DESC,
            echoFree: true
          };
        }
      }
      // If echo-free setup failed, clean up and fall back to simple monitor mode
      await this._cleanupStaleModules();
    }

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
        reason: loadRes.stderr || 'Failed to load PipeWire module-remap-source',
        sourceLabel: '',
        hwSinkDesc: hw.desc
      };
    }

    this.moduleIds.push(loadRes.stdout);
    this.echoFreeActive = false;
    return {
      ok: true,
      sink: hw.name,
      hwSinkDesc: hw.desc,
      sourceName: SOURCE_NAME,
      sourceLabel: SOURCE_DESC,
      echoFree: false
    };
  }

  async teardown() {
    if (process.platform !== 'linux') return;
    if (this.hwSink && this.hwSink !== APP_SINK_NAME) {
      await runPactl(['set-default-sink', this.hwSink]);
    }
    for (const id of this.moduleIds.slice().reverse()) {
      await runPactl(['unload-module', id]);
    }
    this.moduleIds = [];
    await this._cleanupStaleModules();
  }
}

module.exports = { SystemAudioBridge, SOURCE_NAME, SOURCE_DESC, APP_SINK_NAME };

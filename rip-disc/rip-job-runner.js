/**
 * rip-job-runner.js
 * Persistent background MakeMKV + HandBrakeCLI rip pipeline for StreamingDevice-Host.
 * Lives in the Electron main process so ripping continues uninterrupted if the user
 * navigates away from the RipDisc plugin page (e.g. to Home or another streaming app).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const EventEmitter = require('events');

const ROOT_LIBEXEC_DIR = '/usr/local/libexec/streaming-device';
const PENDING_FILE = path.join(os.homedir(), '.config', 'streaming-device', 'rip-pending-transfer.json');
const FAILED_JOB_FILE = path.join(os.homedir(), '.config', 'streaming-device', 'rip-failed-job.json');
const JOB_MANIFEST_NAME = 'rip-job.json';
const LOGS_DIR = path.join(os.homedir(), '.config', 'streaming-device', 'logs', 'rip-disc');
const MAX_SAVED_LOGS = 30;

function resolveRipHelperPath() {
  const candidates = [
    path.join(ROOT_LIBEXEC_DIR, 'rip-disc-helper.sh'),
    path.join(os.homedir(), '.config', 'streaming-device', 'plugins', 'rip-disc', 'rip-disc-helper.sh')
  ];
  return candidates.find(p => {
    try { return fs.existsSync(p); } catch (e) { return false; }
  }) || null;
}

function findLinuxOpticalDev() {
  try {
    const srDevs = fs.readdirSync('/dev')
      .filter(n => /^sr\d+$/.test(n))
      .sort((a, b) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10))
      .map(n => `/dev/${n}`);
    for (const d of [...srDevs, '/dev/cdrom', '/dev/dvd']) {
      try { if (fs.existsSync(d)) return d; } catch (e) {}
    }
  } catch (e) {}
  return null;
}

function runCmd(bin, args, timeout = 6000) {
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

async function whichBin(candidates) {
  for (const c of candidates) {
    const res = await runCmd('which', [c], 2000);
    if (res.ok && res.stdout.trim()) return res.stdout.trim().split('\n')[0].trim();
  }
  return null;
}

async function moveFileSafe(src, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, path.basename(src));
  try {
    fs.renameSync(src, dest);
    return dest;
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      await fs.promises.copyFile(src, dest);
      await fs.promises.unlink(src);
      return dest;
    }
    throw err;
  }
}

function getTempDirStats(dir) {
  let count = 0;
  let bytes = 0;
  try {
    if (dir && fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) {
            count++;
            bytes += st.size;
          }
        } catch (e) {}
      }
    }
  } catch (e) {}
  return { count, bytes };
}

function createJobTempDir(baseTempDir) {
  const id = `rip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = path.join(baseTempDir, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanTempDir(dir) {
  let removed = 0;
  let freedBytes = 0;
  try {
    if (!dir || !fs.existsSync(dir)) return { removed, freedBytes };
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.unlinkSync(full);
          removed++;
          freedBytes += st.size;
        }
      } catch (e) {}
    }
    if (/^rip-\d+-[a-z0-9]+$/i.test(path.basename(dir))) {
      try { fs.rmdirSync(dir); } catch (e) {}
    }
  } catch (e) {}
  return { removed, freedBytes };
}

function titleCaseSimple(str) {
  const small = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'nor', 'of', 'on', 'or', 'per', 'the', 'to', 'vs']);
  return String(str || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i, arr) => (i > 0 && i < arr.length - 1 && small.has(w.toLowerCase()))
      ? w.toLowerCase()
      : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function inspectJobTempDir(dir) {
  try {
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
    const entries = fs.readdirSync(dir);
    const mkvs = entries
      .filter(f => f.toLowerCase().endsWith('.mkv'))
      .map(f => {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) return null;
          return { name: f, full, size: st.size, mtimeMs: st.mtimeMs };
        } catch (e) { return null; }
      })
      .filter(Boolean);
    if (mkvs.length === 0) return null;

    const totalSizeBytes = mkvs.reduce((s, f) => s + f.size, 0);
    const manifestPath = path.join(dir, JOB_MANIFEST_NAME);
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (parsed && (parsed.mode === 'movie' || parsed.mode === 'tv')) {
          if (parsed.mode === 'movie') {
            let mainFile = parsed.mainFile && fs.existsSync(parsed.mainFile) ? parsed.mainFile : '';
            if (!mainFile) {
              const sorted = mkvs.slice().sort((a, b) => b.size - a.size);
              mainFile = sorted[0].full;
            }
            const partialFiles = [];
            if (parsed.outFile && parsed.outFile !== mainFile && fs.existsSync(parsed.outFile)) {
              partialFiles.push(parsed.outFile);
            }
            return Object.assign({}, parsed, {
              id: path.basename(dir),
              tempDir: dir,
              hasManifest: true,
              mainFile,
              partialFiles,
              totalSizeBytes,
              fileCount: mkvs.length
            });
          }
          const rem = Array.isArray(parsed.remainingFiles)
            ? parsed.remainingFiles.filter(f => fs.existsSync(f))
            : [];
          if (rem.length > 0) {
            return Object.assign({}, parsed, {
              id: path.basename(dir),
              tempDir: dir,
              hasManifest: true,
              remainingFiles: rem,
              totalSizeBytes,
              fileCount: rem.length
            });
          }
        }
      } catch (e) {}
    }

    const bySize = mkvs.slice().sort((a, b) => b.size - a.size);
    const newestMtime = Math.max(...mkvs.map(f => f.mtimeMs));
    const movieOutMatch = bySize.find(f => /^(.+?)\s+(\d{4})\s*-\s*(2160p|1080p|480p)\.mkv$/i.test(f.name));
    if (movieOutMatch) {
      const m = movieOutMatch.name.match(/^(.+?)\s+(\d{4})\s*-\s*(2160p|1080p|480p)\.mkv$/i);
      const movie = titleCaseSimple(m[1]);
      const year = m[2];
      const q = m[3].toLowerCase();
      const format = q === '2160p' ? 'u' : (q === '480p' ? 'd' : 'b');
      const source = bySize.find(f => f.full !== movieOutMatch.full) || movieOutMatch;
      const partialFiles = source.full !== movieOutMatch.full ? [movieOutMatch.full] : [];
      const fmtLabel = format === 'u' ? '4K UHD' : (format === 'b' ? 'Blu-Ray' : 'DVD');
      return {
        id: path.basename(dir),
        tempDir: dir,
        hasManifest: false,
        mode: 'movie',
        movie,
        year,
        format,
        mainFile: source.full,
        outFile: movieOutMatch.full,
        partialFiles,
        summary: `${movie} (${year}) • ${fmtLabel}`,
        totalSizeBytes,
        fileCount: mkvs.length,
        error: 'Interrupted before completion',
        savedAt: new Date(newestMtime).toISOString()
      };
    }

    const tvOutMatch = bySize.find(f => /^(.+?)\s*-\s*S(\d+)E(\d+)\.mkv$/i.test(f.name));
    if (tvOutMatch) {
      const m = tvOutMatch.name.match(/^(.+?)\s*-\s*S(\d+)E(\d+)\.mkv$/i);
      const show = m[1].trim();
      const season = parseInt(m[2], 10) || 1;
      const epNum = parseInt(m[3], 10) || 1;
      const sources = mkvs.filter(f => f.full !== tvOutMatch.full).sort((a, b) => a.name.localeCompare(b.name)).map(f => f.full);
      const remainingFiles = sources.length > 0 ? sources : [tvOutMatch.full];
      const partialFiles = sources.length > 0 ? [tvOutMatch.full] : [];
      return {
        id: path.basename(dir),
        tempDir: dir,
        hasManifest: false,
        mode: 'tv',
        show,
        season,
        epNum,
        startEp: epNum,
        remainingFiles,
        partialFiles,
        summary: `${show} • Season ${season} (${remainingFiles.length} track${remainingFiles.length === 1 ? '' : 's'})`,
        totalSizeBytes,
        fileCount: remainingFiles.length,
        error: 'Interrupted before completion',
        savedAt: new Date(newestMtime).toISOString()
      };
    }

    const main = bySize[0];
    const baseClean = main.name.replace(/\.mkv$/i, '').replace(/_t\d+$/i, '').replace(/[._-]+/g, ' ').trim();
    const movie = titleCaseSimple(baseClean || path.basename(dir));
    return {
      id: path.basename(dir),
      tempDir: dir,
      hasManifest: false,
      needsYear: true,
      mode: 'movie',
      movie,
      year: '',
      format: main.size > 35e9 ? 'u' : (main.size > 10e9 ? 'b' : 'd'),
      mainFile: main.full,
      partialFiles: [],
      summary: `${movie} (${main.name})`,
      totalSizeBytes,
      fileCount: mkvs.length,
      error: 'Extracted MKV found in temp folder',
      savedAt: new Date(newestMtime).toISOString()
    };
  } catch (e) {
    return null;
  }
}

class RipJobRunner extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.preExtractProc = null;
    this.preExtractCancelled = false;
    this.preExtractPromise = null;
    this.promotedPreExtract = false;
    this.cancelled = false;
    this.lastEmitAt = 0;
    this.queuedPayloads = [];
    this.activePreExtractId = '';
    this.currentLogFile = '';
    this.state = {
      active: false,
      discEjected: false,
      driveAvailable: false,
      done: false,
      success: false,
      mode: '',
      stepEyebrow: '',
      stepTitle: '',
      pct: 0,
      doneTitle: '',
      doneSub: '',
      logs: [],
      lastLogFile: '',
      pendingTransfer: null,
      failedJob: null,
      queuedJob: null,
      queuedJobs: [],
      lastTempDir: '',
      tempFileCount: 0,
      tempSizeBytes: 0
    };
    this._loadPendingTransfer();
    this._loadFailedJob();
  }

  _loadPendingTransfer() {
    try {
      if (!fs.existsSync(PENDING_FILE)) return;
      const parsed = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
      if (!parsed || !Array.isArray(parsed.files)) return;
      const existing = parsed.files.filter(f => {
        try { return fs.existsSync(f) && fs.statSync(f).isFile(); } catch (e) { return false; }
      });
      if (existing.length === 0) {
        try { fs.unlinkSync(PENDING_FILE); } catch (e) {}
        return;
      }
      parsed.files = existing;
      this.state.pendingTransfer = parsed;
    } catch (e) {}
  }

  _savePendingTransfer(pending) {
    this.state.pendingTransfer = pending || null;
    try {
      if (pending) {
        fs.mkdirSync(path.dirname(PENDING_FILE), { recursive: true, mode: 0o700 });
        fs.writeFileSync(PENDING_FILE, JSON.stringify(pending, null, 2), { mode: 0o600 });
      } else if (fs.existsSync(PENDING_FILE)) {
        fs.unlinkSync(PENDING_FILE);
      }
    } catch (e) {}
  }

  discardPendingTransfer(cleanTemp = false) {
    if (this.state.active) return { ok: false, message: 'A rip is currently active.' };
    const p = this.state.pendingTransfer;
    let stats = { removed: 0, freedBytes: 0 };
    if (cleanTemp && p && p.tempDir) {
      stats = cleanTempDir(p.tempDir);
    }
    this._savePendingTransfer(null);
    this.state.done = false;
    this._refreshTempStats();
    this._emitState(true);
    return { ok: true, removed: stats.removed, freedBytes: stats.freedBytes, state: this.getState() };
  }

  _loadFailedJob() {
    try {
      if (!fs.existsSync(FAILED_JOB_FILE)) {
        this.state.failedJob = null;
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(FAILED_JOB_FILE, 'utf8'));
      if (!parsed || !parsed.tempDir || !fs.existsSync(parsed.tempDir)) {
        try { fs.unlinkSync(FAILED_JOB_FILE); } catch (e) {}
        this.state.failedJob = null;
        return;
      }
      const inspected = inspectJobTempDir(parsed.tempDir);
      if (!inspected) {
        try { fs.unlinkSync(FAILED_JOB_FILE); } catch (e) {}
        this.state.failedJob = null;
        return;
      }
      this.state.failedJob = Object.assign({}, inspected, {
        error: parsed.error || inspected.error || ''
      });
    } catch (e) {
      this.state.failedJob = null;
    }
  }

  _saveFailedJob(job) {
    this.state.failedJob = job || null;
    try {
      if (job) {
        fs.mkdirSync(path.dirname(FAILED_JOB_FILE), { recursive: true, mode: 0o700 });
        fs.writeFileSync(FAILED_JOB_FILE, JSON.stringify(job, null, 2), { mode: 0o600 });
        if (job.tempDir && fs.existsSync(job.tempDir)) {
          fs.writeFileSync(path.join(job.tempDir, JOB_MANIFEST_NAME), JSON.stringify(job, null, 2), { mode: 0o600 });
        }
      } else if (fs.existsSync(FAILED_JOB_FILE)) {
        fs.unlinkSync(FAILED_JOB_FILE);
      }
    } catch (e) {}
  }

  scanRecoverableJobs(baseTempDirs = []) {
    this._loadFailedJob();
    const seen = new Set();
    const jobs = [];
    const activeDirs = new Set();
    if (this.state.active && this.state.lastTempDir) activeDirs.add(path.resolve(this.state.lastTempDir));
    for (const q of this.queuedPayloads) {
      if (q && q._jobTempDir) activeDirs.add(path.resolve(q._jobTempDir));
    }
    if (this.state.pendingTransfer && this.state.pendingTransfer.tempDir) {
      activeDirs.add(path.resolve(this.state.pendingTransfer.tempDir));
    }

    const addDir = (dir) => {
      if (!dir) return;
      const resolved = path.resolve(dir);
      if (seen.has(resolved) || activeDirs.has(resolved)) return;
      const info = inspectJobTempDir(resolved);
      if (info) {
        seen.add(resolved);
        jobs.push(info);
      }
    };

    if (this.state.failedJob && this.state.failedJob.tempDir) {
      addDir(this.state.failedJob.tempDir);
    }

    const bases = Array.isArray(baseTempDirs) ? baseTempDirs.slice() : [];
    if (this.state.lastTempDir) {
      const parent = path.dirname(this.state.lastTempDir);
      if (parent && !bases.includes(parent)) bases.push(parent);
    }

    for (const base of bases) {
      try {
        if (!base || !fs.existsSync(base) || !fs.statSync(base).isDirectory()) continue;
        for (const name of fs.readdirSync(base)) {
          if (!/^rip-\d+-[a-z0-9]+$/i.test(name)) continue;
          addDir(path.join(base, name));
        }
      } catch (e) {}
    }

    jobs.sort((a, b) => new Date(b.savedAt || 0).getTime() - new Date(a.savedAt || 0).getTime());
    return { ok: true, jobs };
  }

  discardFailedJob(opts = {}) {
    if (this.state.active) return { ok: false, message: 'A rip is currently active.' };
    const cleanTemp = Boolean(opts && opts.cleanTemp);
    const targetDir = (opts && opts.tempDir) || (this.state.failedJob && this.state.failedJob.tempDir) || '';
    let stats = { removed: 0, freedBytes: 0 };
    if (cleanTemp && targetDir) {
      stats = cleanTempDir(targetDir);
    } else if (targetDir) {
      try {
        const mf = path.join(targetDir, JOB_MANIFEST_NAME);
        if (fs.existsSync(mf)) fs.unlinkSync(mf);
      } catch (e) {}
    }
    if (!opts.tempDir || (this.state.failedJob && path.resolve(this.state.failedJob.tempDir) === path.resolve(targetDir))) {
      this._saveFailedJob(null);
      this.state.done = false;
    }
    this._refreshTempStats();
    this._emitState(true);
    return { ok: true, removed: stats.removed, freedBytes: stats.freedBytes, state: this.getState() };
  }

  async recoverFailedJob(opts = {}) {
    if (this.state.active) {
      return { ok: false, message: 'A disc rip is already running.' };
    }
    this._loadFailedJob();

    let job = null;
    if (opts && opts.tempDir) {
      const target = path.resolve(opts.tempDir);
      if (this.state.failedJob && path.resolve(this.state.failedJob.tempDir) === target) {
        job = this.state.failedJob;
      } else {
        job = inspectJobTempDir(target);
      }
    } else {
      job = this.state.failedJob;
    }

    if (!job || !job.tempDir || !fs.existsSync(job.tempDir)) {
      return { ok: false, message: 'No recoverable failed rip found.' };
    }

    if (Array.isArray(job.partialFiles)) {
      for (const pf of job.partialFiles) {
        try {
          if (pf && pf !== job.mainFile && fs.existsSync(pf)) fs.unlinkSync(pf);
        } catch (e) {}
      }
    }

    const mode = opts.mode || job.mode || 'movie';
    const uhdMode = opts.uhdMode || job.uhdMode || 'encode';
    const hwAccel = opts.hwAccel || job.hwAccel || 'auto';

    if (mode === 'movie') {
      const movie = String((opts.movie !== undefined ? opts.movie : job.movie) || '').trim();
      const year = String((opts.year !== undefined ? opts.year : job.year) || '').trim();
      const format = opts.format || job.format || 'b';
      const movieLib = String(opts.movieLib || job.movieLib || '').trim();
      const mainFile = job.mainFile && fs.existsSync(job.mainFile) ? job.mainFile : '';
      if (!mainFile) return { ok: false, message: 'Extracted movie MKV file is missing.' };
      if (!movie || !year) return { ok: false, message: 'Missing movie title or release year for recovery.' };
      if (!movieLib) return { ok: false, message: 'Missing Movies library path.' };

      const mainSize = (() => { try { return fs.statSync(mainFile).size; } catch (e) { return 0; } })();
      const payload = {
        mode: 'movie',
        movie,
        year,
        format,
        uhdMode,
        hwAccel,
        tempDir: path.dirname(job.tempDir),
        movieLib,
        _recovered: true,
        _preExtracted: {
          ok: true,
          jobTempDir: job.tempDir,
          mainFile,
          mainName: path.basename(mainFile),
          mainSize
        }
      };
      return await this.start(payload);
    }

    const show = String((opts.show !== undefined ? opts.show : job.show) || '').trim();
    const season = parseInt(opts.season !== undefined ? opts.season : job.season, 10) || 1;
    const startEp = parseInt(opts.startEp !== undefined ? opts.startEp : (job.epNum || job.startEp), 10) || 1;
    const tvLib = String(opts.tvLib || job.tvLib || '').trim();
    const remainingFiles = (Array.isArray(job.remainingFiles) ? job.remainingFiles : [])
      .filter(f => fs.existsSync(f));
    if (remainingFiles.length === 0) {
      return { ok: false, message: 'No remaining extracted TV episode MKV files found.' };
    }
    if (!show) return { ok: false, message: 'Missing TV show name for recovery.' };
    if (!tvLib) return { ok: false, message: 'Missing TV Shows library path.' };

    const payload = {
      mode: 'tv',
      show,
      season,
      startEp,
      tvFilter: job.tvFilter || '3',
      uhdMode,
      hwAccel,
      tempDir: path.dirname(job.tempDir),
      tvLib,
      _recovered: true,
      _preExtracted: {
        ok: true,
        jobTempDir: job.tempDir,
        mkvFiles: remainingFiles
      }
    };
    return await this.start(payload);
  }

  _refreshTempStats(dirOverride = '') {
    const dir = dirOverride || this.state.lastTempDir || (this.state.pendingTransfer && this.state.pendingTransfer.tempDir) || '';
    this.state.lastTempDir = dir;
    const stats = getTempDirStats(dir);
    this.state.tempFileCount = stats.count;
    this.state.tempSizeBytes = stats.bytes;
  }

  cleanLastTempDir() {
    if (this.state.active) return { ok: false, message: 'Cannot clean temp files while a rip is active.' };
    const dir = this.state.lastTempDir || (this.state.pendingTransfer && this.state.pendingTransfer.tempDir) || (this.state.failedJob && this.state.failedJob.tempDir) || '';
    if (!dir) return { ok: false, message: 'No temp directory recorded.' };
    const res = cleanTempDir(dir);
    if (this.state.pendingTransfer && this.state.pendingTransfer.tempDir === dir) {
      this._savePendingTransfer(null);
    }
    if (this.state.failedJob && this.state.failedJob.tempDir === dir) {
      this._saveFailedJob(null);
    }
    this._refreshTempStats(dir);
    this._log(`✓ Cleaned ${res.removed} temp file(s) from ${dir}`);
    this._emitState(true);
    return { ok: true, removed: res.removed, freedBytes: res.freedBytes, state: this.getState() };
  }

  async retryPendingTransfer(opts = {}) {
    if (this.state.active) return { ok: false, message: 'A rip is already running.' };
    this._loadPendingTransfer();
    const pending = this.state.pendingTransfer;
    if (!pending || !Array.isArray(pending.files) || pending.files.length === 0) {
      return { ok: false, message: 'No pending rip files found to transfer.' };
    }

    let destDir = pending.destDir;
    if (pending.mode === 'movie' && opts.movieLib && pending.subPath) {
      destDir = path.join(String(opts.movieLib).trim(), pending.subPath);
    } else if (pending.mode === 'tv' && opts.tvLib && pending.subPath) {
      destDir = path.join(String(opts.tvLib).trim(), pending.subPath);
    }

    this.cancelled = false;
    this.state.active = true;
    this.state.done = false;
    this.state.success = false;
    this.state.stepEyebrow = 'Retrying Transfer';
    this.state.stepTitle = `Moving ${pending.files.length} file${pending.files.length === 1 ? '' : 's'} to ${destDir}`;
    this.state.pct = 80;
    this._log(`Retrying transfer to ${destDir}...`);
    this._emitState(true);

    try {
      const remaining = [];
      for (let i = 0; i < pending.files.length; i++) {
        const src = pending.files[i];
        if (!fs.existsSync(src)) continue;
        this._setProgress('Retrying Transfer', `Moving ${path.basename(src)}`, 80 + ((i + 1) / pending.files.length) * 18, true);
        try {
          await this._moveToLibrary(src, destDir);
          this._log(`✓ Moved ${path.basename(src)} → ${destDir}`);
        } catch (err) {
          remaining.push(...pending.files.slice(i));
          throw err;
        }
      }

      if (pending.tempDir) cleanTempDir(pending.tempDir);
      this._savePendingTransfer(null);
      this.state.active = false;
      this.state.done = true;
      this.state.success = true;
      this.state.pct = 100;
      this.state.doneTitle = 'Transfer Complete';
      this.state.doneSub = `${pending.summary || path.basename(pending.files[0])} → ${destDir}`;
      this._emitState(true);
      return { ok: true, state: this.getState() };
    } catch (err) {
      this._log(`✗ Retry failed: ${err.message}`);
      this._savePendingTransfer(Object.assign({}, pending, { destDir, error: err.message }));
      this.state.active = false;
      this.state.done = true;
      this.state.success = false;
      this.state.doneTitle = 'Transfer Still Failed';
      this.state.doneSub = err.message || 'Could not write to SMB share.';
      this._emitState(true);
      return { ok: false, message: err.message, state: this.getState() };
    }
  }

  _syncQueueMeta() {
    const busy = Boolean(this.activePreExtractId || this.state.queuedJobs.some(q => q.status === 'reading' || q.status === 'ejecting'));
    this.state.queuedJob = this.state.queuedJobs.find(q => q.status === 'reading' || q.status === 'ejecting') || this.state.queuedJobs[0] || null;
    this.state.driveAvailable = Boolean(this.state.active && this.state.discEjected && !busy);
  }

  getState() {
    this._syncQueueMeta();
    return Object.assign({}, this.state, {
      failedJob: this.state.active ? null : this.state.failedJob,
      logs: this.state.logs.slice(),
      queuedJobs: this.state.queuedJobs.map(q => Object.assign({}, q))
    });
  }

  _emitState(force = false) {
    const now = Date.now();
    if (!force && (now - this.lastEmitAt) < 120) return;
    this.lastEmitAt = now;
    this.emit('state', this.getState());
  }

  _log(line) {
    if (!line) return;
    this.state.logs.push(line);
    if (this.state.logs.length > 260) {
      this.state.logs = this.state.logs.slice(-260);
    }
    this._appendLogFile(line);
    this._emitState(true);
  }

  _startLogFile(payload = {}) {
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
      const mode = payload.mode === 'tv' ? 'tv' : 'movie';
      const rawLabel = mode === 'movie'
        ? `${payload.movie || 'Movie'}_${payload.year || ''}`
        : `${payload.show || 'TV'}_S${payload.season || 1}`;
      const safeLabel = String(rawLabel).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'rip';
      const filePath = path.join(LOGS_DIR, `${stamp}_${safeLabel}.log`);
      const header = [
        `=== RipDisc Log — ${now.toISOString()} ===`,
        `Mode: ${mode} | Label: ${rawLabel}`,
        `Format: ${payload.format || 'auto'} | UHD Mode: ${payload.uhdMode || 'encode'} | HW Accel: ${payload.hwAccel || 'auto'}`,
        `Temp Base: ${payload.tempDir || '(none)'} | Library: ${mode === 'movie' ? (payload.movieLib || '') : (payload.tvLib || '')}`,
        `Pre-extracted: ${Boolean(payload._preExtracted && payload._preExtracted.ok)}`,
        '==================================================',
        ''
      ].join('\n');
      fs.writeFileSync(filePath, header, 'utf8');
      this.currentLogFile = filePath;
      this.state.lastLogFile = filePath;
      this._pruneOldLogs();
    } catch (e) {
      this.currentLogFile = '';
    }
  }

  _appendLogFile(line) {
    if (!line || !this.currentLogFile) return;
    try {
      const ts = new Date().toTimeString().slice(0, 8);
      fs.appendFileSync(this.currentLogFile, `[${ts}] ${line}\n`, 'utf8');
    } catch (e) {}
  }

  _pruneOldLogs() {
    try {
      const files = fs.readdirSync(LOGS_DIR)
        .filter(f => f.endsWith('.log'))
        .map(f => {
          const full = path.join(LOGS_DIR, f);
          const st = fs.statSync(full);
          return { name: f, full, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = MAX_SAVED_LOGS; i < files.length; i++) {
        try { fs.unlinkSync(files[i].full); } catch (e) {}
      }
    } catch (e) {}
  }

  getLogsDir() {
    try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch (e) {}
    return LOGS_DIR;
  }

  listLogs() {
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      const logs = fs.readdirSync(LOGS_DIR)
        .filter(f => f.endsWith('.log'))
        .map(f => {
          const full = path.join(LOGS_DIR, f);
          const st = fs.statSync(full);
          return { name: f, path: full, size: st.size, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_SAVED_LOGS);
      return { ok: true, logsDir: LOGS_DIR, logs };
    } catch (err) {
      return { ok: false, logsDir: LOGS_DIR, logs: [], message: err.message };
    }
  }

  readLog(filename) {
    try {
      const safeName = path.basename(String(filename || ''));
      if (!safeName || !safeName.endsWith('.log')) {
        return { ok: false, message: 'Invalid log filename.' };
      }
      const full = path.join(LOGS_DIR, safeName);
      if (!fs.existsSync(full)) {
        return { ok: false, message: 'Log file not found.' };
      }
      const content = fs.readFileSync(full, 'utf8');
      return { ok: true, name: safeName, path: full, content };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }

  _setProgress(eyebrow, title, pct, force = false) {
    if (eyebrow) this.state.stepEyebrow = eyebrow;
    if (title) this.state.stepTitle = title;
    if (typeof pct === 'number' && Number.isFinite(pct)) {
      this.state.pct = Math.max(0, Math.min(100, pct));
    }
    this._emitState(force);
  }

  _killProcessTree(child, opts = {}) {
    if (!child || !child.pid) return;
    const pid = child.pid;
    const sweepNames = Array.isArray(opts.sweepNames) ? opts.sweepNames : [];
    const send = (sig) => {
      try { process.kill(-pid, sig); } catch (e) {
        try { child.kill(sig); } catch (e2) {}
      }
    };
    send('SIGTERM');

    // Note: Snap's AppArmor profile (snap.makemkv.makemkvcon) denies signals from
    // Electron's custom AppArmor profile (streaming-device-electron). Always invoke
    // the privileged helper (which runs unconfined) to guarantee Snap makemkvcon dies.
    const helper = resolveRipHelperPath();
    const user = (() => { try { return os.userInfo().username; } catch (e) { return 'kiosk'; } })();
    const escalate = () => {
      if (child.exitCode === null) {
        send('SIGKILL');
      }
      if (helper && sweepNames.length > 0) {
        const helperAction = sweepNames.includes('HandBrakeCLI') ? 'kill-rippers' : 'kill-makemkv';
        runCmd('sudo', ['-n', helper, helperAction, user], 3000).catch(() => {});
      }
      const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
      if (uid && sweepNames.length > 0) {
        for (const name of sweepNames) {
          runCmd('pkill', ['-9', '-u', uid, '-x', name], 2000).catch(() => {});
        }
      }
    };

    const timer = setTimeout(escalate, 400);
    if (typeof timer.unref === 'function') timer.unref();
  }

  async _cleanupStaleRippers() {
    const helper = resolveRipHelperPath();
    const user = (() => { try { return os.userInfo().username; } catch (e) { return 'kiosk'; } })();
    const tasks = [];
    if (helper) {
      tasks.push(runCmd('sudo', ['-n', helper, 'kill-rippers', user], 3000));
    }
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    if (uid) {
      tasks.push(
        runCmd('pkill', ['-9', '-u', uid, '-x', 'makemkvcon'], 2000),
        runCmd('pkill', ['-9', '-u', uid, '-x', 'mmccextr'], 2000),
        runCmd('pkill', ['-9', '-u', uid, '-x', 'HandBrakeCLI'], 2000)
      );
    }
    await Promise.all(tasks);
  }

  _spawnTracked(bin, args, onLine) {
    return new Promise((resolve) => {
      if (this.cancelled) {
        resolve({ ok: false, code: -1, cancelled: true });
        return;
      }
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      this.proc = child;

      let bufOut = '';
      let bufErr = '';
      const pump = (chunk, isErr) => {
        const text = chunk.toString('utf8');
        if (isErr) bufErr += text;
        else bufOut += text;
        const lines = (isErr ? bufErr : bufOut).split(/[\r\n]+/);
        const rem = lines.pop() || '';
        if (isErr) bufErr = rem;
        else bufOut = rem;
        lines.forEach((line) => {
          const clean = line.trim();
          if (clean && typeof onLine === 'function') onLine(clean);
        });
      };

      child.stdout.on('data', d => pump(d, false));
      child.stderr.on('data', d => pump(d, true));
      child.on('error', (err) => {
        this._log(`Error launching ${bin}: ${err.message}`);
        resolve({ ok: false, code: -1, error: err.message });
      });
      child.on('close', (code, signal) => {
        if (this.proc === child) this.proc = null;
        resolve({ ok: code === 0 && !this.cancelled, code, signal, cancelled: this.cancelled });
      });
    });
  }

  async _moveToLibrary(src, destDir) {
    try {
      return await moveFileSafe(src, destDir);
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        const helper = resolveRipHelperPath();
        if (helper) {
          this._log('Elevated helper fallback for library destination...');
          const res = await runCmd('sudo', ['-n', helper, 'move-to-library', src, destDir], 120000);
          if (res.ok) {
            return path.join(destDir, path.basename(src));
          }
          throw new Error(`Permission denied writing to ${destDir}. (${res.stderr.trim() || 'Re-run install.sh to authorize rip-disc-helper.sh, or mount share with dir_mode=0777.'})`);
        }
        throw new Error(`Permission denied writing to ${destDir}. Mount the share with dir_mode=0777 or re-run install.sh to install rip-disc-helper.sh.`);
      }
      throw err;
    }
  }

  async _ejectDisc() {
    // Allow optical drive handle to settle after MakeMKV exits
    await new Promise(r => setTimeout(r, 800));
    const dev = findLinuxOpticalDev() || '/dev/sr0';

    await runCmd('udisksctl', ['unmount', '--no-user-interaction', '-b', dev], 3000);
    await runCmd('eject', ['-i', 'off', dev], 3000);
    let res = await runCmd('eject', [dev], 6000);
    if (!res.ok) res = await runCmd('eject', ['/dev/cdrom'], 6000);
    if (!res.ok) res = await runCmd('eject', [], 6000);
    if (!res.ok) {
      const helper = resolveRipHelperPath();
      if (helper) {
        res = await runCmd('sudo', ['-n', helper, 'eject-disc'], 8000);
      }
    }
    this._log(res.ok ? '✓ Disc ejected' : `! Could not eject disc automatically (${(res.stderr || '').trim() || 'drive busy/permission'})`);
  }

  async _probeDurationMin(ffprobeBin, filepath) {
    if (!ffprobeBin) return null;
    const res = await runCmd(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filepath
    ], 6000);
    if (!res.ok) return null;
    const secs = parseFloat(res.stdout.trim());
    return Number.isFinite(secs) && secs > 0 ? secs / 60 : null;
  }

  async _probeVideoHeight(ffprobeBin, filepath) {
    if (!ffprobeBin) return null;
    const res = await runCmd(ffprobeBin, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=height',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filepath
    ], 6000);
    if (!res.ok) return null;
    const h = parseInt(res.stdout.trim(), 10);
    return Number.isFinite(h) && h > 0 ? h : null;
  }

  async detectHardwareProfile(handbrakeBin = null) {
    const hb = handbrakeBin || await whichBin(['HandBrakeCLI']);
    let hasNvidiaDev = false;
    let hasDriRender = false;
    try { hasNvidiaDev = fs.existsSync('/dev/nvidia0'); } catch (e) {}
    try { hasDriRender = fs.existsSync('/dev/dri/renderD128'); } catch (e) {}

    let gpuNames = [];
    const lspciRes = await runCmd('lspci', [], 3000);
    if (lspciRes.ok && lspciRes.stdout) {
      gpuNames = lspciRes.stdout.split('\n')
        .filter(l => /VGA|3D|Display/i.test(l))
        .map(l => l.replace(/^[^:]+:\s*[^:]+:\s*/, '').replace(/\(rev [^)]+\)/i, '').trim())
        .filter(Boolean);
    }
    const hasIntelGpu = gpuNames.some(g => /Intel/i.test(g));
    const hasAmdGpu = gpuNames.some(g => /AMD|ATI|Radeon/i.test(g));
    const hasNvidiaGpu = hasNvidiaDev || gpuNames.some(g => /NVIDIA/i.test(g));

    let supported = '';
    if (hb) {
      const helpRes = await runCmd(hb, ['--help'], 4000);
      supported = `${helpRes.stdout || ''}\n${helpRes.stderr || ''}`;
    }
    const hasEnc = (name) => new RegExp(`\\b${name}\\b`).test(supported);

    let vendor = 'cpu';
    let label = 'CPU Software';
    let gpuName = gpuNames[0] || '';
    let enc4k = 'x265_10bit';
    let encHd = 'x264';

    if (hasNvidiaDev && (hasEnc('nvenc_h265_10bit') || hasEnc('nvenc_h264'))) {
      vendor = 'nvidia';
      label = 'NVIDIA NVENC';
      gpuName = gpuNames.find(g => /NVIDIA/i.test(g)) || 'NVIDIA GPU';
      enc4k = hasEnc('nvenc_h265_10bit') ? 'nvenc_h265_10bit' : (hasEnc('nvenc_h265') ? 'nvenc_h265' : 'x265_10bit');
      encHd = hasEnc('nvenc_h264') ? 'nvenc_h264' : 'x264';
    } else if (hasDriRender && hasIntelGpu && (hasEnc('qsv_h265_10bit') || hasEnc('qsv_h264'))) {
      vendor = 'intel';
      label = 'Intel Quick Sync';
      gpuName = gpuNames.find(g => /Intel/i.test(g)) || 'Intel GPU';
      enc4k = hasEnc('qsv_h265_10bit') ? 'qsv_h265_10bit' : (hasEnc('qsv_h265') ? 'qsv_h265' : 'x265_10bit');
      encHd = hasEnc('qsv_h264') ? 'qsv_h264' : 'x264';
    } else if (hasDriRender && hasAmdGpu && (hasEnc('vce_h265_10bit') || hasEnc('vce_h264') || hasEnc('vaapi_h265') || hasEnc('vaapi_h264'))) {
      vendor = 'amd';
      label = hasEnc('vce_h264') ? 'AMD VCE' : 'AMD VA-API';
      gpuName = gpuNames.find(g => /AMD|ATI|Radeon/i.test(g)) || 'AMD GPU';
      enc4k = hasEnc('vce_h265_10bit') ? 'vce_h265_10bit' : (hasEnc('vaapi_h265') ? 'vaapi_h265' : 'x265_10bit');
      encHd = hasEnc('vce_h264') ? 'vce_h264' : (hasEnc('vaapi_h264') ? 'vaapi_h264' : 'x264');
    }

    return {
      vendor,
      label,
      gpuName,
      hasGpu: vendor !== 'cpu',
      hasNvidiaGpu,
      hasIntelGpu,
      hasAmdGpu,
      enc4k,
      encHd
    };
  }

  _buildHandBrakeArgs(inputFile, outFile, { isUhd = false, encoder = null } = {}) {
    const isHw = Boolean(encoder && /^(nvenc|qsv|vce|vaapi)_/.test(encoder));
    if (isUhd) {
      const enc = encoder || 'x265_10bit';
      const quality = isHw ? '22' : '20';
      return [
        '-i', inputFile,
        '-o', outFile,
        '-f', 'av_mkv',
        '--preset', 'H.265 MKV 2160p60 4K',
        '-e', enc,
        '-q', quality,
        '--all-subtitles',
        '--subtitle-burned=none',
        '--subtitle-default=none',
        '--all-audio',
        '--aencoder', 'copy',
        '--audio-copy-mask', 'aac,ac3,eac3,truehd,dts,dtshd,mp2,mp3,flac,opus',
        '--audio-fallback', 'ac3'
      ];
    }
    const args = [
      '-i', inputFile,
      '-o', outFile,
      '--all-subtitles',
      '--subtitle-burned=none',
      '--subtitle-default=none',
      '--audio', '1,1,2,3,4,5,6,7,8,9,10,11'
    ];
    if (encoder && isHw) {
      args.push('-e', encoder, '-q', '20');
    }
    return args;
  }

  async _runHandBrakeWithFallback(handbrakeBin, inputFile, outFile, { isUhd, hwProfile, hwAccel, onProgress }) {
    const useHw = hwAccel !== 'cpu' && hwProfile && hwProfile.hasGpu;
    const primaryEnc = useHw ? (isUhd ? hwProfile.enc4k : hwProfile.encHd) : (isUhd ? 'x265_10bit' : 'x264');
    const isHwEnc = /^(nvenc|qsv|vce|vaapi)_/.test(primaryEnc);

    let res = await this._spawnTracked(handbrakeBin, this._buildHandBrakeArgs(inputFile, outFile, {
      isUhd,
      encoder: primaryEnc
    }), onProgress);

    if (!res.ok && !res.cancelled && isHwEnc) {
      const fallbackEnc = isUhd ? 'x265_10bit' : 'x264';
      const detail = res.signal ? `signal ${res.signal}` : `exit ${res.code}`;
      this._log(`! Hardware encoder (${primaryEnc}) failed (${detail}) — automatically falling back to CPU (${fallbackEnc})...`);
      try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch (e) {}
      res = await this._spawnTracked(handbrakeBin, this._buildHandBrakeArgs(inputFile, outFile, {
        isUhd,
        encoder: fallbackEnc
      }), onProgress);
    }
    if (!res.ok && !res.cancelled) {
      const detail = res.signal ? `signal ${res.signal}` : `exit ${res.code}`;
      this._log(`! HandBrakeCLI exited abnormally (${detail})`);
    }
    return res;
  }

  _spawnPreExtract(bin, args, onLine) {
    return new Promise((resolve) => {
      if (this.preExtractCancelled) {
        resolve({ ok: false, code: -1, cancelled: true });
        return;
      }
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      this.preExtractProc = child;

      let bufOut = '';
      let bufErr = '';
      const pump = (chunk, isErr) => {
        const text = chunk.toString('utf8');
        if (isErr) bufErr += text;
        else bufOut += text;
        const lines = (isErr ? bufErr : bufOut).split(/[\r\n]+/);
        const rem = lines.pop() || '';
        if (isErr) bufErr = rem;
        else bufOut = rem;
        lines.forEach((line) => {
          const clean = line.trim();
          if (clean && typeof onLine === 'function') onLine(clean);
        });
      };

      child.stdout.on('data', d => pump(d, false));
      child.stderr.on('data', d => pump(d, true));
      child.on('error', (err) => {
        resolve({ ok: false, code: -1, error: err.message });
      });
      child.on('close', (code) => {
        if (this.preExtractProc === child) this.preExtractProc = null;
        resolve({ ok: code === 0 && !this.preExtractCancelled, code, cancelled: this.preExtractCancelled });
      });
    });
  }

  async _preExtractQueued(payload, jobMeta) {
    const qid = payload._queueId;
    try {
      const makemkv = await whichBin(['makemkvcon', 'makemkv.makemkvcon']);
      if (!makemkv) throw new Error('MakeMKV not found.');
      const jobTempDir = payload._jobTempDir;
      fs.mkdirSync(jobTempDir, { recursive: true });

      const selectedIds = Array.isArray(payload.selectedTitleIds)
        ? payload.selectedTitleIds.map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n >= 0)
        : [];
      const scanMinLen = Number.isFinite(Number(payload.scanMinLength))
        ? Math.max(0, parseInt(payload.scanMinLength, 10))
        : (payload.mode === 'tv' && payload.tvFilter === '3' ? 0 : 300);

      let lastMkvErr = '';
      const runOneMkv = async (titleArg, basePct, spanPct) => {
        const args = ['-r', '--progress=-same'];
        if (scanMinLen > 0) args.push(`--minlength=${scanMinLen}`);
        args.push('mkv', 'disc:0', titleArg, jobTempDir);
        const res = await this._spawnPreExtract(makemkv, args, (line) => {
          if (line.startsWith('PRGV:')) {
            const p = line.slice(5).split(',').map(Number);
            if (p.length >= 3 && p[2] > 0) {
              const prePct = Math.max(0, Math.min(99, basePct + (p[1] / p[2]) * spanPct));
              if (jobMeta && this.state.queuedJobs.includes(jobMeta)) {
                jobMeta.pct = prePct;
                this._emitState(false);
              } else if (this.promotedPreExtract && this.activePreExtractId === qid) {
                this._setProgress('Step 1 of 4 • Next Disc', 'Reading Disc', Math.max(2, prePct * 0.4));
              }
            }
          } else if (line.startsWith('MSG:')) {
            const m = line.match(/"([^"]+)"/);
            if (m) {
              this._appendLogFile(`[Pre-Read: ${jobMeta.summary}] ${m[1]}`);
              if (/error|failed|corrupt|hash|key|expired|unreadable|unable|too old/i.test(m[1])) {
                if (!/^Copy complete\./i.test(m[1]) || !lastMkvErr) {
                  lastMkvErr = m[1];
                }
              }
            }
          }
        });
        if (!res.ok) throw new Error(res.cancelled ? 'Queue cancelled.' : (lastMkvErr || 'Pre-extraction failed.'));
      };

      if (payload.mode === 'movie') {
        const target = selectedIds.length > 0 ? String(selectedIds[0]) : 'all';
        await runOneMkv(target, 0, 95);
        const mkvs = fs.readdirSync(jobTempDir)
          .filter(f => f.toLowerCase().endsWith('.mkv'))
          .map(f => ({ name: f, full: path.join(jobTempDir, f), size: fs.statSync(path.join(jobTempDir, f)).size }))
          .sort((a, b) => b.size - a.size);
        if (mkvs.length === 0) throw new Error(lastMkvErr || 'No MKV tracks saved.');
        for (let i = 1; i < mkvs.length; i++) {
          try { fs.unlinkSync(mkvs[i].full); } catch (e) {}
        }
        payload._preExtracted = { ok: true, jobTempDir, mainFile: mkvs[0].full, mainName: mkvs[0].name, mainSize: mkvs[0].size };
      } else {
        if (selectedIds.length > 0) {
          for (let i = 0; i < selectedIds.length; i++) {
            await runOneMkv(String(selectedIds[i]), (i / selectedIds.length) * 95, 95 / selectedIds.length);
          }
        } else {
          await runOneMkv('all', 0, 95);
        }
        const mkvFiles = fs.readdirSync(jobTempDir)
          .filter(f => f.toLowerCase().endsWith('.mkv'))
          .sort()
          .map(f => path.join(jobTempDir, f));
        if (mkvFiles.length === 0) throw new Error(lastMkvErr || 'No MKV tracks saved.');
        payload._preExtracted = { ok: true, jobTempDir, mkvFiles };
      }

      if (this.preExtractCancelled || payload._cancelled) return;
      if (jobMeta && this.state.queuedJobs.includes(jobMeta)) {
        jobMeta.status = 'ejecting';
        jobMeta.pct = 98;
        this._emitState(true);
      }
      await this._ejectDisc();

      if (this.activePreExtractId === qid) this.activePreExtractId = '';
      if (jobMeta && this.state.queuedJobs.includes(jobMeta)) {
        jobMeta.status = 'ready';
        jobMeta.pct = 100;
        this._log(`✓ Next disc ready to transcode (${jobMeta.summary})`);
        this._emitState(true);
      }
    } catch (err) {
      if (this.activePreExtractId === qid) this.activePreExtractId = '';
      if (this.preExtractCancelled || payload._cancelled) return;
      payload._preExtracted = { ok: false, error: err.message };
      if (jobMeta && this.state.queuedJobs.includes(jobMeta)) {
        jobMeta.status = 'error';
        jobMeta.error = err.message;
        this._log(`! Pre-reading next disc failed (${jobMeta.summary}): ${err.message}`);
        this._emitState(true);
      }
    }
  }

  cancel() {
    if (!this.state.active) return { ok: false };
    this.cancelled = true;
    this.clearQueue();
    if (this.proc) {
      this._killProcessTree(this.proc, { sweepNames: ['makemkvcon', 'mmccextr', 'HandBrakeCLI'] });
    }
    this._log('! Rip cancelled by user.');
    return { ok: true };
  }

  queueNext(payload = {}) {
    if (!this.state.active) {
      return { ok: false, message: 'No active rip — start the rip directly instead.' };
    }
    if (!this.state.discEjected) {
      return { ok: false, message: 'Wait until the current disc ejects before queueing the next rip.' };
    }
    if (this.activePreExtractId || this.state.queuedJobs.some(q => q.status === 'reading' || q.status === 'ejecting')) {
      return { ok: false, message: 'Wait until the currently reading queued disc finishes ejecting.' };
    }
    const baseTemp = String(payload.tempDir || '').trim();
    if (!baseTemp) {
      return { ok: false, message: 'Missing temp directory.' };
    }
    const mode = payload.mode === 'tv' ? 'tv' : 'movie';
    const summary = mode === 'movie'
      ? `${String(payload.movie || 'Movie').trim()} (${String(payload.year || '').trim()})`
      : `${String(payload.show || 'TV Show').trim()} • Season ${payload.season || 1}`;
    const jobTempDir = createJobTempDir(baseTemp);
    const id = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.preExtractCancelled = false;
    this.activePreExtractId = id;

    const item = Object.assign({}, payload, {
      mode,
      _queueId: id,
      _jobTempDir: jobTempDir,
      _preExtracted: null,
      _preExtractPromise: null,
      _cancelled: false
    });
    const jobMeta = {
      id,
      mode,
      summary,
      status: 'reading',
      pct: 0,
      jobTempDir,
      queuedAt: new Date().toISOString()
    };
    this.queuedPayloads.push(item);
    this.state.queuedJobs.push(jobMeta);
    this._log(`Queued next rip #${this.state.queuedJobs.length} (reading disc in parallel): ${summary}`);
    this._emitState(true);

    item._preExtractPromise = this._preExtractQueued(item, jobMeta);
    this.preExtractPromise = item._preExtractPromise;
    return { ok: true, state: this.getState() };
  }

  _killPreExtractProc() {
    if (!this.preExtractProc) return;
    try { process.kill(-this.preExtractProc.pid, 'SIGKILL'); } catch (e) {
      try { this.preExtractProc.kill('SIGKILL'); } catch (e2) {}
    }
    this.preExtractProc = null;
    const helper = resolveRipHelperPath();
    const user = (() => { try { return os.userInfo().username; } catch (e) { return 'kiosk'; } })();
    if (helper) {
      runCmd('sudo', ['-n', helper, 'kill-makemkv', user], 3000).catch(() => {});
    }
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    if (uid) {
      runCmd('pkill', ['-9', '-u', uid, '-x', 'makemkvcon'], 2000).catch(() => {});
      runCmd('pkill', ['-9', '-u', uid, '-x', 'mmccextr'], 2000).catch(() => {});
    }
  }

  clearQueue(id = null) {
    if (id) {
      const idx = this.queuedPayloads.findIndex(p => p._queueId === id);
      if (idx >= 0) {
        const [removed] = this.queuedPayloads.splice(idx, 1);
        removed._cancelled = true;
        if (this.activePreExtractId === id) {
          this.preExtractCancelled = true;
          this._killPreExtractProc();
          this.activePreExtractId = '';
          this.preExtractPromise = null;
        }
        if (removed._jobTempDir) cleanTempDir(removed._jobTempDir);
      }
      this.state.queuedJobs = this.state.queuedJobs.filter(q => q.id !== id);
      this._emitState(true);
      return { ok: true, state: this.getState() };
    }

    this.preExtractCancelled = true;
    this._killPreExtractProc();
    for (const p of this.queuedPayloads) {
      p._cancelled = true;
      if (p._jobTempDir) cleanTempDir(p._jobTempDir);
    }
    this.queuedPayloads = [];
    this.activePreExtractId = '';
    this.preExtractPromise = null;
    this.state.queuedJobs = [];
    this.state.queuedJob = null;
    this._emitState(true);
    return { ok: true, state: this.getState() };
  }

  _handoffToQueuedNext(prevSummary = '') {
    if (this.cancelled) return false;
    while (this.queuedPayloads.length > 0 && this.state.queuedJobs[0] && this.state.queuedJobs[0].status === 'error') {
      const bad = this.queuedPayloads.shift();
      const badMeta = this.state.queuedJobs.shift();
      this._log(`! Skipping failed queued disc: ${badMeta.summary}`);
      if (bad && bad._jobTempDir) cleanTempDir(bad._jobTempDir);
    }
    if (this.queuedPayloads.length === 0) return false;

    const nextPayload = this.queuedPayloads.shift();
    const nextInfo = this.state.queuedJobs.shift() || {};
    const inFlightPre = nextPayload._preExtractPromise || null;

    if (prevSummary) this._log(`✓ Finished: ${prevSummary}`);
    this.state.active = true;
    this.state.done = false;
    this.state.discEjected = Boolean(nextInfo.status === 'ready');
    this.promotedPreExtract = Boolean(inFlightPre && nextInfo.status !== 'ready');

    if (this.promotedPreExtract) {
      const pct = Math.max(2, Math.min(40, (Number(nextInfo.pct) || 0) * 0.4));
      this._setProgress('Step 1 of 4 • Next Disc', 'Reading Disc', pct, true);
    } else {
      this._setProgress('Starting Next Disc', nextInfo.summary || 'Transcoding', 44, true);
    }

    (async () => {
      if (inFlightPre) {
        try { await inFlightPre; } catch (e) {}
      }
      this.promotedPreExtract = false;
      if (this.cancelled) {
        this.state.active = false;
        this.state.discEjected = false;
        this.state.done = true;
        this.state.success = false;
        this.state.doneTitle = 'Rip Cancelled';
        this.state.doneSub = 'Cancelled by user.';
        this._emitState(true);
        return;
      }
      this.state.active = false;
      this.start(nextPayload).catch(() => {});
    })();
    return true;
  }

  clearDone() {
    if (this.state.active) return { ok: false };
    this.state.done = false;
    this.state.doneTitle = '';
    this.state.doneSub = '';
    this._emitState(true);
    return { ok: true };
  }

  async start(payload = {}) {
    if (this.state.active) {
      return { ok: false, message: 'A disc rip is already running in the background.' };
    }

    const [makemkv, handbrake, ffprobe] = await Promise.all([
      whichBin(['makemkvcon', 'makemkv.makemkvcon']),
      whichBin(['HandBrakeCLI']),
      whichBin(['ffprobe'])
    ]);
    const isPreExtracted = Boolean(payload._preExtracted && payload._preExtracted.ok);
    if ((!isPreExtracted && !makemkv) || !handbrake) {
      return { ok: false, message: isPreExtracted ? 'HandBrakeCLI must be installed first.' : 'MakeMKV and HandBrakeCLI must be installed first.' };
    }

    const mode = payload.mode === 'tv' ? 'tv' : 'movie';
    await this._cleanupStaleRippers();
    this.cancelled = false;
    this.state = {
      active: true,
      discEjected: false,
      driveAvailable: false,
      done: false,
      success: false,
      mode,
      stepEyebrow: payload._recovered ? 'Recovering Rip' : 'Starting',
      stepTitle: payload._recovered ? 'Resuming' : 'Starting',
      pct: 1,
      doneTitle: '',
      doneSub: '',
      logs: [],
      lastLogFile: this.state.lastLogFile || '',
      pendingTransfer: this.state.pendingTransfer,
      failedJob: this.state.failedJob,
      queuedJob: this.state.queuedJob,
      queuedJobs: this.state.queuedJobs || [],
      lastTempDir: (payload._preExtracted && payload._preExtracted.jobTempDir) || String(payload.tempDir || '').trim(),
      tempFileCount: 0,
      tempSizeBytes: 0
    };
    this._startLogFile(payload);
    this._emitState(true);

    // Run asynchronously in the background so IPC returns immediately
    if (mode === 'movie') {
      this._runMoviePipeline(payload, { makemkv, handbrake, ffprobe }).catch(() => {});
    } else {
      this._runTvPipeline(payload, { makemkv, handbrake, ffprobe }).catch(() => {});
    }

    return { ok: true, state: this.getState() };
  }

  async scanDiscTitles(opts = {}) {
    if (this.state.active && (!this.state.discEjected || this.activePreExtractId)) {
      return { ok: false, message: 'Optical drive is still in use by the active rip.' };
    }
    const makemkv = await whichBin(['makemkvcon', 'makemkv.makemkvcon']);
    if (!makemkv) {
      return { ok: false, message: 'MakeMKV is not installed.' };
    }

    // Clear any orphaned makemkvcon only when no rip is active (never kill active HandBrake)
    if (!this.state.active) {
      await this._cleanupStaleRippers();
    }

    const minLength = Number.isFinite(Number(opts.minLength)) ? Math.max(0, parseInt(opts.minLength, 10)) : 300;
    const args = ['-r'];
    if (minLength > 0) args.push(`--minlength=${minLength}`);
    args.push('info', 'disc:0');

    const res = await new Promise((resolve) => {
      const child = spawn(makemkv, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this._killProcessTree(child, { sweepNames: ['makemkvcon', 'mmccextr'] });
      }, 60000);
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, timedOut: false, stdout, stderr: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0 && !timedOut, timedOut, stdout, stderr });
      });
    });

    if (res.timedOut) {
      return { ok: false, message: 'Timed out scanning disc (drive busy or unreadable). Try Rescan.' };
    }
    if (!res.ok && !res.stdout) {
      return { ok: false, message: (res.stderr || 'Failed to scan disc with MakeMKV.').trim() };
    }

    const titlesMap = new Map();
    const ensure = (id) => {
      if (!titlesMap.has(id)) {
        titlesMap.set(id, {
          id,
          name: '',
          chapters: 0,
          duration: '',
          durationSec: 0,
          durationMin: 0,
          sizeText: '',
          sizeBytes: 0,
          sourceFile: '',
          outputFile: '',
          resolution: '',
          codec: ''
        });
      }
      return titlesMap.get(id);
    };

    const parseDurSec = (str) => {
      const m = String(str || '').match(/^(\d+):(\d{2}):(\d{2})$/);
      if (!m) return 0;
      return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
    };

    let discName = '';
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('CINFO:2,0,')) {
        const m = line.match(/^CINFO:2,0,"(.*)"$/);
        if (m) discName = m[1];
      } else if (line.startsWith('TINFO:')) {
        const m = line.match(/^TINFO:(\d+),(\d+),\d+,"(.*)"$/);
        if (!m) continue;
        const t = ensure(parseInt(m[1], 10));
        const code = parseInt(m[2], 10);
        const val = m[3];
        if (code === 2) t.name = val;
        else if (code === 8) t.chapters = parseInt(val, 10) || 0;
        else if (code === 9) {
          t.duration = val;
          t.durationSec = parseDurSec(val);
          t.durationMin = t.durationSec / 60;
        } else if (code === 10) t.sizeText = val;
        else if (code === 11) t.sizeBytes = parseInt(val, 10) || 0;
        else if (code === 16) t.sourceFile = val;
        else if (code === 27) t.outputFile = val;
      } else if (line.startsWith('SINFO:')) {
        const m = line.match(/^SINFO:(\d+),(\d+),(\d+),\d+,"(.*)"$/);
        if (!m) continue;
        const streamIdx = parseInt(m[2], 10);
        if (streamIdx !== 0) continue;
        const t = ensure(parseInt(m[1], 10));
        const code = parseInt(m[3], 10);
        const val = m[4];
        if (code === 19) t.resolution = val;
        else if (code === 6) t.codec = val;
      }
    }

    const titles = Array.from(titlesMap.values())
      .filter(t => t.durationSec > 0 || t.sizeBytes > 0)
      .sort((a, b) => a.id - b.id);

    let recommendedMainId = null;
    if (titles.length > 0) {
      const best = titles.slice().sort((a, b) => (b.sizeBytes - a.sizeBytes) || (b.durationSec - a.durationSec))[0];
      recommendedMainId = best.id;
    }

    return {
      ok: true,
      discName,
      minLength,
      recommendedMainId,
      titles
    };
  }

  async _runMoviePipeline(opts, tools) {
    const startMs = Date.now();
    try {
      const movie = String(opts.movie || '').trim();
      const year = String(opts.year || '').trim();
      const movieFormat = opts.format === 'u' ? 'u' : (opts.format === 'd' ? 'd' : 'b');
      const uhdMode = opts.uhdMode === 'remux' ? 'remux' : 'encode';
      const hwAccel = opts.hwAccel === 'cpu' ? 'cpu' : 'auto';
      const baseTempDir = String(opts.tempDir || '').trim();
      const movieLib = String(opts.movieLib || '').trim();
      if (!movie || !year || !baseTempDir || !movieLib) {
        throw new Error('Missing movie title, year, or directory paths.');
      }

      const pre = opts._preExtracted && opts._preExtracted.ok ? opts._preExtracted : null;
      const tempDir = pre ? pre.jobTempDir : (opts._jobTempDir || createJobTempDir(baseTempDir));
      this.state.lastTempDir = tempDir;

      const quality = movieFormat === 'u' ? '- 2160p' : (movieFormat === 'b' ? '- 1080p' : '- 480p');
      const formatted = `${movie} ${year} ${quality}`.replace(/\s+/g, ' ').trim().toLowerCase().replace(/_/g, ' ');
      const outFile = path.join(tempDir, `${formatted}.mkv`);
      const yearDir = path.join(movieLib, year);

      fs.mkdirSync(tempDir, { recursive: true });

      let mainFile = '';
      if (pre && pre.mainFile && fs.existsSync(pre.mainFile)) {
        mainFile = pre.mainFile;
        this.state.discEjected = true;
        this._log(`Using pre-extracted feature: ${pre.mainName} (${(pre.mainSize / 1e9).toFixed(2)} GB)`);
        this._setProgress('Step 4 of 5', 'Transcoding', 51, true);
      } else {
        const selectedIds = Array.isArray(opts.selectedTitleIds)
          ? opts.selectedTitleIds.map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n >= 0)
          : [];
        const targetTitle = selectedIds.length > 0 ? String(selectedIds[0]) : 'all';
        const scanMinLen = Number.isFinite(Number(opts.scanMinLength)) ? Math.max(0, parseInt(opts.scanMinLength, 10)) : 300;
        const movieMkvArgs = ['-r', '--progress=-same'];
        if (scanMinLen > 0) movieMkvArgs.push(`--minlength=${scanMinLen}`);
        movieMkvArgs.push('mkv', 'disc:0', targetTitle, tempDir);

        this._setProgress('Step 1 of 5', 'Reading Disc', 2, true);
        this._log(`MakeMKV (title: ${targetTitle}) -> ${tempDir}`);
        let lastMkvErr = '';
        const mkvRes = await this._spawnTracked(tools.makemkv, movieMkvArgs, (line) => {
          if (line.startsWith('PRGV:')) {
            const p = line.slice(5).split(',').map(Number);
            if (p.length >= 3 && p[2] > 0) {
              this._setProgress('Step 1 of 5', 'Reading Disc', (p[1] / p[2]) * 45);
            }
          } else if (line.startsWith('MSG:')) {
            const m = line.match(/"([^"]+)"/);
            if (m) {
              this._log(m[1]);
              if (/error|failed|corrupt|hash|key|expired|unreadable|unable|too old/i.test(m[1])) {
                lastMkvErr = m[1];
              }
            }
          }
        });
        if (!mkvRes.ok) throw new Error(mkvRes.cancelled ? 'Rip cancelled.' : (lastMkvErr || 'MakeMKV extraction failed.'));

        this._setProgress('Step 2 of 5', 'Selecting Feature', 48, true);
        const mkvs = fs.readdirSync(tempDir)
          .filter(f => f.toLowerCase().endsWith('.mkv'))
          .map(f => ({ name: f, full: path.join(tempDir, f), size: fs.statSync(path.join(tempDir, f)).size }))
          .sort((a, b) => b.size - a.size);
        if (mkvs.length === 0) {
          throw new Error(lastMkvErr ? `No MKV tracks saved: ${lastMkvErr}` : 'No MKV tracks found after MakeMKV extraction.');
        }
        mainFile = mkvs[0].full;
        this._log(`Keeping ${mkvs[0].name} (${(mkvs[0].size / 1e9).toFixed(2)} GB)`);
        for (let i = 1; i < mkvs.length; i++) {
          try { fs.unlinkSync(mkvs[i].full); } catch (e) {}
        }

        this._setProgress('Step 3 of 5', 'Ejecting Disc', 50, true);
        await this._ejectDisc();
        this.state.discEjected = true;
        this._emitState(true);
      }

      const probedHeight = await this._probeVideoHeight(tools.ffprobe, mainFile);
      const isUhd = movieFormat === 'u' || (probedHeight !== null && probedHeight >= 1600);

      // Save recovery checkpoint before transcoding so failures or crashes can resume here
      const mainSizeBytes = (() => { try { return fs.statSync(mainFile).size; } catch (e) { return 0; } })();
      const fmtLabel = movieFormat === 'u' ? '4K UHD' : (movieFormat === 'b' ? 'Blu-Ray' : 'DVD');
      this._saveFailedJob({
        mode: 'movie',
        tempDir,
        mainFile,
        outFile,
        movie,
        year,
        format: movieFormat,
        uhdMode,
        hwAccel,
        movieLib,
        summary: `${movie} (${year}) • ${fmtLabel}`,
        totalSizeBytes: mainSizeBytes,
        fileCount: 1,
        stage: 'transcoding',
        error: '',
        savedAt: new Date().toISOString()
      });

      if (isUhd && uhdMode === 'remux') {
        this._setProgress('Step 4 of 5', 'Remuxing', 92, true);
        this._log(`4K UHD Remux mode: skipping re-encode to preserve untouched 2160p HDR/Dolby Vision + Atmos.`);
        if (mainFile !== outFile) {
          fs.renameSync(mainFile, outFile);
        }
      } else {
        const hwProfile = hwAccel === 'cpu' ? null : await this.detectHardwareProfile(tools.handbrake);
        const activeEnc = (hwProfile && hwProfile.hasGpu)
          ? (isUhd ? hwProfile.enc4k : hwProfile.encHd)
          : (isUhd ? 'x265_10bit' : 'x264');
        const hbTitle = 'Transcoding';
        this._setProgress('Step 4 of 5', hbTitle, 52, true);
        this._log(`Encoder: ${activeEnc}${hwProfile && hwProfile.hasGpu ? ` (${hwProfile.label})` : ' (CPU)'}${isUhd ? ` • 4K UHD ${probedHeight || 2160}p HDR10` : ''}`);
        const hbRes = await this._runHandBrakeWithFallback(tools.handbrake, mainFile, outFile, {
          isUhd,
          hwProfile,
          hwAccel,
          onProgress: (line) => {
            const m = line.match(/,\s*(\d+(?:\.\d+)?)\s*%/);
            if (m) {
              this._setProgress('Step 4 of 5', hbTitle, 50 + parseFloat(m[1]) * 0.45);
            } else if (/Encoding:|Encode done|error/i.test(line)) {
              this._log(line);
            }
          }
        });
        if (!hbRes.ok) throw new Error(hbRes.cancelled ? 'Rip cancelled.' : 'HandBrakeCLI transcoding failed.');
      }

      this._setProgress('Step 5 of 5', 'Saving to Library', 97, true);
      try {
        await this._moveToLibrary(outFile, yearDir);
      } catch (moveErr) {
        this._saveFailedJob(null);
        this._savePendingTransfer({
          mode: 'movie',
          tempDir,
          destDir: yearDir,
          subPath: year,
          files: [outFile],
          summary: `${formatted}.mkv`,
          error: moveErr.message,
          savedAt: new Date().toISOString()
        });
        throw moveErr;
      }
      this._saveFailedJob(null);
      this._savePendingTransfer(null);
      cleanTempDir(tempDir);
      const mins = ((Date.now() - startMs) / 60000).toFixed(1);

      if (this._handoffToQueuedNext(`${formatted}.mkv (${mins} min) → ${yearDir}`)) return;

      this.state.active = false;
      this.state.discEjected = false;
      this.state.done = true;
      this.state.success = true;
      this.state.pct = 100;
      this.state.doneTitle = 'Movie Ready';
      this.state.doneSub = `${formatted}.mkv (${mins} min) → ${yearDir}`;
      this._emitState(true);
    } catch (err) {
      this._log(`✗ ${err.message}`);
      if (this.cancelled) {
        this._saveFailedJob(null);
      } else if (this.state.failedJob && this.state.failedJob.tempDir === this.state.lastTempDir && !this.state.pendingTransfer) {
        this._saveFailedJob(Object.assign({}, this.state.failedJob, {
          error: err.message || 'Transcoding failed',
          savedAt: new Date().toISOString()
        }));
      }
      this.state.active = false;
      this.state.discEjected = false;
      this.state.done = true;
      this.state.success = false;
      this.state.doneTitle = 'Movie Rip Failed';
      this.state.doneSub = err.message || 'Unknown error';
      this._refreshTempStats(this.state.lastTempDir || opts.tempDir);
      this._emitState(true);
    }
  }

  async _runTvPipeline(opts, tools) {
    const startMs = Date.now();
    try {
      const show = String(opts.show || '').trim();
      const seasonNum = parseInt(opts.season, 10);
      let epNum = parseInt(opts.startEp, 10) || 1;
      const startEp = epNum;
      const tvFilter = String(opts.tvFilter || '1');
      const baseTempDir = String(opts.tempDir || '').trim();
      const tvLib = String(opts.tvLib || '').trim();
      if (!show || !Number.isFinite(seasonNum) || !baseTempDir || !tvLib) {
        throw new Error('Missing show name, season, or directory paths.');
      }

      const pre = opts._preExtracted && opts._preExtracted.ok ? opts._preExtracted : null;
      const tempDir = pre ? pre.jobTempDir : (opts._jobTempDir || createJobTempDir(baseTempDir));
      this.state.lastTempDir = tempDir;

      const seasonFolder = path.join(tvLib, show, `Season ${seasonNum}`);
      const sPad = String(seasonNum).padStart(2, '0');
      const minMin = tvFilter === '1' ? 15 : (tvFilter === '2' ? 35 : 0);
      const maxMin = tvFilter === '1' ? 35 : (tvFilter === '2' ? 65 : 0);

      fs.mkdirSync(tempDir, { recursive: true });

      const selectedIds = Array.isArray(opts.selectedTitleIds)
        ? opts.selectedTitleIds.map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n >= 0)
        : [];
      const scanMinLen = Number.isFinite(Number(opts.scanMinLength))
        ? Math.max(0, parseInt(opts.scanMinLength, 10))
        : (tvFilter !== '3' ? 300 : 0);

      if (pre && Array.isArray(pre.mkvFiles) && pre.mkvFiles.length > 0) {
        this.state.discEjected = true;
        this._log(`Using ${pre.mkvFiles.length} pre-extracted track(s)`);
        this._setProgress('Step 3 of 4', 'Transcoding', 44, true);
      } else {
        if (selectedIds.length > 0) {
          for (let tIdx = 0; tIdx < selectedIds.length; tIdx++) {
            if (this.cancelled) throw new Error('Rip cancelled.');
            const tid = String(selectedIds[tIdx]);
            const basePct = (tIdx / selectedIds.length) * 40;
            const spanPct = 40 / selectedIds.length;
            const tvMkvArgs = ['-r', '--progress=-same'];
            if (scanMinLen > 0) tvMkvArgs.push(`--minlength=${scanMinLen}`);
            tvMkvArgs.push('mkv', 'disc:0', tid, tempDir);
            this._setProgress(`Step 1 of 4 • Track ${tIdx + 1}/${selectedIds.length}`, 'Reading Disc', Math.max(2, basePct), true);
            this._log(`MakeMKV (Title #${tid}) -> ${tempDir}`);
            const mkvRes = await this._spawnTracked(tools.makemkv, tvMkvArgs, (line) => {
              if (line.startsWith('PRGV:')) {
                const p = line.slice(5).split(',').map(Number);
                if (p.length >= 3 && p[2] > 0) {
                  this._setProgress(`Step 1 of 4 • Track ${tIdx + 1}/${selectedIds.length}`, 'Reading Disc', basePct + (p[1] / p[2]) * spanPct);
                }
              } else if (line.startsWith('MSG:')) {
                const m = line.match(/"([^"]+)"/);
                if (m) this._log(m[1]);
              }
            });
            if (!mkvRes.ok) throw new Error(mkvRes.cancelled ? 'Rip cancelled.' : `MakeMKV extraction failed on Title #${tid}.`);
          }
        } else {
          this._setProgress('Step 1 of 4', 'Reading Disc', 2, true);
          const tvMkvArgs = ['-r', '--progress=-same'];
          if (tvFilter !== '3') tvMkvArgs.push('--minlength=300');
          tvMkvArgs.push('mkv', 'disc:0', 'all', tempDir);
          const mkvRes = await this._spawnTracked(tools.makemkv, tvMkvArgs, (line) => {
            if (line.startsWith('PRGV:')) {
              const p = line.slice(5).split(',').map(Number);
              if (p.length >= 3 && p[2] > 0) {
                this._setProgress('Step 1 of 4', 'Reading Disc', (p[1] / p[2]) * 40);
              }
            } else if (line.startsWith('MSG:')) {
              const m = line.match(/"([^"]+)"/);
              if (m) this._log(m[1]);
            }
          });
          if (!mkvRes.ok) throw new Error(mkvRes.cancelled ? 'Rip cancelled.' : 'MakeMKV extraction failed.');
        }

        this._setProgress('Step 2 of 4', 'Ejecting Disc', 42, true);
        await this._ejectDisc();
        this.state.discEjected = true;
        this._emitState(true);
      }

      const mkvFiles = (pre && Array.isArray(pre.mkvFiles) && pre.mkvFiles.length > 0)
        ? pre.mkvFiles.filter(f => fs.existsSync(f))
        : fs.readdirSync(tempDir)
            .filter(f => f.toLowerCase().endsWith('.mkv'))
            .sort()
            .map(f => path.join(tempDir, f));

      const matched = [];
      let skipped = 0;
      for (const f of mkvFiles) {
        const dur = await this._probeDurationMin(tools.ffprobe, f);
        if (!opts._recovered && selectedIds.length === 0 && minMin > 0 && dur !== null && (dur < minMin || dur > maxMin)) {
          this._log(`Skipping ${path.basename(f)} (${dur.toFixed(1)}m)`);
          skipped++;
        } else {
          matched.push({ file: f, dur });
        }
      }

      const uhdMode = opts.uhdMode === 'remux' ? 'remux' : 'encode';
      const hwAccel = opts.hwAccel === 'cpu' ? 'cpu' : 'auto';
      const hwProfile = hwAccel === 'cpu' ? null : await this.detectHardwareProfile(tools.handbrake);
      const saveTvCheckpoint = (remainingIdx, currentEp, currentOutFile = '') => {
        const rem = matched.slice(remainingIdx).map(m => m.file).filter(f => fs.existsSync(f));
        if (rem.length === 0) {
          this._saveFailedJob(null);
          return;
        }
        const totalSizeBytes = rem.reduce((s, f) => {
          try { return s + fs.statSync(f).size; } catch (e) { return s; }
        }, 0);
        this._saveFailedJob({
          mode: 'tv',
          tempDir,
          show,
          season: seasonNum,
          epNum: currentEp,
          startEp: currentEp,
          tvFilter,
          uhdMode,
          hwAccel,
          tvLib,
          remainingFiles: rem,
          partialFiles: currentOutFile ? [currentOutFile] : [],
          summary: `${show} • Season ${seasonNum} (from E${String(currentEp).padStart(2, '0')} • ${rem.length} remaining)`,
          totalSizeBytes,
          fileCount: rem.length,
          stage: 'transcoding',
          error: '',
          savedAt: new Date().toISOString()
        });
      };

      if (matched.length > 0) saveTvCheckpoint(0, epNum);

      let processed = 0;
      for (let i = 0; i < matched.length; i++) {
        if (this.cancelled) throw new Error('Rip cancelled.');
        const item = matched[i];
        const ePad = String(epNum).padStart(2, '0');
        const outName = `${show} - S${sPad}E${ePad}.mkv`;
        const outFile = path.join(tempDir, outName);
        saveTvCheckpoint(i, epNum, outFile);
        const basePct = 45 + (i / Math.max(1, matched.length)) * 50;
        const spanPct = 50 / Math.max(1, matched.length);
        const epHeight = await this._probeVideoHeight(tools.ffprobe, item.file);
        const isUhdEp = epHeight !== null && epHeight >= 1600;

        if (isUhdEp && uhdMode === 'remux') {
          this._log(`4K UHD Remux ${outName} (${epHeight}p, lossless)...`);
          this._setProgress(`Step 3 of 4 • Episode ${i + 1}/${matched.length}`, 'Remuxing', basePct + spanPct * 0.85, true);
          if (item.file !== outFile) fs.renameSync(item.file, outFile);
        } else {
          const activeEnc = (hwProfile && hwProfile.hasGpu)
            ? (isUhdEp ? hwProfile.enc4k : hwProfile.encHd)
            : (isUhdEp ? 'x265_10bit' : 'x264');
          this._log(`Encoding ${outName} (${activeEnc})...`);
          const hbRes = await this._runHandBrakeWithFallback(tools.handbrake, item.file, outFile, {
            isUhd: isUhdEp,
            hwProfile,
            hwAccel,
            onProgress: (line) => {
              const m = line.match(/,\s*(\d+(?:\.\d+)?)\s*%/);
              if (m) {
                this._setProgress(`Step 3 of 4 • Episode ${i + 1}/${matched.length}`, 'Transcoding', basePct + (parseFloat(m[1]) / 100) * spanPct);
              }
            }
          });
          if (!hbRes.ok) throw new Error(hbRes.cancelled ? 'Rip cancelled.' : `HandBrakeCLI failed on ${outName}.`);
        }

        this._setProgress(`Step 3 of 4 • Episode ${i + 1}/${matched.length}`, 'Moving to Library', basePct + spanPct * 0.94, true);
        try {
          await this._moveToLibrary(outFile, seasonFolder);
        } catch (moveErr) {
          this._saveFailedJob(null);
          const pendingFiles = fs.readdirSync(tempDir)
            .filter(f => f.toLowerCase().endsWith('.mkv') && f.startsWith(`${show} - S${sPad}`))
            .sort()
            .map(f => path.join(tempDir, f));
          if (!pendingFiles.includes(outFile) && fs.existsSync(outFile)) pendingFiles.push(outFile);
          this._savePendingTransfer({
            mode: 'tv',
            tempDir,
            destDir: seasonFolder,
            subPath: path.join(show, `Season ${seasonNum}`),
            files: pendingFiles,
            summary: `${show} — ${outName}`,
            error: moveErr.message,
            savedAt: new Date().toISOString()
          });
          throw moveErr;
        }
        epNum++;
        processed++;
        saveTvCheckpoint(i + 1, epNum);
      }

      this._setProgress('Step 4 of 4', 'Cleaning Up', 98, true);
      if (processed > 0) {
        this._saveFailedJob(null);
        this._savePendingTransfer(null);
        cleanTempDir(tempDir);
      }
      const mins = ((Date.now() - startMs) / 60000).toFixed(1);
      const sStr = `S${sPad}E${String(startEp).padStart(2, '0')}`;
      const rangeStr = processed > 1 ? `${sStr}–E${String(epNum - 1).padStart(2, '0')}` : (processed === 1 ? sStr : '0 episodes');

      if (processed > 0 && this._handoffToQueuedNext(`${show} • ${rangeStr} (${mins} min)`)) return;

      this.state.active = false;
      this.state.discEjected = false;
      this.state.done = true;
      this.state.success = processed > 0;
      this.state.pct = 100;
      this.state.doneTitle = processed > 0 ? 'Episodes Ready' : 'No Matching Tracks';
      this.state.doneSub = `${show} • ${rangeStr} (${processed} encoded, ${skipped} skipped • ${mins} min)`;
      this._emitState(true);
    } catch (err) {
      this._log(`✗ ${err.message}`);
      if (this.cancelled) {
        this._saveFailedJob(null);
      } else if (this.state.failedJob && this.state.failedJob.tempDir === this.state.lastTempDir && !this.state.pendingTransfer) {
        this._saveFailedJob(Object.assign({}, this.state.failedJob, {
          error: err.message || 'Transcoding failed',
          savedAt: new Date().toISOString()
        }));
      }
      this.state.active = false;
      this.state.discEjected = false;
      this.state.done = true;
      this.state.success = false;
      this.state.doneTitle = 'TV Rip Failed';
      this.state.doneSub = err.message || 'Unknown error';
      this._refreshTempStats(this.state.lastTempDir || opts.tempDir);
      this._emitState(true);
    }
  }
}

module.exports = { RipJobRunner };

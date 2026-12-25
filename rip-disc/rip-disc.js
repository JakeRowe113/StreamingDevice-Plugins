(function () {
    'use strict';

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const https = require('https');
    const { execFile, spawn } = require('child_process');
    let ipcRenderer = null;
    try { ipcRenderer = require('electron').ipcRenderer; } catch (e) {}

    const CONFIG_STORAGE_KEY = 'rip_disc_config_v1';
    const DEFAULT_CONFIG = {
        movieLib: '/mnt/rowe/Movies and TV/Movies',
        tvLib: '/mnt/rowe/Movies and TV/TV Shows',
        tempMain: path.join(os.homedir(), 'tmp'),
        tempAlt: '/mnt/data/Temp',
        useAltTemp: false
    };

    let cfg = loadConfig();
    let movieFormat = 'b'; // 'b' = Blu-Ray 1080p, 'd' = DVD 480p
    let activeJob = null; // { proc, cancelled }
    let discReady = false;
    let lastDiscMediaKey = '';
    let tools = { makemkv: null, handbrake: null, ffprobe: null };
    let logLines = [];

    function loadConfig() {
        try {
            const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
            if (raw) return Object.assign({}, DEFAULT_CONFIG, JSON.parse(raw));
        } catch (e) {}
        return Object.assign({}, DEFAULT_CONFIG);
    }

    function persistConfig() {
        try {
            localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg));
        } catch (e) {}
    }

    function runCmd(bin, args, timeout = 5000) {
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

    async function detectTools() {
        const [makemkv, handbrake, ffprobe] = await Promise.all([
            whichBin(['makemkvcon', 'makemkv.makemkvcon']),
            whichBin(['HandBrakeCLI']),
            whichBin(['ffprobe'])
        ]);
        tools = { makemkv, handbrake, ffprobe };

        const wrap = document.getElementById('rip-deps-badges');
        if (wrap) {
            wrap.innerHTML = [
                { label: 'MakeMKV', ok: Boolean(makemkv) },
                { label: 'HandBrakeCLI', ok: Boolean(handbrake) },
                { label: 'ffprobe', ok: Boolean(ffprobe) }
            ].map(t => `<span class="dep-pill ${t.ok ? 'ready' : 'error'}"><span class="dot"></span>${t.label}</span>`).join('');
        }

        const mkvStatus = document.getElementById('tool-makemkv-status');
        const hbStatus = document.getElementById('tool-handbrake-status');
        const mkvBtn = document.getElementById('btn-install-makemkv');
        const hbBtn = document.getElementById('btn-install-handbrake');
        if (mkvStatus) mkvStatus.textContent = makemkv ? `Installed (${makemkv})` : 'Not installed';
        if (hbStatus) hbStatus.textContent = handbrake ? `Installed (${handbrake})${ffprobe ? ' • ffprobe ready' : ' • ffprobe missing'}` : 'Not installed';
        if (mkvBtn) mkvBtn.textContent = makemkv ? 'Update' : 'Install';
        if (hbBtn) hbBtn.textContent = handbrake ? 'Update' : 'Install';

        updateStartButtonsState();
    }

    function updateStartButtonsState() {
        const movieBtn = document.getElementById('btn-start-movie');
        const tvBtn = document.getElementById('btn-start-tv');
        const busy = Boolean(activeJob);
        const missingTools = !tools.makemkv || !tools.handbrake;
        const canStart = !busy && !missingTools && discReady;

        if (movieBtn) {
            movieBtn.disabled = !canStart;
            movieBtn.textContent = busy
                ? 'Ripping...'
                : (missingTools ? 'Install Tools First' : (discReady ? 'Start Movie Rip' : 'Insert a Disc to Start'));
        }
        if (tvBtn) {
            tvBtn.disabled = !canStart;
            tvBtn.textContent = busy
                ? 'Ripping...'
                : (missingTools ? 'Install Tools First' : (discReady ? 'Start TV Rip' : 'Insert a Disc to Start'));
        }
    }

    function getActiveTempDir() {
        return cfg.useAltTemp ? cfg.tempAlt : cfg.tempMain;
    }

    async function getFreeSpaceStr(targetPath) {
        let check = targetPath;
        if (!fs.existsSync(check)) check = path.dirname(check);
        if (!fs.existsSync(check)) return 'n/a';
        const res = await runCmd('df', ['-h', check], 2500);
        if (res.ok) {
            const lines = res.stdout.trim().split('\n');
            if (lines.length >= 2) {
                const cols = lines[1].trim().split(/\s+/);
                if (cols[3]) return `${cols[3]} free`;
            }
        }
        return 'n/a';
    }

    async function refreshDriveAndSpace() {
        const dev = ['/dev/sr0', '/dev/cdrom', '/dev/dvd'].find(d => {
            try { return fs.existsSync(d); } catch (e) { return false; }
        });

        const badge = document.getElementById('rip-disc-badge');
        const text = document.getElementById('rip-disc-text');

        if (!dev) {
            discReady = false;
            lastDiscMediaKey = '';
            if (badge) badge.className = 'badge';
            if (text) text.textContent = 'No optical drive';
        } else {
            // Query kernel udev properties directly — accurate in real time for tray/media state
            const udevRes = await runCmd('udevadm', ['info', '--query=property', `--name=${dev}`], 2500);
            const props = {};
            if (udevRes.ok && udevRes.stdout) {
                udevRes.stdout.split('\n').forEach(line => {
                    const idx = line.indexOf('=');
                    if (idx > 0) props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
                });
            }

            const hasMedia = props.ID_CDROM_MEDIA === '1';
            let label = (props.ID_FS_LABEL || '').replace(/_/g, ' ').trim();
            if (hasMedia && !label) {
                const lbRes = await runCmd('lsblk', ['-no', 'LABEL', dev], 2000);
                if (lbRes.ok) label = lbRes.stdout.trim().split('\n')[0].replace(/_/g, ' ').trim();
            }

            let mediaType = '';
            if (props.ID_CDROM_MEDIA_BD === '1') mediaType = 'Blu-Ray';
            else if (props.ID_CDROM_MEDIA_DVD === '1') mediaType = 'DVD';
            else if (props.ID_CDROM_MEDIA_CD === '1') mediaType = 'CD';

            discReady = hasMedia;
            if (hasMedia) {
                const display = label
                    ? (mediaType ? `${label} (${mediaType})` : label)
                    : (mediaType ? `${mediaType} Disc` : 'Disc inserted');
                if (badge) badge.className = 'badge ready';
                if (text) text.textContent = display;

                // Auto-select Blu-Ray vs DVD format when a new disc is inserted
                const mediaKey = `${label}|${mediaType}`;
                if (mediaKey !== lastDiscMediaKey) {
                    lastDiscMediaKey = mediaKey;
                    if (mediaType === 'Blu-Ray') window.selectMovieFormat('b');
                    else if (mediaType === 'DVD') window.selectMovieFormat('d');
                }
            } else {
                lastDiscMediaKey = '';
                if (badge) badge.className = 'badge warn';
                if (text) text.textContent = 'No disc inserted';
            }
        }

        const tempDir = getActiveTempDir();
        const free = await getFreeSpaceStr(tempDir);
        const sumEl = document.getElementById('rip-temp-summary');
        const tempBtn = document.getElementById('rip-btn-temp');
        if (sumEl) sumEl.textContent = `Temp: ${tempDir} (${free})`;
        if (tempBtn) tempBtn.textContent = cfg.useAltTemp ? 'Temp: Alt' : 'Temp: Main';

        updateStartButtonsState();
    }

    function appendLog(line) {
        if (!line) return;
        logLines.push(line);
        if (logLines.length > 260) logLines = logLines.slice(-260);
        const pre = document.getElementById('rip-log-box');
        if (pre) {
            pre.textContent = logLines.join('\n');
            pre.scrollTop = pre.scrollHeight;
        }
    }

    function setProgress(stepText, pct) {
        const panel = document.getElementById('panel-progress');
        const title = document.getElementById('rip-step-title');
        const pctEl = document.getElementById('rip-pct-label');
        const fill = document.getElementById('rip-progress-fill');
        if (panel) panel.style.display = 'flex';
        if (title && stepText) title.textContent = stepText;
        if (typeof pct === 'number' && Number.isFinite(pct)) {
            const clamped = Math.max(0, Math.min(100, pct));
            if (pctEl) pctEl.textContent = `${clamped.toFixed(1)}%`;
            if (fill) fill.style.width = `${clamped}%`;
        }
    }

    function setResultBanner(kind, message) {
        const el = document.getElementById('rip-result-banner');
        if (!el) return;
        if (!kind) {
            el.className = 'result-banner';
            el.textContent = '';
            return;
        }
        el.className = `result-banner ${kind}`;
        el.textContent = message;
    }

    function setBusy(busy) {
        ['rip-btn-temp', 'rip-btn-eject', 'btn-install-all-tools', 'btn-install-makemkv', 'btn-install-handbrake'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = busy;
        });
        const cancelBtn = document.getElementById('btn-cancel-rip');
        if (cancelBtn) cancelBtn.style.display = busy ? '' : 'none';
        const discArt = document.getElementById('rip-disc-art');
        if (discArt) discArt.classList.toggle('is-ripping', Boolean(busy));
        updateStartButtonsState();
    }

    function spawnTracked(bin, args, onLine) {
        return new Promise((resolve) => {
            if (activeJob && activeJob.cancelled) {
                resolve({ ok: false, code: -1, cancelled: true });
                return;
            }
            const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            if (activeJob) activeJob.proc = child;

            let bufOut = '';
            let bufErr = '';
            const pump = (chunk, isErr) => {
                const text = chunk.toString('utf8');
                if (isErr) bufErr += text;
                else bufOut += text;
                const combined = (isErr ? bufErr : bufOut).split(/[\r\n]+/);
                const remainder = combined.pop() || '';
                if (isErr) bufErr = remainder;
                else bufOut = remainder;
                combined.forEach(line => {
                    const clean = line.trim();
                    if (clean && typeof onLine === 'function') onLine(clean);
                });
            };

            child.stdout.on('data', d => pump(d, false));
            child.stderr.on('data', d => pump(d, true));
            child.on('error', (err) => {
                appendLog(`Error launching ${bin}: ${err.message}`);
                resolve({ ok: false, code: -1, error: err.message });
            });
            child.on('close', (code) => {
                if (activeJob && activeJob.proc === child) activeJob.proc = null;
                resolve({ ok: code === 0 && !(activeJob && activeJob.cancelled), code, cancelled: Boolean(activeJob && activeJob.cancelled) });
            });
        });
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

    async function probeDurationMin(filepath) {
        if (!tools.ffprobe) return null;
        const res = await runCmd(tools.ffprobe, [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            filepath
        ], 6000);
        if (!res.ok) return null;
        const secs = parseFloat(res.stdout.trim());
        return Number.isFinite(secs) && secs > 0 ? secs / 60 : null;
    }

    function detectNextEpisode(seasonDir, seasonNum) {
        let highest = 0;
        try {
            if (fs.existsSync(seasonDir)) {
                const re = new RegExp(`S0*${parseInt(seasonNum, 10)}E(\\d+)`, 'i');
                for (const name of fs.readdirSync(seasonDir)) {
                    const m = name.match(re);
                    if (m) {
                        const ep = parseInt(m[1], 10);
                        if (ep > highest) highest = ep;
                    }
                }
            }
        } catch (e) {}
        return highest + 1;
    }

    function cleanTempDir(dir) {
        try {
            for (const f of fs.readdirSync(dir)) {
                const full = path.join(dir, f);
                if (fs.statSync(full).isFile()) fs.unlinkSync(full);
            }
        } catch (e) {}
    }

    async function doEjectDisc() {
        let res = await runCmd('eject', ['/dev/cdrom'], 6000);
        if (!res.ok) res = await runCmd('eject', [], 6000);
        appendLog(res.ok ? '✓ Disc ejected' : '! Could not eject disc automatically');
        setTimeout(refreshDriveAndSpace, 800);
        return res.ok;
    }

    // --- UI Actions ---
    window.switchRipTab = function (tab) {
        const titles = { movie: 'Movie', tv: 'TV Show', paths: 'Paths & Tools' };
        const heading = document.getElementById('rip-view-heading');
        if (heading) heading.textContent = titles[tab] || 'RipDisc';
        ['movie', 'tv', 'paths'].forEach(t => {
            const btn = document.getElementById(`tab-${t}`);
            const panel = document.getElementById(`panel-${t}`);
            if (btn) btn.classList.toggle('active', t === tab);
            if (panel) panel.style.display = t === tab ? 'flex' : 'none';
        });
    };

    window.selectMovieFormat = function (fmt) {
        movieFormat = fmt === 'd' ? 'd' : 'b';
        document.getElementById('fmt-bluray')?.classList.toggle('active', movieFormat === 'b');
        document.getElementById('fmt-dvd')?.classList.toggle('active', movieFormat === 'd');
        window.updateMoviePreview();
    };

    window.updateMoviePreview = function () {
        const movie = (document.getElementById('movie-title')?.value || '').trim();
        const year = (document.getElementById('movie-year')?.value || '').trim();
        const quality = movieFormat === 'b' ? '- 1080p' : '- 480p';
        const fileEl = document.getElementById('movie-preview-file');
        const destEl = document.getElementById('movie-preview-dest');
        if (!movie) {
            if (fileEl) fileEl.textContent = 'Enter a movie title';
            if (destEl) destEl.textContent = cfg.movieLib;
            return;
        }
        const formatted = `${movie} ${year} ${quality}`.replace(/\s+/g, ' ').trim().toLowerCase().replace(/_/g, ' ');
        if (fileEl) fileEl.textContent = `${formatted}.mkv`;
        if (destEl) destEl.textContent = year ? path.join(cfg.movieLib, year) : cfg.movieLib;
    };

    window.onTvMetaChange = function () {
        const show = (document.getElementById('tv-show')?.value || '').trim();
        const season = (document.getElementById('tv-season')?.value || '').trim();
        const epInput = document.getElementById('tv-start-ep');
        if (show && season && /^\d+$/.test(season) && epInput) {
            const seasonFolder = path.join(cfg.tvLib, show, `Season ${parseInt(season, 10)}`);
            const nextEp = detectNextEpisode(seasonFolder, season);
            epInput.placeholder = `Auto (${nextEp})`;
        }
        window.updateTvPreview();
    };

    window.updateTvPreview = function () {
        const show = (document.getElementById('tv-show')?.value || '').trim();
        const seasonRaw = (document.getElementById('tv-season')?.value || '').trim();
        const epRaw = (document.getElementById('tv-start-ep')?.value || '').trim();
        const fileEl = document.getElementById('tv-preview-file');
        const destEl = document.getElementById('tv-preview-dest');
        if (!show || !/^\d+$/.test(seasonRaw)) {
            if (fileEl) fileEl.textContent = 'Enter show name and season number';
            if (destEl) destEl.textContent = cfg.tvLib;
            return;
        }
        const seasonNum = parseInt(seasonRaw, 10);
        const seasonFolder = path.join(cfg.tvLib, show, `Season ${seasonNum}`);
        const epNum = /^\d+$/.test(epRaw) ? parseInt(epRaw, 10) : detectNextEpisode(seasonFolder, seasonNum);
        const sPad = String(seasonNum).padStart(2, '0');
        const ePad = String(epNum).padStart(2, '0');
        if (fileEl) fileEl.textContent = `${show} - S${sPad}E${ePad}.mkv ...`;
        if (destEl) destEl.textContent = seasonFolder;
    };

    window.toggleTempDrive = function () {
        cfg.useAltTemp = !cfg.useAltTemp;
        persistConfig();
        refreshDriveAndSpace();
    };

    window.ejectOpticalDisc = async function () {
        await doEjectDisc();
    };

    window.saveRipPaths = function () {
        cfg.movieLib = (document.getElementById('cfg-movie-lib')?.value || '').trim() || DEFAULT_CONFIG.movieLib;
        cfg.tvLib = (document.getElementById('cfg-tv-lib')?.value || '').trim() || DEFAULT_CONFIG.tvLib;
        cfg.tempMain = (document.getElementById('cfg-temp-main')?.value || '').trim() || DEFAULT_CONFIG.tempMain;
        cfg.tempAlt = (document.getElementById('cfg-temp-alt')?.value || '').trim() || DEFAULT_CONFIG.tempAlt;
        persistConfig();
        window.updateMoviePreview();
        window.updateTvPreview();
        refreshDriveAndSpace();
        setProgress('Paths Saved', 100);
        setResultBanner('success', 'Library and temporary directory paths saved.');
        setBusy(false);
    };

    window.resetRipPaths = function () {
        cfg = Object.assign({}, DEFAULT_CONFIG);
        persistConfig();
        syncPathsForm();
        window.updateMoviePreview();
        window.updateTvPreview();
        refreshDriveAndSpace();
    };

    window.cancelActiveRip = function () {
        if (!activeJob) return;
        activeJob.cancelled = true;
        if (activeJob.proc) {
            try { activeJob.proc.kill('SIGTERM'); } catch (e) {}
        }
        appendLog('! Rip cancelled by user.');
    };

    function syncPathsForm() {
        const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
        setVal('cfg-movie-lib', cfg.movieLib);
        setVal('cfg-tv-lib', cfg.tvLib);
        setVal('cfg-temp-main', cfg.tempMain);
        setVal('cfg-temp-alt', cfg.tempAlt);
    }

    // --- MakeMKV Key Management ---
    function getMakeMkvConfPaths() {
        const home = os.homedir();
        const paths = [path.join(home, '.MakeMKV', 'settings.conf')];
        const snapCurrent = path.join(home, 'snap', 'makemkv', 'current');
        if (fs.existsSync(snapCurrent)) {
            paths.push(path.join(snapCurrent, '.MakeMKV', 'settings.conf'));
        }
        return paths;
    }

    function loadMakeMkvKeyUi() {
        const input = document.getElementById('cfg-makemkv-key');
        const badge = document.getElementById('makemkv-key-badge');
        let foundKey = '';
        for (const p of getMakeMkvConfPaths()) {
            try {
                if (fs.existsSync(p)) {
                    const content = fs.readFileSync(p, 'utf8');
                    const m = content.match(/^\s*app_Key\s*=\s*"([^"]*)"/m);
                    if (m && m[1].trim()) {
                        foundKey = m[1].trim();
                        break;
                    }
                }
            } catch (e) {}
        }
        if (input) input.value = foundKey;
        if (badge) {
            badge.className = `dep-pill ${foundKey ? 'ready' : ''}`;
            badge.innerHTML = `<span class="dot"></span>${foundKey ? 'Key Configured' : 'No Key Set'}`;
        }
    }

    window.toggleMakeMkvKeyVis = function () {
        const input = document.getElementById('cfg-makemkv-key');
        const btn = document.getElementById('btn-toggle-key-vis');
        if (!input || !btn) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? 'Hide' : 'Show';
    };

    window.saveMakeMkvKey = function () {
        const input = document.getElementById('cfg-makemkv-key');
        if (!input) return;
        const key = input.value.trim().replace(/["\r\n]/g, '');
        input.value = key;

        const targets = getMakeMkvConfPaths();
        let written = 0;
        for (const confPath of targets) {
            try {
                fs.mkdirSync(path.dirname(confPath), { recursive: true, mode: 0o700 });
                let content = fs.existsSync(confPath) ? fs.readFileSync(confPath, 'utf8') : '';
                if (/^\s*app_Key\s*=.*$/m.test(content)) {
                    content = content.replace(/^\s*app_Key\s*=.*$/m, `app_Key = "${key}"`);
                } else {
                    if (content.length > 0 && !content.endsWith('\n')) content += '\n';
                    content += `app_Key = "${key}"\n`;
                }
                fs.writeFileSync(confPath, content, { mode: 0o600 });
                written++;
            } catch (e) {}
        }

        loadMakeMkvKeyUi();
        setProgress('MakeMKV Key', 100);
        if (written > 0) {
            setResultBanner('success', key ? `MakeMKV key saved (${written} config file${written === 1 ? '' : 's'} updated).` : 'MakeMKV key cleared.');
        } else {
            setResultBanner('error', 'Failed to write MakeMKV settings.conf.');
        }
        setBusy(false);
    };

    function fetchHttpsText(url, redirectsLeft = 4) {
        return new Promise((resolve, reject) => {
            const req = https.get(url, {
                headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) StreamingDevice-RipDisc/1.6' }
            }, (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                    res.resume();
                    const nextUrl = new URL(res.headers.location, url).toString();
                    fetchHttpsText(nextUrl, redirectsLeft - 1).then(resolve, reject);
                    return;
                }
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    res.resume();
                    reject(new Error(`HTTP ${res.statusCode} fetching MakeMKV forum`));
                    return;
                }
                let data = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => resolve(data));
            });
            req.setTimeout(10000, () => {
                req.destroy();
                reject(new Error('Timed out fetching MakeMKV beta key.'));
            });
            req.on('error', reject);
        });
    }

    window.fetchLatestMakeMkvKey = async function () {
        const btn = document.getElementById('btn-fetch-makemkv-key');
        const input = document.getElementById('cfg-makemkv-key');
        if (btn) { btn.disabled = true; btn.textContent = 'Fetching...'; }
        setProgress('Fetching Latest MakeMKV Beta Key...', 35);
        setResultBanner('', '');

        try {
            const html = await fetchHttpsText('https://forum.makemkv.com/forum/viewtopic.php?f=5&t=1053');
            const codeMatch = html.match(/<code[^>]*>\s*(T-[A-Za-z0-9@_+=-]{40,100})\s*<\/code>/i);
            const fallbackMatch = !codeMatch ? html.match(/\b(T-[A-Za-z0-9@_+=-]{50,100})\b/) : null;
            const key = (codeMatch && codeMatch[1]) || (fallbackMatch && fallbackMatch[1]) || '';
            if (!key) {
                throw new Error('Could not find a beta key on the MakeMKV forum page (the key may be pending renewal).');
            }
            if (input) input.value = key;
            window.saveMakeMkvKey();
            appendLog(`✓ Pulled latest MakeMKV beta key from forum.makemkv.com`);
            setResultBanner('success', '✓ Pulled and saved the latest MakeMKV beta key.');
        } catch (err) {
            setProgress('Fetch Failed', 0);
            setResultBanner('error', err.message || 'Could not fetch MakeMKV beta key.');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Fetch Latest Key'; }
        }
    };

    // --- Install / Update MakeMKV & HandBrakeCLI ---
    window.installOrUpdateTool = async function (action) {
        if (activeJob) return;
        const labels = {
            'install-makemkv': 'Installing / Updating MakeMKV...',
            'install-handbrake': 'Installing / Updating HandBrakeCLI & ffprobe...',
            'install-all': 'Installing / Updating MakeMKV & HandBrakeCLI...'
        };
        logLines = [];
        setResultBanner('', '');
        activeJob = { proc: null, cancelled: false };
        setBusy(true);
        setProgress(labels[action] || 'Updating tools...', 15);
        appendLog(labels[action] || action);

        const onHelperLog = (_e, payload) => {
            if (payload && payload.pluginId === 'rip-disc' && payload.line) {
                appendLog(payload.line);
            }
        };
        if (ipcRenderer) ipcRenderer.on('plugin-helper-log', onHelperLog);

        try {
            if (!ipcRenderer) throw new Error('Electron IPC unavailable.');
            const res = await ipcRenderer.invoke('run-plugin-helper', {
                pluginId: 'rip-disc',
                scriptName: 'rip-disc-helper.sh',
                args: [action]
            });
            if (res && res.ok) {
                setProgress('Tools Ready', 100);
                setResultBanner('success', '✓ Tools installed / updated successfully.');
            } else {
                const errText = (res && (res.stderr || res.stdout)) || 'Permission denied. Re-run install.sh to authorize rip-disc-helper.sh in sudoers.';
                appendLog(errText);
                setResultBanner('error', errText.split('\n')[0]);
            }
        } catch (err) {
            appendLog(`✗ ${err.message}`);
            setResultBanner('error', err.message || 'Tool install/update failed.');
        } finally {
            if (ipcRenderer) ipcRenderer.removeListener('plugin-helper-log', onHelperLog);
            activeJob = null;
            setBusy(false);
            await detectTools();
        }
    };

    // --- Rip Pipelines ---
    window.startMovieRip = async function () {
        if (activeJob) return;
        const movie = (document.getElementById('movie-title')?.value || '').trim();
        const year = (document.getElementById('movie-year')?.value || '').trim();
        if (!movie || !year) {
            setProgress('Missing Info', 0);
            setResultBanner('error', 'Please enter both Movie Title and Release Year.');
            return;
        }
        if (!tools.makemkv || !tools.handbrake) {
            setProgress('Missing Dependencies', 0);
            setResultBanner('error', 'MakeMKV (makemkvcon) and HandBrakeCLI must be installed on this device.');
            return;
        }
        await refreshDriveAndSpace();
        if (!discReady) {
            setProgress('No Disc Detected', 0);
            setResultBanner('error', 'No disc recognized in drive — insert a disc and try again.');
            return;
        }

        const quality = movieFormat === 'b' ? '- 1080p' : '- 480p';
        const formatted = `${movie} ${year} ${quality}`.replace(/\s+/g, ' ').trim().toLowerCase().replace(/_/g, ' ');
        const tempDir = getActiveTempDir();
        const outFile = path.join(tempDir, `${formatted}.mkv`);
        const yearDir = path.join(cfg.movieLib, year);

        fs.mkdirSync(tempDir, { recursive: true });
        logLines = [];
        setResultBanner('', '');
        activeJob = { proc: null, cancelled: false };
        setBusy(true);
        const startMs = Date.now();

        try {
            // Step 1: MakeMKV
            setProgress('[1/5] Extracting tracks with MakeMKV...', 2);
            appendLog(`Starting MakeMKV -> ${tempDir}`);
            const mkvRes = await spawnTracked(tools.makemkv, ['-r', '--progress=-same', 'mkv', 'disc:0', 'all', tempDir], (line) => {
                if (line.startsWith('PRGV:')) {
                    const parts = line.slice(5).split(',').map(Number);
                    if (parts.length >= 3 && parts[2] > 0) {
                        const pct = (parts[1] / parts[2]) * 45;
                        setProgress('[1/5] Extracting tracks with MakeMKV...', pct);
                    }
                } else if (line.startsWith('MSG:')) {
                    const m = line.match(/"([^"]+)"/);
                    if (m) appendLog(m[1]);
                }
            });
            if (!mkvRes.ok) throw new Error(mkvRes.cancelled ? 'Rip cancelled.' : 'MakeMKV extraction failed.');

            // Step 2: Select largest MKV
            setProgress('[2/5] Selecting main feature...', 48);
            const mkvs = fs.readdirSync(tempDir)
                .filter(f => f.toLowerCase().endsWith('.mkv'))
                .map(f => ({ name: f, full: path.join(tempDir, f), size: fs.statSync(path.join(tempDir, f)).size }))
                .sort((a, b) => b.size - a.size);
            if (mkvs.length === 0) throw new Error('No MKV tracks found after MakeMKV extraction.');
            const mainFile = mkvs[0].full;
            appendLog(`Keeping main feature: ${mkvs[0].name} (${(mkvs[0].size / 1e9).toFixed(2)} GB)`);
            for (let i = 1; i < mkvs.length; i++) {
                try { fs.unlinkSync(mkvs[i].full); } catch (e) {}
            }

            // Step 3: Eject disc
            setProgress('[3/5] Ejecting disc...', 50);
            await doEjectDisc();

            // Step 4: HandBrakeCLI
            setProgress('[4/5] Transcoding with HandBrakeCLI...', 52);
            appendLog(`HandBrakeCLI -> ${formatted}.mkv`);
            const hbRes = await spawnTracked(tools.handbrake, [
                '-i', mainFile,
                '-o', outFile,
                '--all-subtitles',
                '--audio', '1,1,2,3,4,5,6,7,8,9,10,11'
            ], (line) => {
                const m = line.match(/,\s*(\d+(?:\.\d+)?)\s*%/);
                if (m) {
                    const hbPct = parseFloat(m[1]);
                    setProgress(`[4/5] Transcoding with HandBrakeCLI (${hbPct.toFixed(1)}%)...`, 50 + (hbPct * 0.45));
                } else if (/Encoding:|Encode done|error/i.test(line)) {
                    appendLog(line);
                }
            });
            if (!hbRes.ok) throw new Error(hbRes.cancelled ? 'Rip cancelled.' : 'HandBrakeCLI transcoding failed.');

            // Step 5: Move to library & clean temp
            setProgress('[5/5] Moving to Movies library & cleaning up...', 97);
            const finalPath = await moveFileSafe(outFile, yearDir);
            cleanTempDir(tempDir);
            const mins = ((Date.now() - startMs) / 60000).toFixed(1);
            appendLog(`✓ Moved to ${finalPath}`);
            setProgress('Complete', 100);
            setResultBanner('success', `✓ Complete: ${formatted}.mkv (${mins} min) → ${yearDir}`);
        } catch (err) {
            appendLog(`✗ ${err.message}`);
            setResultBanner('error', err.message || 'Rip failed.');
        } finally {
            activeJob = null;
            setBusy(false);
            refreshDriveAndSpace();
        }
    };

    window.startTvRip = async function () {
        if (activeJob) return;
        const show = (document.getElementById('tv-show')?.value || '').trim();
        const seasonRaw = (document.getElementById('tv-season')?.value || '').trim();
        const epRaw = (document.getElementById('tv-start-ep')?.value || '').trim();
        const filterChoice = document.getElementById('tv-filter')?.value || '1';

        if (!show || !/^\d+$/.test(seasonRaw)) {
            setProgress('Missing Info', 0);
            setResultBanner('error', 'Please enter both Show Name and a numeric Season Number.');
            return;
        }
        if (!tools.makemkv || !tools.handbrake) {
            setProgress('Missing Dependencies', 0);
            setResultBanner('error', 'MakeMKV (makemkvcon) and HandBrakeCLI must be installed on this device.');
            return;
        }
        await refreshDriveAndSpace();
        if (!discReady) {
            setProgress('No Disc Detected', 0);
            setResultBanner('error', 'No disc recognized in drive — insert a disc and try again.');
            return;
        }

        const seasonNum = parseInt(seasonRaw, 10);
        const seasonFolder = path.join(cfg.tvLib, show, `Season ${seasonNum}`);
        let epNum = /^\d+$/.test(epRaw) ? parseInt(epRaw, 10) : detectNextEpisode(seasonFolder, seasonNum);
        const startEp = epNum;
        const sPad = String(seasonNum).padStart(2, '0');
        const minMin = filterChoice === '1' ? 15 : (filterChoice === '2' ? 35 : 0);
        const maxMin = filterChoice === '1' ? 35 : (filterChoice === '2' ? 65 : 0);

        const tempDir = getActiveTempDir();
        fs.mkdirSync(tempDir, { recursive: true });
        fs.mkdirSync(seasonFolder, { recursive: true });

        logLines = [];
        setResultBanner('', '');
        activeJob = { proc: null, cancelled: false };
        setBusy(true);
        const startMs = Date.now();

        try {
            // Step 1: MakeMKV
            setProgress('[1/4] Extracting tracks with MakeMKV...', 2);
            appendLog(`Starting MakeMKV -> ${tempDir}`);
            const mkvRes = await spawnTracked(tools.makemkv, ['-r', '--progress=-same', 'mkv', 'disc:0', 'all', tempDir], (line) => {
                if (line.startsWith('PRGV:')) {
                    const parts = line.slice(5).split(',').map(Number);
                    if (parts.length >= 3 && parts[2] > 0) {
                        setProgress('[1/4] Extracting tracks with MakeMKV...', (parts[1] / parts[2]) * 40);
                    }
                } else if (line.startsWith('MSG:')) {
                    const m = line.match(/"([^"]+)"/);
                    if (m) appendLog(m[1]);
                }
            });
            if (!mkvRes.ok) throw new Error(mkvRes.cancelled ? 'Rip cancelled.' : 'MakeMKV extraction failed.');

            // Step 2: Eject disc
            setProgress('[2/4] Ejecting disc...', 42);
            await doEjectDisc();

            // Step 3: Filter & encode episodes
            const mkvFiles = fs.readdirSync(tempDir)
                .filter(f => f.toLowerCase().endsWith('.mkv'))
                .sort()
                .map(f => path.join(tempDir, f));

            const matched = [];
            let skipped = 0;
            for (const f of mkvFiles) {
                const dur = await probeDurationMin(f);
                if (minMin > 0 && dur !== null && (dur < minMin || dur > maxMin)) {
                    appendLog(`Skipping ${path.basename(f)} (${dur.toFixed(1)}m)`);
                    skipped++;
                } else {
                    matched.push({ file: f, dur });
                }
            }

            let processed = 0;
            for (let i = 0; i < matched.length; i++) {
                if (activeJob.cancelled) throw new Error('Rip cancelled.');
                const item = matched[i];
                const ePad = String(epNum).padStart(2, '0');
                const outName = `${show} - S${sPad}E${ePad}.mkv`;
                const outFile = path.join(tempDir, outName);
                const durNote = item.dur !== null ? ` (${item.dur.toFixed(1)}m)` : '';
                appendLog(`Encoding ${outName}${durNote}...`);

                const basePct = 45 + (i / Math.max(1, matched.length)) * 50;
                const spanPct = 50 / Math.max(1, matched.length);
                const hbRes = await spawnTracked(tools.handbrake, [
                    '-i', item.file,
                    '-o', outFile,
                    '--all-subtitles',
                    '--audio', '1,1,2,3,4,5,6,7,8,9,10,11'
                ], (line) => {
                    const m = line.match(/,\s*(\d+(?:\.\d+)?)\s*%/);
                    if (m) {
                        const epPct = parseFloat(m[1]);
                        setProgress(`[3/4] Encoding ${outName} (${i + 1}/${matched.length} • ${epPct.toFixed(1)}%)...`, basePct + (epPct / 100) * spanPct);
                    }
                });
                if (!hbRes.ok) throw new Error(hbRes.cancelled ? 'Rip cancelled.' : `HandBrakeCLI failed on ${outName}.`);

                await moveFileSafe(outFile, seasonFolder);
                appendLog(`✓ ${outName} moved to ${seasonFolder}`);
                epNum++;
                processed++;
            }

            // Step 4: Cleanup
            setProgress('[4/4] Cleaning up temporary files...', 98);
            if (processed > 0) {
                cleanTempDir(tempDir);
            } else {
                appendLog(`! No tracks matched filter — temp files kept in ${tempDir}`);
            }

            const mins = ((Date.now() - startMs) / 60000).toFixed(1);
            const startPad = String(startEp).padStart(2, '0');
            const endPad = String(epNum - 1).padStart(2, '0');
            const rangeStr = processed > 1 ? `S${sPad}E${startPad}–E${endPad}` : (processed === 1 ? `S${sPad}E${startPad}` : '0 episodes');
            setProgress('Complete', 100);
            setResultBanner(processed > 0 ? 'success' : 'error', `${processed > 0 ? '✓' : '!'} ${show} — ${rangeStr} (${processed} encoded, ${skipped} skipped • ${mins} min)`);
            window.onTvMetaChange();
        } catch (err) {
            appendLog(`✗ ${err.message}`);
            setResultBanner('error', err.message || 'TV rip failed.');
        } finally {
            activeJob = null;
            setBusy(false);
            refreshDriveAndSpace();
        }
    };

    // Init
    syncPathsForm();
    loadMakeMkvKeyUi();
    window.updateMoviePreview();
    window.updateTvPreview();
    detectTools();
    refreshDriveAndSpace();
    setInterval(() => {
        if (!activeJob) refreshDriveAndSpace();
    }, 4000);
})();

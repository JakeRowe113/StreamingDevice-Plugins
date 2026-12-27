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
        useAltTemp: false,
        enable4k: false,
        uhdMode: 'encode', // 'encode' | 'remux'
        hwAccel: 'auto',   // 'auto' | 'cpu'
        bgmVolume: 0.35,
        bgmMuted: false
    };

    let cfg = loadConfig();
    let currentStep = 'step-mode';
    let ripMode = 'movie'; // 'movie' | 'tv'
    let movieFormat = 'b'; // 'u' = 4K UHD 2160p, 'b' = Blu-Ray 1080p, 'd' = DVD 480p
    let tvFilter = '1';    // '1' = 15-35m, '2' = 35-65m, '3' = all
    let activeJob = null;
    let queueMode = false;
    let currentDiscEjected = false;
    let currentDriveAvailable = false;
    let currentQueuedJob = null;
    let currentQueuedJobs = [];
    let discReady = false;
    let discDisplayLabel = 'No disc inserted';
    let discRawLabel = '';
    let driveCaps = { model: '', dvd: true, bluray: true, uhdNative: false };
    let lastSuggestedDiscKey = '';
    let lastDiscMediaKey = '';
    let scannedTitles = [];
    let scannedDiscKey = '';
    let scannedMinLength = 300;
    let scannedRecommendedId = null;
    let selectedTitleIds = [];
    let scanningTitles = false;
    let tools = { makemkv: null, handbrake: null, ffprobe: null };
    let logLines = [];
    let toastTimer = null;
    let currentFailedJob = null;
    let currentPendingTransfer = null;
    let discoveredRecoverableJobs = [];

    function loadConfig() {
        try {
            const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
            if (raw) return Object.assign({}, DEFAULT_CONFIG, JSON.parse(raw));
        } catch (e) {}
        return Object.assign({}, DEFAULT_CONFIG);
    }

    function persistConfig() {
        try { localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg)); } catch (e) {}
    }

    function escapeHtml(s) {
        return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function showToast(msg) {
        const el = document.getElementById('rip-toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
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

    // === WIZARD NAVIGATION ===
    window.goStep = function (nextId, direction = 'forward') {
        const prevEl = document.getElementById(currentStep);
        const nextEl = document.getElementById(nextId);
        if (!nextEl) return;
        const isBack = direction === 'back';

        if (prevEl && prevEl !== nextEl) {
            prevEl.classList.remove('active', 'exit-forward', 'exit-back', 'from-back');
            prevEl.classList.add(isBack ? 'exit-back' : 'exit-forward');
            setTimeout(() => prevEl.classList.remove('exit-forward', 'exit-back'), 560);
        }

        currentStep = nextId;
        nextEl.classList.remove('exit-forward', 'exit-back', 'active');
        if (isBack) nextEl.classList.add('from-back');
        else nextEl.classList.remove('from-back');
        // Force reflow so directional start transform takes effect before animating to active
        void nextEl.offsetWidth;
        requestAnimationFrame(() => {
            nextEl.classList.remove('from-back');
            nextEl.classList.add('active');
        });

        // Update persistent disc & ambient backdrop state
        const isInnerPrompt = nextId !== 'step-mode' && nextId !== 'step-select-tracks' && nextId !== 'step-ripping' && nextId !== 'step-done';
        document.body.classList.toggle('step-inner-prompt', isInnerPrompt);
        document.body.classList.toggle('state-track-select', nextId === 'step-select-tracks');
        document.body.classList.toggle('state-ripping', nextId === 'step-ripping');
        document.body.classList.toggle('state-done', nextId === 'step-done');
        if (nextId !== 'step-done') document.body.classList.remove('state-done-ok');
        if (nextId !== 'step-ripping') {
            ['reading', 'ejecting', 'transcoding', 'moving', 'cleaning'].forEach(p => {
                document.body.classList.remove(`rip-phase-${p}`);
            });
            document.body.classList.remove('rip-disc-active', 'rip-queue-reading');
        }

        // Auto-focus & select input on text steps if using keyboard/mouse
        setTimeout(() => {
            const inp = nextEl.querySelector('input.hero-input');
            if (inp && !document.body.classList.contains('gp-nav-active')) {
                try {
                    inp.focus();
                    if (inp.value && typeof inp.select === 'function') inp.select();
                } catch (e) {}
            }
        }, 180);

        if (nextId === 'step-confirm') renderConfirmSummary();
    };

    function parseDiscNameSuggestion(rawLabel) {
        const raw = String(rawLabel || '').trim();
        if (!raw) return { title: '', year: '', season: '' };
        let cleaned = raw.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();

        // Extract optional 4-digit year (1920-2039)
        let year = '';
        const ym = cleaned.match(/\b(19[2-9]\d|20[0-3]\d)\b/);
        if (ym) {
            year = ym[1];
            cleaned = cleaned.replace(ym[0], ' ');
        }

        // Extract optional season token (S1, S02, SEASON 3)
        let season = '';
        const sm = cleaned.match(/\b(?:season\s*|s0?)(\d{1,2})\b/i);
        if (sm) {
            season = String(parseInt(sm[1], 10));
            cleaned = cleaned.replace(sm[0], ' ');
        }

        // Strip common disc suffixes (D1, DISC 2, BD, DVD, NTSC, PAL, 1080P, etc.)
        cleaned = cleaned
            .replace(/\b(?:disc|disk|d)\s*\d+\b/gi, ' ')
            .replace(/\b(?:bd|bluray|blu\s*ray|dvd|uhd|4k|1080p|480p|ntsc|pal|widescreen|fullscreen|ws|fs|r1|us|uk)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const smallWords = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'nor', 'of', 'on', 'or', 'per', 'the', 'to', 'vs']);
        const title = cleaned
            .toLowerCase()
            .split(' ')
            .filter(Boolean)
            .map((w, idx, arr) => {
                if (idx > 0 && idx < arr.length - 1 && smallWords.has(w)) return w;
                return w.charAt(0).toUpperCase() + w.slice(1);
            })
            .join(' ');

        return { title, year, season };
    }

    function applyDiscSuggestionForMode(mode) {
        const isMovie = mode === 'movie';
        const inputEl = document.getElementById(isMovie ? 'movie-title' : 'tv-show');
        const hintEl = document.getElementById(isMovie ? 'movie-title-hint' : 'tv-show-hint');
        if (!inputEl) return;

        const suggestion = parseDiscNameSuggestion(discRawLabel);
        const sugKey = `${mode}|${discRawLabel}`;

        if (suggestion.title) {
            if (!inputEl.value.trim() || lastSuggestedDiscKey !== sugKey) {
                inputEl.value = suggestion.title;
                lastSuggestedDiscKey = sugKey;
            }
            if (isMovie && suggestion.year) {
                const yearEl = document.getElementById('movie-year');
                if (yearEl && !yearEl.value.trim()) yearEl.value = suggestion.year;
            }
            if (!isMovie && suggestion.season) {
                const seasonEl = document.getElementById('tv-season');
                if (seasonEl && !seasonEl.value.trim()) seasonEl.value = suggestion.season;
            }
            if (hintEl) {
                hintEl.textContent = `Pre-filled from disc label "${discRawLabel}" — please verify or edit the title before continuing.`;
                hintEl.style.display = 'block';
            }
        } else if (hintEl) {
            hintEl.style.display = 'none';
        }
    }

    window.chooseRipMode = function (mode) {
        ripMode = mode === 'tv' ? 'tv' : 'movie';
        applyDiscSuggestionForMode(ripMode);
        window.goStep(ripMode === 'movie' ? 'step-movie-title' : 'step-tv-show');
    };

    window.nextFromMovieTitle = function () {
        const val = (document.getElementById('movie-title')?.value || '').trim();
        if (!val) { showToast('Enter a movie title first.'); return; }
        window.goStep('step-movie-year');
    };

    function updateMovieFormatOptionsUi() {
        const showUhd = Boolean(driveCaps.uhdNative || cfg.enable4k);
        const showBd = Boolean(driveCaps.bluray || showUhd);
        const showDvd = Boolean(driveCaps.dvd || (!showBd && !showUhd));

        const uhdBtn = document.getElementById('fmt-uhd');
        const bdBtn = document.getElementById('fmt-bluray');
        const dvdBtn = document.getElementById('fmt-dvd');
        const grid = document.getElementById('movie-format-grid');
        const hint = document.getElementById('movie-format-hint');

        if (uhdBtn) uhdBtn.style.display = showUhd ? 'flex' : 'none';
        if (bdBtn) bdBtn.style.display = showBd ? 'flex' : 'none';
        if (dvdBtn) dvdBtn.style.display = showDvd ? 'flex' : 'none';

        const visibleCount = [showUhd, showBd, showDvd].filter(Boolean).length;
        if (grid) {
            grid.classList.toggle('cols-3', visibleCount >= 3);
            grid.style.gridTemplateColumns = visibleCount === 1 ? 'minmax(0, 320px)' : '';
            grid.style.justifyContent = visibleCount === 1 ? 'center' : '';
        }

        if (!showUhd && movieFormat === 'u') movieFormat = showBd ? 'b' : 'd';
        if (!showBd && movieFormat === 'b') movieFormat = 'd';

        if (uhdBtn) uhdBtn.classList.toggle('selected', movieFormat === 'u');
        if (bdBtn) bdBtn.classList.toggle('selected', movieFormat === 'b');
        if (dvdBtn) dvdBtn.classList.toggle('selected', movieFormat === 'd');

        if (hint) {
            if (driveCaps.model) {
                const caps = [];
                if (showUhd) caps.push('4K UHD');
                if (showBd) caps.push('Blu-Ray');
                if (showDvd) caps.push('DVD');
                hint.textContent = `Drive: ${driveCaps.model} (${caps.join(' • ')})`;
                hint.style.display = 'block';
            } else {
                hint.style.display = 'none';
            }
        }

        // Update Settings drive capability display
        const modelSub = document.getElementById('rip-drive-model-sub');
        const capBadges = document.getElementById('rip-drive-cap-badges');
        const enable4kBox = document.getElementById('cfg-enable-4k');
        const uhdModeSel = document.getElementById('cfg-uhd-mode');
        const hwAccelSel = document.getElementById('cfg-hw-accel');
        const uhdDesc = document.getElementById('fmt-uhd-desc');
        if (modelSub) modelSub.textContent = driveCaps.model || 'No optical drive detected';
        if (enable4kBox) enable4kBox.checked = Boolean(cfg.enable4k);
        if (uhdModeSel) uhdModeSel.value = cfg.uhdMode === 'remux' ? 'remux' : 'encode';
        if (hwAccelSel) hwAccelSel.value = cfg.hwAccel === 'cpu' ? 'cpu' : 'auto';
        if (uhdDesc) {
            uhdDesc.textContent = cfg.uhdMode === 'remux'
                ? '2160p Lossless Remux • Untouched HDR / Atmos MKV'
                : '2160p HDR10 • 10-bit H.265 MKV + Atmos passthrough';
        }
        if (capBadges) {
            const list = [];
            if (showDvd) list.push('DVD');
            if (showBd) list.push('Blu-Ray');
            if (showUhd) list.push(driveCaps.uhdNative ? '4K UHD' : '4K UHD (Enabled)');
            capBadges.innerHTML = list.map(c => `<span class="dep-pill ready"><span class="dot"></span>${escapeHtml(c)}</span>`).join('');
        }
    }

    window.toggleEnable4kOption = function (checked) {
        cfg.enable4k = Boolean(checked);
        persistConfig();
        updateMovieFormatOptionsUi();
        showToast(cfg.enable4k ? '4K UHD (2160p) option enabled' : '4K UHD option disabled');
    };

    window.setUhdMode = function (mode) {
        cfg.uhdMode = mode === 'remux' ? 'remux' : 'encode';
        persistConfig();
        updateMovieFormatOptionsUi();
        showToast(cfg.uhdMode === 'remux'
            ? '4K UHD set to Lossless Remux (fastest, no re-encode)'
            : '4K UHD set to 10-bit H.265 HDR10 encoding');
    };

    window.setHwAccel = function (mode) {
        cfg.hwAccel = mode === 'cpu' ? 'cpu' : 'auto';
        persistConfig();
        refreshHwProfile();
        showToast(cfg.hwAccel === 'cpu'
            ? 'Encoding set to CPU Software Only (x264 / x265)'
            : 'Hardware Acceleration set to Auto (GPU if available)');
    };

    async function refreshHwProfile() {
        const subEl = document.getElementById('rip-hw-accel-sub');
        if (!subEl || !ipcRenderer) return;
        try {
            const hw = await ipcRenderer.invoke('rip-disc-hw-info');
            if (!hw) return;
            if (cfg.hwAccel === 'cpu') {
                subEl.textContent = `Forced CPU software encoding (x264 / x265_10bit)${hw.gpuName ? ` • Detected GPU: ${hw.gpuName}` : ''}`;
            } else if (hw.hasGpu) {
                subEl.textContent = `Detected: ${hw.gpuName || hw.label} (${hw.label}: ${hw.encHd} / ${hw.enc4k}) — auto-falls back to CPU if needed`;
            } else {
                subEl.textContent = `No hardware encoder detected (${hw.gpuName || 'CPU only'}) — using CPU x264 / x265_10bit`;
            }
        } catch (e) {}
    }

    window.nextFromMovieYear = function () {
        const val = (document.getElementById('movie-year')?.value || '').trim();
        if (!val) { showToast('Enter the release year.'); return; }
        updateMovieFormatOptionsUi();
        window.goStep('step-movie-format');
    };

    window.chooseMovieFormat = function (fmt) {
        movieFormat = fmt === 'u' ? 'u' : (fmt === 'd' ? 'd' : 'b');
        openTrackModeStep();
    };

    window.nextFromTvShow = function () {
        const val = (document.getElementById('tv-show')?.value || '').trim();
        if (!val) { showToast('Enter a TV show name first.'); return; }
        window.goStep('step-tv-season');
    };

    window.nextFromTvSeason = function () {
        const show = (document.getElementById('tv-show')?.value || '').trim();
        const season = (document.getElementById('tv-season')?.value || '').trim();
        if (!/^\d+$/.test(season)) { showToast('Enter a numeric season number.'); return; }
        const seasonFolder = path.join(cfg.tvLib, show, `Season ${parseInt(season, 10)}`);
        const autoEp = detectNextEpisode(seasonFolder, season);
        const epInput = document.getElementById('tv-start-ep');
        const epHint = document.getElementById('tv-ep-hint');
        if (epInput) {
            epInput.value = String(autoEp);
            epInput.placeholder = String(autoEp);
        }
        if (epHint) {
            epHint.textContent = autoEp > 1
                ? `Detected episodes up to E${String(autoEp - 1).padStart(2, '0')} in ${seasonFolder}`
                : `Starting fresh in Season ${parseInt(season, 10)}`;
        }
        window.goStep('step-tv-ep');
    };

    window.nextFromTvEp = function () {
        const ep = (document.getElementById('tv-start-ep')?.value || '').trim();
        if (ep && !/^\d+$/.test(ep)) { showToast('Episode must be a number.'); return; }
        ['1', '2', '3'].forEach(k => document.getElementById(`tv-flt-${k}`)?.classList.toggle('selected', tvFilter === k));
        window.goStep('step-tv-filter');
    };

    window.chooseTvFilter = function (flt) {
        tvFilter = ['1', '2', '3'].includes(flt) ? flt : '1';
        openTrackModeStep();
    };

    function openTrackModeStep() {
        const eyebrow = document.getElementById('track-mode-eyebrow');
        const allDesc = document.getElementById('track-mode-all-desc');
        const selDesc = document.getElementById('track-mode-select-desc');
        if (eyebrow) eyebrow.textContent = ripMode === 'movie' ? 'Movie • Track Selection' : 'TV Show • Track Selection';
        if (allDesc) {
            allDesc.textContent = ripMode === 'movie'
                ? 'Default • Rip all tracks & automatically keep main feature'
                : 'Default • Rip all tracks matching your duration filter';
        }
        if (selDesc) {
            selDesc.textContent = ripMode === 'movie'
                ? 'Scan disc first & choose the single title to rip'
                : 'Scan disc first & check which episodes to rip';
        }
        window.goStep('step-track-mode');
    }

    window.chooseTrackMode = function (mode) {
        if (mode === 'select') {
            openTrackSelection();
        } else {
            selectedTitleIds = [];
            window.goStep('step-confirm');
        }
    };

    window.backFromTrackMode = function () {
        window.goStep(ripMode === 'movie' ? 'step-movie-format' : 'step-tv-filter', 'back');
    };

    function getCurrentScanMinLength() {
        if (ripMode === 'tv' && tvFilter === '3') return 0;
        return 300;
    }

    function applyAutoTrackSelection() {
        if (!Array.isArray(scannedTitles) || scannedTitles.length === 0) {
            selectedTitleIds = [];
            return;
        }
        if (ripMode === 'movie') {
            selectedTitleIds = scannedRecommendedId !== null ? [scannedRecommendedId] : [scannedTitles[0].id];
        } else {
            const minM = tvFilter === '1' ? 15 : (tvFilter === '2' ? 35 : 0);
            const maxM = tvFilter === '1' ? 35 : (tvFilter === '2' ? 65 : 0);
            if (minM > 0) {
                selectedTitleIds = scannedTitles
                    .filter(t => t.durationMin >= minM && t.durationMin <= maxM)
                    .map(t => t.id);
                if (selectedTitleIds.length === 0) {
                    selectedTitleIds = scannedTitles.map(t => t.id);
                }
            } else {
                selectedTitleIds = scannedTitles.map(t => t.id);
            }
        }
    }

    function renderTrackListUi() {
        const wrap = document.getElementById('track-list-wrap');
        const sub = document.getElementById('tracks-sub');
        const contBtn = document.getElementById('btn-continue-tracks');
        const rescanBtn = document.getElementById('btn-rescan-tracks');
        if (!wrap) return;

        if (rescanBtn) rescanBtn.disabled = scanningTitles;

        if (scanningTitles) {
            wrap.innerHTML = '<div class="track-scan-state">Scanning disc table of contents with MakeMKV (usually 10–20 seconds)...</div>';
            if (contBtn) contBtn.disabled = true;
            return;
        }

        if (!scannedTitles || scannedTitles.length === 0) {
            wrap.innerHTML = '<div class="track-scan-state">No tracks found above minimum length. You can Rescan or click Skip (Rip All).</div>';
            if (contBtn) contBtn.disabled = true;
            return;
        }

        if (sub) {
            sub.textContent = ripMode === 'movie'
                ? `${scannedTitles.length} track${scannedTitles.length === 1 ? '' : 's'} found — largest track is pre-selected. Only the selected track will be ripped.`
                : `${scannedTitles.length} track${scannedTitles.length === 1 ? '' : 's'} found — ${selectedTitleIds.length} selected. Click to toggle tracks before ripping.`;
        }

        const isRadio = ripMode === 'movie';
        wrap.innerHTML = scannedTitles.map(t => {
            const isSel = selectedTitleIds.includes(t.id);
            const isMain = t.id === scannedRecommendedId;
            const metaParts = [];
            if (t.duration) metaParts.push(t.duration);
            if (t.sizeText) metaParts.push(t.sizeText);
            if (t.resolution) metaParts.push(t.resolution);
            if (t.chapters) metaParts.push(`${t.chapters} ch`);
            if (t.sourceFile) metaParts.push(t.sourceFile);
            const label = t.name ? `Title #${t.id} — ${t.name}` : `Title #${t.id}`;
            return `
                <button type="button" class="track-item ${isRadio ? 'radio' : ''} ${isSel ? 'selected' : ''}" onclick="toggleTrackSelection(${t.id})">
                    <div class="track-left">
                        <span class="track-check">${isSel ? '✓' : ''}</span>
                        <div class="track-main">
                            <span class="track-title">${escapeHtml(label)}</span>
                            <span class="track-meta">${escapeHtml(metaParts.join(' • ') || 'Optical track')}</span>
                        </div>
                    </div>
                    <div class="track-right">
                        ${isMain && isRadio ? '<span class="track-badge main">Main Feature</span>' : ''}
                        ${t.sizeText ? `<span class="track-badge">${escapeHtml(t.sizeText)}</span>` : ''}
                    </div>
                </button>
            `;
        }).join('');

        if (contBtn) {
            contBtn.disabled = selectedTitleIds.length === 0;
            contBtn.textContent = isRadio
                ? 'Continue →'
                : `Continue (${selectedTitleIds.length} selected) →`;
        }
    }

    window.toggleTrackSelection = function (id) {
        if (ripMode === 'movie') {
            selectedTitleIds = [id];
        } else {
            if (selectedTitleIds.includes(id)) {
                selectedTitleIds = selectedTitleIds.filter(x => x !== id);
            } else {
                selectedTitleIds = selectedTitleIds.concat(id).sort((a, b) => a - b);
            }
        }
        renderTrackListUi();
    };

    async function openTrackSelection() {
        const eyebrow = document.getElementById('tracks-eyebrow');
        const prompt = document.getElementById('tracks-prompt');
        if (eyebrow) eyebrow.textContent = ripMode === 'movie' ? 'Movie • Track Selection' : 'TV Show • Track Selection';
        if (prompt) prompt.textContent = ripMode === 'movie' ? 'Which track is the movie?' : 'Select episodes to rip';
        window.goStep('step-select-tracks');
        await window.scanDiscTitlesForSelection(false);
    }

    window.scanDiscTitlesForSelection = async function (force = false) {
        if (!ipcRenderer) {
            selectedTitleIds = [];
            window.goStep('step-confirm');
            return;
        }
        const minLen = getCurrentScanMinLength();
        const key = `${discRawLabel || discDisplayLabel}|${minLen}`;
        if (!force && scannedDiscKey === key && scannedTitles.length > 0) {
            applyAutoTrackSelection();
            renderTrackListUi();
            return;
        }
        if (scanningTitles) return;
        scanningTitles = true;
        scannedTitles = [];
        selectedTitleIds = [];
        renderTrackListUi();
        try {
            const res = await ipcRenderer.invoke('rip-disc-scan-titles', { minLength: minLen });
            if (res && res.ok) {
                scannedTitles = Array.isArray(res.titles) ? res.titles : [];
                scannedMinLength = Number.isFinite(Number(res.minLength)) ? res.minLength : minLen;
                scannedRecommendedId = res.recommendedMainId !== undefined ? res.recommendedMainId : null;
                scannedDiscKey = key;
                applyAutoTrackSelection();
            } else {
                showToast((res && res.message) || 'Could not scan disc tracks.');
            }
        } catch (err) {
            showToast(err.message || 'Disc scan failed.');
        } finally {
            scanningTitles = false;
            renderTrackListUi();
        }
    };

    window.skipTrackSelection = function () {
        selectedTitleIds = [];
        window.goStep('step-confirm');
    };

    window.continueFromTrackSelection = function () {
        if (selectedTitleIds.length === 0) {
            showToast('Select at least one track, or click Skip (Rip All).');
            return;
        }
        window.goStep('step-confirm');
    };

    window.backFromTrackSelection = function () {
        window.goStep('step-track-mode', 'back');
    };

    window.backFromConfirm = function () {
        window.goStep(selectedTitleIds.length > 0 ? 'step-select-tracks' : 'step-track-mode', 'back');
    };

    function renderConfirmSummary() {
        const box = document.getElementById('confirm-summary');
        const heading = document.getElementById('confirm-heading');
        const eyebrow = document.getElementById('confirm-eyebrow');
        if (!box) return;

        const rows = [];
        if (ripMode === 'movie') {
            const movie = (document.getElementById('movie-title')?.value || '').trim();
            const year = (document.getElementById('movie-year')?.value || '').trim();
            const quality = movieFormat === 'u' ? '- 2160p' : (movieFormat === 'b' ? '- 1080p' : '- 480p');
            const formatted = `${movie} ${year} ${quality}`.replace(/\s+/g, ' ').trim().toLowerCase().replace(/_/g, ' ');
            if (eyebrow) eyebrow.textContent = 'Ready to Rip • Movie';
            if (heading) heading.textContent = movie || 'Confirm Movie';
            rows.push(['Output', `${formatted}.mkv`]);
            const fmtLabel = movieFormat === 'u'
                ? '4K UHD (2160p) • MKV + All Subtitles'
                : (movieFormat === 'b' ? 'Blu-Ray (1080p) • MKV + All Subtitles' : 'DVD (480p) • MKV + All Subtitles');
            rows.push(['Format', fmtLabel]);
            if (selectedTitleIds.length > 0) {
                const chosen = scannedTitles.find(t => t.id === selectedTitleIds[0]);
                rows.push(['Track', chosen ? `Title #${chosen.id} (${chosen.duration || '?'} • ${chosen.sizeText || '?'})` : `Title #${selectedTitleIds[0]}`]);
            } else {
                rows.push(['Track', 'All tracks (auto-pick largest)']);
            }
            rows.push(['Library', path.join(cfg.movieLib, year)]);
        } else {
            const show = (document.getElementById('tv-show')?.value || '').trim();
            const seasonNum = parseInt(document.getElementById('tv-season')?.value || '1', 10);
            const seasonFolder = path.join(cfg.tvLib, show, `Season ${seasonNum}`);
            const epRaw = (document.getElementById('tv-start-ep')?.value || '').trim();
            const epNum = /^\d+$/.test(epRaw) ? parseInt(epRaw, 10) : detectNextEpisode(seasonFolder, seasonNum);
            const sPad = String(seasonNum).padStart(2, '0');
            const ePad = String(epNum).padStart(2, '0');
            const filterLabels = { '1': 'Half-hour (15–35 min)', '2': 'Hour-long (35–65 min)', '3': 'All tracks' };
            if (eyebrow) eyebrow.textContent = 'Ready to Rip • TV Show';
            if (heading) heading.textContent = `${show} — Season ${seasonNum}`;
            rows.push(['Output', `${show} - S${sPad}E${ePad}.mkv ...`]);
            if (selectedTitleIds.length > 0) {
                rows.push(['Tracks', `${selectedTitleIds.length} selected (Titles ${selectedTitleIds.map(id => `#${id}`).join(', ')})`]);
            } else {
                rows.push(['Filter', filterLabels[tvFilter] || 'Half-hour']);
            }
            rows.push(['Library', seasonFolder]);
        }
        rows.push(['Disc', discReady ? discDisplayLabel : 'No disc detected']);
        rows.push(['Temp Dir', getActiveTempDir()]);

        box.innerHTML = rows.map(([k, v]) => `
            <div class="summary-row">
                <span class="summary-k">${escapeHtml(k)}</span>
                <span class="summary-v">${escapeHtml(v)}</span>
            </div>
        `).join('');
        updateStartButtonState();
    }

    function updateStartButtonState() {
        const btn = document.getElementById('btn-start-rip');
        if (!btn) return;
        const busy = Boolean(activeJob) && !queueMode;
        const missingTools = !tools.makemkv || !tools.handbrake;
        const canStart = !busy && !missingTools && discReady;
        btn.disabled = !canStart;
        if (queueMode && activeJob) {
            btn.textContent = missingTools
                ? 'Install Tools in Settings (⚙)'
                : (discReady ? 'Add to Queue' : 'Insert Next Disc to Queue');
        } else {
            btn.textContent = busy
                ? 'Ripping...'
                : (missingTools ? 'Install Tools in Settings (⚙)' : (discReady ? 'Start Rip' : 'Insert a Disc to Start'));
        }
    }

    // === SETTINGS OVERLAY ===
    window.openRipSettings = function () {
        const el = document.getElementById('rip-settings-overlay');
        if (el) el.classList.add('open');
        syncPathsForm();
        loadMakeMkvKeyUi();
        detectTools();
        refreshDriveAndSpace();
        loadRipSmbMounts();
        window.loadRecoverableJobs();
        window.loadRipLogs();
    };

    window.closeRipSettings = function () {
        const el = document.getElementById('rip-settings-overlay');
        if (el) el.classList.remove('open');
        if (currentStep === 'step-confirm') renderConfirmSummary();
    };

    window.toggleRipLogs = function () {
        const box = document.getElementById('rip-log-box');
        const btn = document.getElementById('btn-toggle-logs');
        if (!box || !btn) return;
        const showing = box.style.display !== 'none';
        box.style.display = showing ? 'none' : 'block';
        btn.textContent = showing ? 'Show Logs' : 'Hide Logs';
        if (!showing) box.scrollTop = box.scrollHeight;
    };

    // === TOOLS & DRIVE DETECTION ===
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
        updateStartButtonState();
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

    async function refreshDriveAndSpace() {
        const dev = findLinuxOpticalDev();

        const badge = document.getElementById('rip-disc-badge');
        const text = document.getElementById('rip-disc-text');

        if (!dev) {
            discReady = false;
            discRawLabel = '';
            discDisplayLabel = 'No optical drive';
            lastDiscMediaKey = '';
            if (badge) badge.className = 'disc-pill';
            if (text) text.textContent = discDisplayLabel;
        } else {
            const udevRes = await runCmd('udevadm', ['info', '--query=property', `--name=${dev}`], 2500);
            const props = {};
            if (udevRes.ok && udevRes.stdout) {
                udevRes.stdout.split('\n').forEach(line => {
                    const idx = line.indexOf('=');
                    if (idx > 0) props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
                });
            }

            const hasMedia = props.ID_CDROM_MEDIA === '1';
            const modelClean = (props.ID_MODEL || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
            const supportsDvd = props.ID_CDROM_DVD === '1' || props.ID_CDROM_DVD_R === '1' || props.ID_CDROM_BD === '1';
            const supportsBd = props.ID_CDROM_BD === '1' || props.ID_CDROM_BD_R === '1' || props.ID_CDROM_BD_RE === '1';
            const uhdNative = supportsBd && /\b(UHD|WH16NS40|WH16NS60|BH16NS40|BH16NS55|BH16NS60|BW-16D1HT|BU40N|BP50NB40|BP60NB10|BDR-S12|BDR-S13|BDR-212|BDR-XS07|BDR-XD07UHD|BDR-XD08)\b/i.test(modelClean);
            driveCaps = {
                model: modelClean,
                dvd: supportsDvd,
                bluray: supportsBd,
                uhdNative
            };
            updateMovieFormatOptionsUi();

            let rawLabel = (props.ID_FS_LABEL || '').trim();
            if (hasMedia && !rawLabel) {
                const lbRes = await runCmd('lsblk', ['-no', 'LABEL', dev], 2000);
                if (lbRes.ok) rawLabel = lbRes.stdout.trim().split('\n')[0].trim();
            }
            let label = rawLabel.replace(/_/g, ' ').trim();

            let mediaType = '';
            if (props.ID_CDROM_MEDIA_BD === '1') {
                let isUhdDisc = false;
                try {
                    const realDev = fs.realpathSync(dev);
                    const sectors = parseInt(fs.readFileSync(`/sys/block/${path.basename(realDev)}/size`, 'utf8').trim(), 10);
                    // BD-66 / BD-100 UHD discs exceed 50 GiB (104,857,600 512-byte sectors)
                    if (Number.isFinite(sectors) && sectors > 105000000) isUhdDisc = true;
                } catch (e) {}
                if (!isUhdDisc) {
                    const mpRes = await runCmd('lsblk', ['-no', 'MOUNTPOINT', dev], 1500);
                    const mp = mpRes.ok ? mpRes.stdout.trim().split('\n')[0].trim() : '';
                    if (mp) {
                        try {
                            const idxPath = path.join(mp, 'BDMV', 'index.bdmv');
                            if (fs.existsSync(idxPath)) {
                                const fd = fs.openSync(idxPath, 'r');
                                const buf = Buffer.alloc(8);
                                fs.readSync(fd, buf, 0, 8, 0);
                                fs.closeSync(fd);
                                if (buf.toString('ascii') === 'INDX0300') isUhdDisc = true;
                            }
                        } catch (e) {}
                    }
                }
                mediaType = isUhdDisc ? '4K UHD' : 'Blu-Ray';
            }
            else if (props.ID_CDROM_MEDIA_DVD === '1') mediaType = 'DVD';
            else if (props.ID_CDROM_MEDIA_CD === '1') mediaType = 'CD';

            discReady = hasMedia;
            discRawLabel = hasMedia ? rawLabel : '';
            if (hasMedia) {
                discDisplayLabel = label
                    ? (mediaType ? `${label} (${mediaType})` : label)
                    : (mediaType ? `${mediaType} Disc` : 'Disc inserted');
                if (badge) badge.className = 'disc-pill ready';
                if (text) text.textContent = discDisplayLabel;

                const mediaKey = `${label}|${mediaType}`;
                if (mediaKey !== lastDiscMediaKey) {
                    lastDiscMediaKey = mediaKey;
                    if (mediaType === '4K UHD') movieFormat = 'u';
                    else if (mediaType === 'Blu-Ray') movieFormat = 'b';
                    else if (mediaType === 'DVD') movieFormat = 'd';
                }
            } else {
                lastDiscMediaKey = '';
                scannedDiscKey = '';
                scannedTitles = [];
                selectedTitleIds = [];
                discDisplayLabel = 'No disc inserted';
                if (badge) badge.className = 'disc-pill warn';
                if (text) text.textContent = discDisplayLabel;
            }
        }

        const tempDir = getActiveTempDir();
        const free = await getFreeSpaceStr(tempDir);
        const sumEl = document.getElementById('rip-temp-summary');
        const tempBtn = document.getElementById('rip-btn-temp');
        if (sumEl) sumEl.textContent = `Active temp: ${tempDir} (${free})`;
        if (tempBtn) tempBtn.textContent = cfg.useAltTemp ? 'Temp: Alt' : 'Temp: Main';

        if (currentStep === 'step-confirm') renderConfirmSummary();
        else updateStartButtonState();
    }

    function appendLog(line, toSettings = false) {
        if (!line) return;
        logLines.push(line);
        if (logLines.length > 260) logLines = logLines.slice(-260);
        const pre = document.getElementById(toSettings ? 'settings-tool-log' : 'rip-log-box');
        if (pre) {
            pre.textContent = logLines.join('\n');
            pre.scrollTop = pre.scrollHeight;
        }
    }

    function inferRipPhase(eyebrow, title) {
        const s = `${eyebrow || ''} ${title || ''}`.toLowerCase();
        if (/mov|transfer|upload|library|copy/.test(s)) return 'moving';
        if (/clean|finish/.test(s)) return 'cleaning';
        if (/transcod|remux|encod/.test(s)) return 'transcoding';
        if (/eject/.test(s)) return 'ejecting';
        return 'reading';
    }

    function setProgress(eyebrow, title, pct) {
        const eyeEl = document.getElementById('rip-step-eyebrow');
        const titleEl = document.getElementById('rip-step-title');
        const pctEl = document.getElementById('rip-pct-label');
        const fill = document.getElementById('rip-progress-fill');
        const ring = document.getElementById('rip-ring-fill');
        if (eyeEl && eyebrow) eyeEl.textContent = eyebrow;
        if (titleEl && title) titleEl.textContent = title;
        const phase = inferRipPhase(eyebrow, title);
        const isQueueReading = currentQueuedJobs.some(q => q.status === 'reading' || q.status === 'ejecting');
        const isDiscActive = phase === 'reading' || phase === 'ejecting' || isQueueReading;
        ['reading', 'ejecting', 'transcoding', 'moving', 'cleaning'].forEach(p => {
            document.body.classList.toggle(`rip-phase-${p}`, p === phase);
        });
        document.body.classList.toggle('rip-disc-active', isDiscActive);
        document.body.classList.toggle('rip-queue-reading', isQueueReading);
        if (typeof pct === 'number' && Number.isFinite(pct)) {
            const clamped = Math.max(0, Math.min(100, pct));
            if (pctEl) pctEl.textContent = `${clamped.toFixed(1)}%`;
            if (fill) fill.style.width = `${clamped}%`;
            if (ring) {
                const circumference = 603.18;
                ring.style.strokeDashoffset = String(circumference * (1 - clamped / 100));
            }
        }
    }

    function showDoneScreen(isSuccess, title, subtitle) {
        document.body.classList.toggle('state-done-ok', Boolean(isSuccess));
        const circle = document.getElementById('done-icon-circle');
        const eyebrow = document.getElementById('done-eyebrow');
        const titleEl = document.getElementById('done-title');
        const subEl = document.getElementById('done-sub');
        if (circle) {
            circle.className = `result-circle ${isSuccess ? 'success' : 'error'}`;
            circle.innerHTML = isSuccess
                ? '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>'
                : '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
        }
        if (eyebrow) eyebrow.textContent = isSuccess ? 'Finished' : 'Rip Stopped';
        if (titleEl) titleEl.textContent = title;
        if (subEl) subEl.textContent = subtitle || '';
        const doneLogBtn = document.getElementById('btn-done-logs');
        const doneLogBox = document.getElementById('done-log-box');
        if (doneLogBtn) {
            doneLogBtn.style.display = (!isSuccess && logLines.length > 0) ? 'inline-flex' : 'none';
            doneLogBtn.textContent = 'Show Logs';
        }
        if (doneLogBox) {
            doneLogBox.style.display = 'none';
            doneLogBox.textContent = logLines.join('\n');
        }
        window.goStep('step-done');
    }

    window.toggleDoneLogs = function () {
        const box = document.getElementById('done-log-box');
        const btn = document.getElementById('btn-done-logs');
        if (!box || !btn) return;
        const show = box.style.display === 'none';
        box.style.display = show ? 'block' : 'none';
        if (show) {
            box.textContent = logLines.join('\n');
            box.scrollTop = box.scrollHeight;
        }
        btn.textContent = show ? 'Hide Logs' : 'Show Logs';
    };

    function setBusy(busy) {
        ['rip-btn-eject', 'rip-btn-settings', 'rip-btn-temp', 'btn-install-all-tools', 'btn-install-makemkv', 'btn-install-handbrake'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = busy;
        });
        updateStartButtonState();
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
        const dev = findLinuxOpticalDev() || '/dev/sr0';
        await runCmd('udisksctl', ['unmount', '--no-user-interaction', '-b', dev], 3000);
        await runCmd('eject', ['-i', 'off', dev], 3000);
        let res = await runCmd('eject', [dev], 6000);
        if (!res.ok) res = await runCmd('eject', ['/dev/cdrom'], 6000);
        if (!res.ok) res = await runCmd('eject', [], 6000);
        if (!res.ok && ipcRenderer) {
            const helperRes = await ipcRenderer.invoke('run-plugin-helper', {
                pluginId: 'rip-disc',
                scriptName: 'rip-disc-helper.sh',
                args: ['eject-disc']
            }).catch(() => ({ ok: false }));
            if (helperRes && helperRes.ok) res = { ok: true };
        }
        appendLog(res.ok ? '✓ Disc ejected' : '! Could not eject disc automatically');
        setTimeout(refreshDriveAndSpace, 800);
        return res.ok;
    }

    window.ejectOpticalDisc = async function () {
        const ok = await doEjectDisc();
        showToast(ok ? 'Disc ejected' : 'Could not eject disc');
    };

    window.toggleTempDrive = function () {
        cfg.useAltTemp = !cfg.useAltTemp;
        persistConfig();
        refreshDriveAndSpace();
        showToast(`Temp drive set to ${cfg.useAltTemp ? 'Alt' : 'Main'}`);
    };

    function syncPathsForm() {
        const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
        setVal('cfg-movie-lib', cfg.movieLib);
        setVal('cfg-tv-lib', cfg.tvLib);
        setVal('cfg-temp-main', cfg.tempMain);
        setVal('cfg-temp-alt', cfg.tempAlt);
    }

    window.saveRipPaths = function () {
        cfg.movieLib = (document.getElementById('cfg-movie-lib')?.value || '').trim() || DEFAULT_CONFIG.movieLib;
        cfg.tvLib = (document.getElementById('cfg-tv-lib')?.value || '').trim() || DEFAULT_CONFIG.tvLib;
        cfg.tempMain = (document.getElementById('cfg-temp-main')?.value || '').trim() || DEFAULT_CONFIG.tempMain;
        cfg.tempAlt = (document.getElementById('cfg-temp-alt')?.value || '').trim() || DEFAULT_CONFIG.tempAlt;
        persistConfig();
        refreshDriveAndSpace();
        showToast('Library & temp paths saved');
    };

    window.resetRipPaths = function () {
        cfg = Object.assign({}, DEFAULT_CONFIG);
        persistConfig();
        syncPathsForm();
        refreshDriveAndSpace();
        showToast('Paths reset to defaults');
    };

    window.cancelActiveRip = function () {
        if (ipcRenderer) {
            ipcRenderer.invoke('rip-disc-cancel').catch(() => {});
        }
    };

    window.ripAnotherDisc = async function () {
        if (ipcRenderer) {
            await ipcRenderer.invoke('rip-disc-clear-done').catch(() => {});
        }
        window.goStep('step-mode');
    };

    window.finishAndGoHome = async function () {
        if (ipcRenderer) {
            await ipcRenderer.invoke('rip-disc-clear-done').catch(() => {});
        }
        window.location.href = window.__HOST_HOME_URL;
    };

    window.retryPendingTransferNow = async function () {
        if (!ipcRenderer) return;
        const res = await ipcRenderer.invoke('rip-disc-retry-transfer', {
            movieLib: cfg.movieLib,
            tvLib: cfg.tvLib
        });
        if (res && res.state) {
            applyBackgroundRipState(res.state);
        }
        if (res && res.ok) {
            showToast('Moved rip to SMB library!');
        } else if (res && res.message) {
            showToast(res.message);
        }
    };

    window.discardPendingTransfer = async function () {
        if (!ipcRenderer) return;
        const clean = window.confirm('Also delete the temporary .mkv files to free up disk space?');
        const res = await ipcRenderer.invoke('rip-disc-discard-pending', { cleanTemp: clean });
        if (res && res.state) applyBackgroundRipState(res.state);
        refreshDriveAndSpace();
        showToast(clean ? 'Pending transfer discarded & temp files cleaned' : 'Pending transfer dismissed (temp files kept)');
    };

    function formatBytesShort(bytes) {
        const b = Number(bytes || 0);
        if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
        return `${Math.max(1, Math.round(b / 1e6))} MB`;
    }

    function getPrimaryRecoverableJob() {
        return currentFailedJob || (discoveredRecoverableJobs.length > 0 ? discoveredRecoverableJobs[0] : null);
    }

    window.loadRecoverableJobs = async function () {
        if (!ipcRenderer) return;
        const listEl = document.getElementById('recoverable-jobs-list');
        const subEl = document.getElementById('recoverable-jobs-sub');
        const bases = [cfg.tempMain, cfg.tempAlt].filter(Boolean);
        try {
            const res = await ipcRenderer.invoke('rip-disc-scan-recoverable', bases);
            const jobs = (res && Array.isArray(res.jobs)) ? res.jobs : [];
            discoveredRecoverableJobs = jobs;
            renderFailedJobBanner(currentFailedJob, currentPendingTransfer);
            if (subEl) {
                subEl.textContent = jobs.length > 0
                    ? `Found ${jobs.length} extracted rip${jobs.length === 1 ? '' : 's'} ready to resume transcoding`
                    : 'Resume transcoding from extracted MKV files without re-reading the disc';
            }
            if (!listEl) return;
            if (jobs.length === 0) {
                listEl.innerHTML = '<div class="s-sub">No recoverable temp rips found.</div>';
                return;
            }
            listEl.innerHTML = jobs.map((j, idx) => {
                const sizeStr = formatBytesShort(j.totalSizeBytes);
                const meta = [
                    j.mode === 'tv' ? 'TV Show' : 'Movie',
                    sizeStr,
                    j.error ? j.error : 'Ready to transcode'
                ].filter(Boolean).join(' • ');
                return `
                    <div class="s-row" style="padding: 10px 14px; background: #09090c; border: 1px solid var(--border); border-radius: 10px;">
                        <div style="min-width: 0; flex: 1;">
                            <div style="font-size: 0.88rem; font-weight: 650; color: #f4f4f5;">${escapeHtml(j.summary || j.id)}</div>
                            <div class="s-sub" style="margin-top: 2px; word-break: break-all;">${escapeHtml(meta)}</div>
                        </div>
                        <div style="display: flex; gap: 6px; flex-wrap: wrap; flex-shrink: 0;">
                            <button class="btn primary" style="padding: 6px 12px; font-size: 0.78rem;" onclick="recoverFailedJobNow(${idx})" ${activeJob ? 'disabled title="Wait for the active rip to finish"' : ''}>Recover</button>
                            <button class="btn danger" style="padding: 6px 11px; font-size: 0.78rem;" onclick="discardFailedJob(${idx}, true)" ${activeJob ? 'disabled' : ''}>Delete</button>
                        </div>
                    </div>
                `;
            }).join('');
        } catch (e) {
            if (listEl) listEl.innerHTML = '<div class="s-sub">Could not scan temp folders.</div>';
        }
    };

    window.recoverFailedJobNow = async function (jobIndex = null) {
        if (!ipcRenderer) return;
        const job = (typeof jobIndex === 'number' && discoveredRecoverableJobs[jobIndex])
            ? discoveredRecoverableJobs[jobIndex]
            : getPrimaryRecoverableJob();
        if (!job) {
            showToast('No recoverable failed job found.');
            return;
        }
        const payload = {
            tempDir: job.tempDir,
            movieLib: cfg.movieLib,
            tvLib: cfg.tvLib,
            uhdMode: cfg.uhdMode,
            hwAccel: cfg.hwAccel
        };
        if (job.mode === 'movie' && (!job.year || job.needsYear)) {
            const titleVal = window.prompt('Confirm Movie Title for recovery:', job.movie || '');
            if (titleVal === null) return;
            const yearVal = window.prompt('Enter Movie Release Year (e.g. 2016):', job.year || '');
            if (yearVal === null || !/^\d{4}$/.test(yearVal.trim())) {
                showToast('Valid 4-digit release year required to recover movie.');
                return;
            }
            payload.movie = titleVal.trim() || job.movie;
            payload.year = yearVal.trim();
        }
        window.closeRipSettings();
        const res = await ipcRenderer.invoke('rip-disc-recover-job', payload).catch(err => ({ ok: false, message: err.message }));
        if (res && res.ok) {
            if (res.state) applyBackgroundRipState(res.state);
            showToast(`Recovering: ${job.summary || job.id}`);
        } else {
            showToast((res && res.message) || 'Could not recover failed job.');
        }
    };

    window.discardFailedJob = async function (jobIndex = null, forceClean = false) {
        if (!ipcRenderer) return;
        const job = (typeof jobIndex === 'number' && discoveredRecoverableJobs[jobIndex])
            ? discoveredRecoverableJobs[jobIndex]
            : getPrimaryRecoverableJob();
        if (!job) return;
        const clean = forceClean
            ? window.confirm(`Delete temporary .mkv files in ${job.id} (${formatBytesShort(job.totalSizeBytes)})?`)
            : window.confirm('Also delete the temporary .mkv files to free up disk space?');
        if (forceClean && !clean) return;
        const res = await ipcRenderer.invoke('rip-disc-discard-failed', {
            tempDir: job.tempDir,
            cleanTemp: clean
        }).catch(() => null);
        if (res && res.state) applyBackgroundRipState(res.state);
        await window.loadRecoverableJobs();
        refreshDriveAndSpace();
        showToast(clean ? 'Failed job discarded & temp files cleaned' : 'Failed job dismissed (temp files kept)');
    };

    function renderFailedJobBanner(failedJob, pendingTransfer = null) {
        const banner = document.getElementById('failed-job-banner');
        const text = document.getElementById('failed-job-text');
        const recoverDoneBtn = document.getElementById('btn-recover-job-done');
        const settingsDoneBtn = document.getElementById('btn-open-settings-done');
        const doneHomeBtn = document.getElementById('btn-done-home');

        const hasPending = Boolean(pendingTransfer && Array.isArray(pendingTransfer.files) && pendingTransfer.files.length > 0);
        const job = activeJob ? null : (failedJob || (discoveredRecoverableJobs.length > 0 ? discoveredRecoverableJobs[0] : null));
        const hasFailed = Boolean(!activeJob && job && job.tempDir && !hasPending);

        if (banner && text) {
            if (hasFailed) {
                const sizeStr = formatBytesShort(job.totalSizeBytes);
                const extraCount = discoveredRecoverableJobs.length > 1 ? ` (+${discoveredRecoverableJobs.length - 1} more in Settings)` : '';
                const errStr = job.error ? ` — ${job.error}` : '';
                text.textContent = `${job.summary || job.id} (${sizeStr} extracted)${errStr}${extraCount}`;
                banner.style.display = 'flex';
            } else {
                banner.style.display = 'none';
            }
        }
        if (recoverDoneBtn) recoverDoneBtn.style.display = (hasFailed && Boolean(failedJob)) ? '' : 'none';
        if (settingsDoneBtn) settingsDoneBtn.style.display = (hasPending || (hasFailed && Boolean(failedJob))) ? '' : 'none';
        if (doneHomeBtn) doneHomeBtn.className = (hasPending || (hasFailed && Boolean(failedJob))) ? 'btn' : 'btn primary';
    }

    window.cleanFailedRipTempFiles = async function () {
        if (!ipcRenderer) return;
        const btn = document.getElementById('btn-clean-temp-done');
        if (btn) { btn.disabled = true; btn.textContent = 'Cleaning...'; }
        try {
            const res = await ipcRenderer.invoke('rip-disc-clean-temp');
            if (res && res.state) applyBackgroundRipState(res.state);
            refreshDriveAndSpace();
            if (res && res.ok) {
                const gb = ((res.freedBytes || 0) / 1e9).toFixed(2);
                showToast(`Cleaned ${res.removed || 0} temp file(s) (${gb} GB freed)`);
            } else {
                showToast((res && res.message) || 'Could not clean temp files.');
            }
        } finally {
            if (btn) btn.disabled = false;
        }
    };

    function renderPendingTransferBanner(pending) {
        const banner = document.getElementById('pending-transfer-banner');
        const text = document.getElementById('pending-transfer-text');
        const retryDoneBtn = document.getElementById('btn-retry-smb-done');
        const settingsDoneBtn = document.getElementById('btn-open-settings-done');
        const doneHomeBtn = document.getElementById('btn-done-home');
        const hasPending = Boolean(pending && Array.isArray(pending.files) && pending.files.length > 0);

        if (banner && text) {
            if (hasPending) {
                text.textContent = `${pending.summary || pending.files.length + ' file(s)'} → ${pending.destDir}`;
                banner.style.display = 'flex';
            } else {
                banner.style.display = 'none';
            }
        }
        if (retryDoneBtn) retryDoneBtn.style.display = hasPending ? '' : 'none';
        if (settingsDoneBtn) settingsDoneBtn.style.display = hasPending ? '' : 'none';
        if (doneHomeBtn) doneHomeBtn.className = hasPending ? 'btn' : 'btn primary';
    }

    // === MAKEMKV KEY ===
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

        let written = 0;
        for (const confPath of getMakeMkvConfPaths()) {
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
        showToast(written > 0 ? (key ? 'MakeMKV key saved' : 'MakeMKV key cleared') : 'Failed to write MakeMKV settings.conf');
    };

    function fetchHttpsText(url, redirectsLeft = 4) {
        return new Promise((resolve, reject) => {
            const req = https.get(url, {
                headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) StreamingDevice-RipDisc/2.0' }
            }, (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                    res.resume();
                    fetchHttpsText(new URL(res.headers.location, url).toString(), redirectsLeft - 1).then(resolve, reject);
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
        try {
            const html = await fetchHttpsText('https://forum.makemkv.com/forum/viewtopic.php?f=5&t=1053');
            const codeMatch = html.match(/<code[^>]*>\s*(T-[A-Za-z0-9@_+=-]{40,100})\s*<\/code>/i);
            const fallbackMatch = !codeMatch ? html.match(/\b(T-[A-Za-z0-9@_+=-]{50,100})\b/) : null;
            const key = (codeMatch && codeMatch[1]) || (fallbackMatch && fallbackMatch[1]) || '';
            if (!key) throw new Error('Beta key not found on MakeMKV forum (may be pending renewal).');
            if (input) input.value = key;
            window.saveMakeMkvKey();
            showToast('Pulled & saved latest MakeMKV beta key');
        } catch (err) {
            showToast(err.message || 'Could not fetch MakeMKV beta key');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Fetch Latest Key'; }
        }
    };

    // === SMB NETWORK SHARES (MOUNT, CREDENTIALS & VERIFY) ===
    window.toggleRipSmbForm = function (forceState) {
        const form = document.getElementById('rip-smb-form');
        const btn = document.getElementById('btn-rip-smb-form');
        if (!form) return;
        const show = typeof forceState === 'boolean' ? forceState : form.style.display === 'none';
        form.style.display = show ? 'flex' : 'none';
        if (btn) btn.textContent = show ? 'Close' : '+ Add SMB Mount';
    };

    window.toggleRipSmbPassVis = function () {
        const inp = document.getElementById('rip-smb-pass');
        const btn = document.getElementById('btn-rip-smb-pass-vis');
        if (!inp || !btn) return;
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        btn.textContent = show ? 'Hide' : 'Show';
    };

    async function loadRipSmbMounts() {
        const listEl = document.getElementById('rip-smb-list');
        const subEl = document.getElementById('rip-smb-sub');
        if (!listEl || !ipcRenderer) return;
        try {
            const res = await ipcRenderer.invoke('smb-list-mounts');
            const mounts = (res && Array.isArray(res.mounts)) ? res.mounts : [];
            if (subEl) {
                const active = mounts.filter(m => m.mounted).length;
                subEl.textContent = mounts.length > 0
                    ? `${active} mounted • ${mounts.length} SMB share${mounts.length === 1 ? '' : 's'}`
                    : 'Verify read/write access or mount an SMB share under /mnt/';
            }
            if (mounts.length === 0) {
                listEl.innerHTML = '<div class="s-sub">No SMB shares currently mounted.</div>';
                return;
            }
            listEl.innerHTML = mounts.map(m => {
                const safeMp = escapeHtml(m.mountPoint);
                const safeShare = escapeHtml(m.share);
                const isUnderMnt = /^\/mnt\/[a-zA-Z0-9._-]+$/.test(m.mountPoint);
                const vid = `rip-smb-v-${encodeURIComponent(m.mountPoint).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                const meta = [safeShare, m.freeSpace ? escapeHtml(m.freeSpace) : '', m.persistent ? 'Auto-mount' : ''].filter(Boolean).join(' • ');
                return `
                    <div class="s-row" style="padding: 10px 14px; background: #09090c; border: 1px solid var(--border); border-radius: 10px;">
                        <div style="min-width: 0; flex: 1;">
                            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                                <span style="font-family: monospace; font-size: 0.88rem; font-weight: 650;">${safeMp}</span>
                                <span class="dep-pill ${m.mounted ? 'ready' : ''}"><span class="dot"></span>${m.mounted ? 'Mounted' : 'Offline'}</span>
                                <span class="dep-pill" id="${vid}" style="display: none;"></span>
                            </div>
                            <div class="s-sub" style="margin-top: 2px;">${meta}</div>
                        </div>
                        <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                            <button class="btn" style="padding: 6px 11px; font-size: 0.78rem;" onclick="verifyRipSmbShare('${safeMp}')">Verify</button>
                            ${isUnderMnt && m.mounted ? `<button class="btn" style="padding: 6px 11px; font-size: 0.78rem;" onclick="unmountRipSmbShare('${safeMp}', false)">Unmount</button>` : ''}
                            ${isUnderMnt ? `<button class="btn danger" style="padding: 6px 11px; font-size: 0.78rem;" onclick="unmountRipSmbShare('${safeMp}', true)">Remove</button>` : ''}
                        </div>
                    </div>
                `;
            }).join('');
        } catch (e) {
            listEl.innerHTML = '<div class="s-sub">Could not query SMB mounts.</div>';
        }
    }

    window.verifyRipSmbShare = async function (mountPoint, silent = false) {
        if (!ipcRenderer || !mountPoint) return null;
        const vid = `rip-smb-v-${encodeURIComponent(mountPoint).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const badge = document.getElementById(vid);
        if (badge) {
            badge.style.display = 'inline-flex';
            badge.className = 'dep-pill';
            badge.innerHTML = '<span class="dot"></span>Checking...';
        }
        try {
            const res = await ipcRenderer.invoke('smb-verify', { mountPoint });
            if (badge) {
                badge.style.display = 'inline-flex';
                if (res && res.mounted && res.readable && res.writable) {
                    badge.className = 'dep-pill ready';
                    badge.innerHTML = '<span class="dot"></span>Read/Write OK';
                } else if (res && res.mounted && res.readable) {
                    badge.className = 'dep-pill';
                    badge.style.color = '#fbbf24';
                    badge.innerHTML = '<span class="dot"></span>Read-Only';
                } else {
                    badge.className = 'dep-pill error';
                    badge.innerHTML = '<span class="dot"></span>Unreachable';
                }
            }
            if (!silent) showToast(`${mountPoint}: ${(res && res.message) || 'Verification failed'}`);
            return res;
        } catch (e) {
            if (badge) {
                badge.style.display = 'inline-flex';
                badge.className = 'dep-pill error';
                badge.innerHTML = '<span class="dot"></span>Error';
            }
            return null;
        }
    };

    window.verifyAllRipSmbMounts = async function () {
        if (!ipcRenderer) return;
        const res = await ipcRenderer.invoke('smb-list-mounts');
        const mounts = (res && Array.isArray(res.mounts)) ? res.mounts : [];
        if (mounts.length === 0) { showToast('No SMB shares to verify.'); return; }
        const results = await Promise.all(mounts.map(m => window.verifyRipSmbShare(m.mountPoint, true)));
        const rw = results.filter(r => r && r.writable).length;
        const ro = results.filter(r => r && r.readable && !r.writable).length;
        const fail = results.length - rw - ro;
        showToast(`SMB Check: ${rw} Read/Write • ${ro} Read-Only • ${fail} Offline`);
    };

    window.submitRipSmbMount = async function () {
        if (!ipcRenderer) return;
        const share = (document.getElementById('rip-smb-share')?.value || '').trim();
        const rawName = (document.getElementById('rip-smb-name')?.value || '').trim().replace(/^\/mnt\//i, '').replace(/[^a-zA-Z0-9._-]/g, '');
        const username = (document.getElementById('rip-smb-user')?.value || '').trim();
        const password = (document.getElementById('rip-smb-pass')?.value || '');
        const domain = (document.getElementById('rip-smb-domain')?.value || '').trim();
        const persist = Boolean(document.getElementById('rip-smb-persist')?.checked);

        if (!share || !rawName) {
            showToast('Enter both an SMB share path and a mount folder name.');
            return;
        }
        const mountPoint = `/mnt/${rawName}`;
        const btn = document.getElementById('btn-rip-smb-submit');
        if (btn) { btn.disabled = true; btn.textContent = 'Mounting...'; }
        try {
            const res = await ipcRenderer.invoke('smb-mount', { share, mountPoint, username, password, domain, persist });
            if (res && res.ok) {
                showToast(`Mounted ${share} at ${mountPoint}`);
                document.getElementById('rip-smb-share').value = '';
                document.getElementById('rip-smb-name').value = '';
                document.getElementById('rip-smb-pass').value = '';
                window.toggleRipSmbForm(false);
                await loadRipSmbMounts();
                await window.verifyRipSmbShare(mountPoint, true);
            } else {
                showToast((res && res.stderr) || 'Mount failed. Check credentials and sudoers.');
            }
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Mount Share'; }
        }
    };

    window.unmountRipSmbShare = async function (mountPoint, removeEntry) {
        if (!ipcRenderer) return;
        const res = await ipcRenderer.invoke('smb-unmount', { mountPoint, remove: Boolean(removeEntry) });
        if (res && res.ok) {
            showToast(removeEntry ? `Removed ${mountPoint}` : `Unmounted ${mountPoint}`);
            loadRipSmbMounts();
        } else {
            showToast((res && res.stderr) || 'SMB action failed.');
        }
    };

    // === INSTALL / UPDATE TOOLS ===
    window.installOrUpdateTool = async function (action) {
        if (activeJob) return;
        const toolLog = document.getElementById('settings-tool-log');
        if (toolLog) { toolLog.style.display = 'block'; toolLog.textContent = ''; }
        logLines = [];
        activeJob = { proc: null, cancelled: false };
        setBusy(true);
        appendLog(`Running ${action}...`, true);

        const onHelperLog = (_e, payload) => {
            if (payload && payload.pluginId === 'rip-disc' && payload.line) {
                appendLog(payload.line, true);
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
                appendLog('✓ Complete.', true);
                showToast('Tools installed / updated');
            } else {
                const msg = (res && (res.stderr || res.stdout)) || 'Permission denied. Re-run install.sh to authorize rip-disc-helper.sh.';
                appendLog(msg, true);
                showToast(msg.split('\n')[0]);
            }
        } catch (err) {
            appendLog(`✗ ${err.message}`, true);
            showToast(err.message || 'Tool install failed');
        } finally {
            if (ipcRenderer) ipcRenderer.removeListener('plugin-helper-log', onHelperLog);
            activeJob = null;
            setBusy(false);
            await detectTools();
        }
    };

    // === QUEUE NEXT DISC (MULTI-DISC FIFO QUEUE) ===
    function updateQueueUi() {
        const qBtn = document.getElementById('btn-queue-next');
        const qList = document.getElementById('rip-queued-list');
        const qBanner = document.getElementById('queue-mode-banner');
        const canQueue = Boolean(activeJob && currentDriveAvailable);

        if (qBtn) qBtn.style.display = canQueue ? '' : 'none';
        if (qList) {
            if (activeJob && currentQueuedJobs.length > 0) {
                qList.innerHTML = currentQueuedJobs.map((job, idx) => {
                    const st = job.status || 'reading';
                    let cls = 'queued-pill-reading';
                    let statusSuffix = '';
                    if (st === 'reading') {
                        const p = Math.round(Number(job.pct) || 0);
                        statusSuffix = ` — Reading Disc ${p}%`;
                        cls = 'queued-pill-reading';
                    } else if (st === 'ejecting') {
                        statusSuffix = ' — Ejecting Disc';
                        cls = 'queued-pill-ejecting';
                    } else if (st === 'ready') {
                        statusSuffix = ' — Ready to Transcode ✓';
                        cls = 'queued-pill-ready';
                    } else if (st === 'error') {
                        statusSuffix = ` — Error: ${job.error || 'Read failed'}`;
                        cls = 'queued-pill-error';
                    }
                    const prefix = idx === 0 ? 'Next Up' : `Queue #${idx + 1}`;
                    const safeId = escapeHtml(job.id || '');
                    return `
                        <div class="rip-queued-pill ${cls}">
                            <span>${escapeHtml(prefix)}: ${escapeHtml(job.summary || '')}${escapeHtml(statusSuffix)}</span>
                            <button class="btn" style="padding: 3px 10px; font-size: 0.75rem;" onclick="clearQueuedRip('${safeId}')">Remove</button>
                        </div>
                    `;
                }).join('');
                qList.style.display = 'flex';
            } else {
                qList.innerHTML = '';
                qList.style.display = 'none';
            }
        }
        if (qBanner) qBanner.style.display = (queueMode && activeJob) ? 'inline-flex' : 'none';
    }

    window.openQueueNextWizard = function () {
        if (!activeJob || !currentDriveAvailable) return;
        queueMode = true;
        lastSuggestedDiscKey = '';
        scannedDiscKey = '';
        scannedTitles = [];
        selectedTitleIds = [];
        updateQueueUi();
        refreshDriveAndSpace();
        window.goStep('step-mode');
    };

    window.exitQueueMode = function () {
        queueMode = false;
        updateQueueUi();
        if (activeJob) window.goStep('step-ripping');
    };

    window.clearQueuedRip = async function (id = null) {
        if (!ipcRenderer) return;
        const res = await ipcRenderer.invoke('rip-disc-clear-queue', id || null).catch(() => null);
        if (res && res.state) applyBackgroundRipState(res.state);
        showToast('Removed queued rip');
    };

    // === PERSISTENT BACKGROUND RIP STATE SYNC ===
    function applyBackgroundRipState(st) {
        if (!st) return;
        const wasActive = Boolean(activeJob);
        const wasInQueueWizard = Boolean(queueMode);
        activeJob = st.active ? { background: true } : null;
        currentDiscEjected = Boolean(st.active && st.discEjected);
        currentQueuedJobs = Array.isArray(st.queuedJobs) ? st.queuedJobs : (st.queuedJob ? [st.queuedJob] : []);
        currentQueuedJob = st.queuedJob || currentQueuedJobs[0] || null;
        const anyQueueReading = currentQueuedJobs.some(q => q.status === 'reading' || q.status === 'ejecting');
        currentDriveAvailable = typeof st.driveAvailable === 'boolean'
            ? Boolean(st.active && st.driveAvailable)
            : Boolean(st.active && st.discEjected && !anyQueueReading);
        if (!st.active) queueMode = false;
        setBusy(Boolean(st.active) && !queueMode);
        currentFailedJob = st.failedJob || null;
        currentPendingTransfer = st.pendingTransfer || null;
        renderPendingTransferBanner(st.pendingTransfer);
        renderFailedJobBanner(currentFailedJob, currentPendingTransfer);
        updateQueueUi();

        const cleanBtn = document.getElementById('btn-clean-temp-done');
        if (cleanBtn) {
            const hasTemp = !st.active && !st.success && Number(st.tempFileCount || 0) > 0;
            cleanBtn.style.display = hasTemp ? '' : 'none';
            if (hasTemp) {
                const bytes = Number(st.tempSizeBytes || 0);
                const sizeLabel = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
                cleanBtn.textContent = `Clean Up Temp Files (${sizeLabel})`;
            }
        }

        if (Array.isArray(st.logs)) {
            logLines = st.logs.slice();
            const pre = document.getElementById('rip-log-box');
            if (pre) {
                pre.textContent = logLines.join('\n');
                pre.scrollTop = pre.scrollHeight;
            }
        }

        if (st.active) {
            setProgress(st.stepEyebrow || 'Ripping', st.stepTitle || 'Working...', st.pct || 0);
            if (!queueMode && currentStep !== 'step-ripping') {
                window.goStep('step-ripping');
            }
        } else if (st.done) {
            if (wasInQueueWizard) {
                // Do not interrupt the user while they are configuring the next disc.
                // Seamlessly switch to normal start mode and notify with a non-intrusive toast.
                updateStartButtonState();
                showToast(st.success
                    ? `✓ ${st.doneTitle || 'Previous rip finished'} — finish setup to start this disc`
                    : `! ${st.doneTitle || 'Previous rip stopped'}`);
            } else if (wasActive || currentStep === 'step-ripping' || currentStep === 'step-mode') {
                showDoneScreen(Boolean(st.success), st.doneTitle || 'Finished', st.doneSub || '');
            }
            refreshDriveAndSpace();
            window.loadRecoverableJobs();
        }
    }

    // === START RIP PIPELINES (DELEGATED TO MAIN PROCESS) ===
    window.startConfiguredRip = async function () {
        if (activeJob && !queueMode) return;
        await refreshDriveAndSpace();
        if (!discReady || !tools.makemkv || !tools.handbrake) {
            updateStartButtonState();
            return;
        }
        if (!ipcRenderer) {
            showToast('Electron IPC unavailable.');
            return;
        }

        let payload;
        if (ripMode === 'movie') {
            payload = {
                mode: 'movie',
                movie: (document.getElementById('movie-title')?.value || '').trim(),
                year: (document.getElementById('movie-year')?.value || '').trim(),
                format: movieFormat,
                uhdMode: cfg.uhdMode === 'remux' ? 'remux' : 'encode',
                hwAccel: cfg.hwAccel === 'cpu' ? 'cpu' : 'auto',
                selectedTitleIds: selectedTitleIds.slice(),
                scanMinLength: scannedMinLength,
                tempDir: getActiveTempDir(),
                movieLib: cfg.movieLib
            };
        } else {
            const show = (document.getElementById('tv-show')?.value || '').trim();
            const seasonNum = parseInt(document.getElementById('tv-season')?.value || '1', 10);
            const seasonFolder = path.join(cfg.tvLib, show, `Season ${seasonNum}`);
            const epRaw = (document.getElementById('tv-start-ep')?.value || '').trim();
            const startEp = /^\d+$/.test(epRaw) ? parseInt(epRaw, 10) : detectNextEpisode(seasonFolder, seasonNum);
            payload = {
                mode: 'tv',
                show,
                season: seasonNum,
                startEp,
                tvFilter,
                uhdMode: cfg.uhdMode === 'remux' ? 'remux' : 'encode',
                hwAccel: cfg.hwAccel === 'cpu' ? 'cpu' : 'auto',
                selectedTitleIds: selectedTitleIds.slice(),
                scanMinLength: scannedMinLength,
                tempDir: getActiveTempDir(),
                tvLib: cfg.tvLib
            };
        }

        if (queueMode && activeJob) {
            const res = await ipcRenderer.invoke('rip-disc-queue-next', payload);
            if (res && res.ok) {
                queueMode = false;
                applyBackgroundRipState(res.state);
                window.goStep('step-ripping');
                showToast('Next disc queued — reading disc in parallel while current rip finishes!');
            } else {
                showToast((res && res.message) || 'Could not queue next rip.');
            }
            return;
        }

        const res = await ipcRenderer.invoke('rip-disc-start', payload);
        if (res && res.ok) {
            applyBackgroundRipState(res.state);
        } else {
            showToast((res && res.message) || 'Could not start background rip.');
        }
    };

    // === BACKGROUND MUSIC (BUNDLED DEFAULT + OPTIONAL USER OVERRIDE) ===
    const BGM_DIR = path.join(os.homedir(), '.config', 'streaming-device', 'music');
    const BGM_CANDIDATES = ['ripdisc.mp3', 'ripdisc.ogg', 'ripdisc.wav', 'ripdisc.m4a', 'ripdisc.flac'];
    let bgmAudio = null;
    let bgmFilePath = '';
    let bgmFadeTimer = null;

    function findRipBgmFile() {
        try {
            fs.mkdirSync(BGM_DIR, { recursive: true });
            const entries = fs.readdirSync(BGM_DIR);
            for (const cand of BGM_CANDIDATES) {
                const hit = entries.find(e => e.toLowerCase() === cand);
                if (hit) return path.join(BGM_DIR, hit);
            }
        } catch (e) {}
        try {
            const bundled = path.join(__dirname, 'ripdisc.ogg');
            if (fs.existsSync(bundled)) return bundled;
        } catch (e) {}
        return '';
    }

    function updateBgmUi() {
        const btn = document.getElementById('rip-btn-bgm');
        const icon = document.getElementById('rip-bgm-icon');
        const sub = document.getElementById('rip-bgm-sub');
        const slider = document.getElementById('cfg-bgm-volume');
        const label = document.getElementById('cfg-bgm-vol-label');
        const volPct = Math.round((Number.isFinite(cfg.bgmVolume) ? cfg.bgmVolume : 0.35) * 100);

        if (slider) slider.value = String(volPct);
        if (label) label.textContent = cfg.bgmMuted ? 'Muted' : `${volPct}%`;
        if (btn) btn.style.display = bgmFilePath ? 'inline-flex' : 'none';
        if (icon) {
            icon.innerHTML = cfg.bgmMuted || volPct === 0
                ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>'
                : '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>';
        }
        if (sub) {
            sub.textContent = bgmFilePath
                ? `Playing: ${bgmFilePath}`
                : `Empty — drop ripdisc.mp3 into ${BGM_DIR}`;
        }
    }

    function fadeBgmTo(targetVol, durationMs = 1000) {
        if (!bgmAudio) return;
        clearInterval(bgmFadeTimer);
        const startVol = bgmAudio.volume;
        const steps = 20;
        const stepMs = Math.max(15, Math.round(durationMs / steps));
        let i = 0;
        bgmFadeTimer = setInterval(() => {
            i++;
            const t = Math.min(1, i / steps);
            if (bgmAudio) bgmAudio.volume = Math.max(0, Math.min(1, startVol + (targetVol - startVol) * t));
            if (t >= 1) clearInterval(bgmFadeTimer);
        }, stepMs);
    }

    function initRipBgm() {
        bgmFilePath = findRipBgmFile();
        updateBgmUi();
        if (!bgmFilePath) return;

        try {
            bgmAudio = new Audio(`file://${encodeURI(bgmFilePath)}`);
            bgmAudio.loop = true;
            bgmAudio.volume = 0;
            const target = cfg.bgmMuted ? 0 : (Number.isFinite(cfg.bgmVolume) ? cfg.bgmVolume : 0.35);
            const p = bgmAudio.play();
            if (p && typeof p.then === 'function') {
                p.then(() => {
                    if (target > 0) fadeBgmTo(target, 1200);
                }).catch(() => {});
            } else if (target > 0) {
                fadeBgmTo(target, 1200);
            }
        } catch (e) {}
    }

    window.toggleRipBgmMute = function () {
        cfg.bgmMuted = !cfg.bgmMuted;
        persistConfig();
        if (bgmAudio) {
            fadeBgmTo(cfg.bgmMuted ? 0 : (Number.isFinite(cfg.bgmVolume) ? cfg.bgmVolume : 0.35), 250);
        }
        updateBgmUi();
    };

    window.setRipBgmVolume = function (val) {
        const pct = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
        cfg.bgmVolume = pct / 100;
        if (pct > 0 && cfg.bgmMuted) cfg.bgmMuted = false;
        persistConfig();
        if (bgmAudio) {
            clearInterval(bgmFadeTimer);
            bgmAudio.volume = cfg.bgmMuted ? 0 : cfg.bgmVolume;
        }
        updateBgmUi();
    };

    window.addEventListener('beforeunload', () => {
        clearInterval(bgmFadeTimer);
        if (bgmAudio) {
            try { bgmAudio.pause(); bgmAudio.src = ''; } catch (e) {}
        }
    });

    // === PERSISTENT RIP LOGS ===
    window.loadRipLogs = async function () {
        if (!ipcRenderer) return;
        const sel = document.getElementById('rip-log-select');
        const sub = document.getElementById('rip-logs-dir-sub');
        try {
            const res = await ipcRenderer.invoke('rip-disc-list-logs');
            if (sub && res && res.logsDir) sub.textContent = `Saved in: ${res.logsDir}`;
            if (!sel) return;
            const logs = (res && Array.isArray(res.logs)) ? res.logs : [];
            if (logs.length === 0) {
                sel.innerHTML = '<option value="">No saved logs yet</option>';
                return;
            }
            const prev = sel.value;
            sel.innerHTML = logs.map(l => {
                const kb = Math.max(1, Math.round((l.size || 0) / 1024));
                return `<option value="${escapeHtml(l.name)}">${escapeHtml(l.name)} (${kb} KB)</option>`;
            }).join('');
            if (prev && logs.some(l => l.name === prev)) sel.value = prev;
        } catch (e) {}
    };

    window.viewSelectedRipLog = async function (onlyIfOpen = false) {
        if (!ipcRenderer) return;
        const sel = document.getElementById('rip-log-select');
        const box = document.getElementById('settings-rip-log-viewer');
        const btn = document.getElementById('btn-view-rip-log');
        if (!sel || !box) return;
        if (onlyIfOpen && box.style.display === 'none') return;
        const filename = sel.value;
        if (!filename) {
            if (!onlyIfOpen) showToast('No log file selected');
            return;
        }
        if (!onlyIfOpen && box.style.display !== 'none' && box.dataset.loadedLog === filename) {
            box.style.display = 'none';
            if (btn) btn.textContent = 'View Log';
            return;
        }
        const res = await ipcRenderer.invoke('rip-disc-read-log', filename).catch(() => null);
        if (res && res.ok) {
            box.textContent = res.content || '(empty log)';
            box.dataset.loadedLog = filename;
            box.style.display = 'block';
            box.scrollTop = box.scrollHeight;
            if (btn) btn.textContent = 'Hide Log';
        } else if (!onlyIfOpen) {
            showToast((res && res.message) || 'Could not read log file');
        }
    };

    // Init
    syncPathsForm();
    loadMakeMkvKeyUi();
    detectTools();
    refreshDriveAndSpace();
    refreshHwProfile();
    initRipBgm();
    if (ipcRenderer) {
        ipcRenderer.on('rip-disc-state', (_e, st) => applyBackgroundRipState(st));
        ipcRenderer.invoke('rip-disc-get-state').then(st => {
            applyBackgroundRipState(st);
            window.loadRecoverableJobs();
        }).catch(() => {});
    }
    setInterval(() => {
        if (!activeJob || queueMode) refreshDriveAndSpace();
    }, 3500);
})();

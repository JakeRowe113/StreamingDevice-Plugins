(function () {
    'use strict';

    const fs = require('fs');
    const path = require('path');
    const { execFile } = require('child_process');
    let ipcRenderer = null;
    try { ipcRenderer = require('electron').ipcRenderer; } catch (e) {}

    let driveState = {
        dev: '/dev/sr0',
        hasDrive: false,
        hasMedia: false,
        mediaType: 'dvd', // 'dvd' | 'bluray' | 'uhd' | 'cd'
        mediaLabel: '',
        model: ''
    };
    let deps = { vlc: false, dvdcss: false, bluray: false, aacs: false, mmbd: false };
    let busy = false;
    let toastTimer = null;

    function showToast(msg) {
        const el = document.getElementById('dp-toast');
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

    async function checkDeps() {
        const [vlcRes, ldRes] = await Promise.all([
            runCmd('which', ['vlc'], 2000),
            runCmd('ldconfig', ['-p'], 3000)
        ]);
        const ldText = ldRes.ok ? ldRes.stdout : '';
        const hasMmbd = [
            '/snap/makemkv/current/usr/lib/libmmbd.so.0',
            '/usr/lib/libmmbd.so.0',
            '/usr/lib/x86_64-linux-gnu/libmmbd.so.0',
            '/usr/local/lib/libmmbd.so.0'
        ].some(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
        deps = {
            vlc: Boolean(vlcRes.ok && vlcRes.stdout.trim()),
            dvdcss: /libdvdcss\.so/i.test(ldText),
            bluray: /libbluray\.so/i.test(ldText),
            aacs: /libaacs\.so/i.test(ldText),
            mmbd: hasMmbd
        };

        const badgesEl = document.getElementById('dp-lib-badges');
        if (badgesEl) {
            badgesEl.innerHTML = [
                { name: 'VLC', ok: deps.vlc },
                { name: 'libdvdcss2', ok: deps.dvdcss },
                { name: 'libbluray', ok: deps.bluray },
                { name: 'libaacs', ok: deps.aacs },
                { name: '4K UHD (libmmbd)', ok: deps.mmbd }
            ].map(d => `<span class="pill ${d.ok ? 'ready' : 'error'}"><span class="dot"></span>${d.name}</span>`).join('');
        }

        const sumEl = document.getElementById('dp-deps-summary');
        if (sumEl) {
            const missing = [];
            if (!deps.vlc) missing.push('VLC');
            if (!deps.dvdcss) missing.push('libdvdcss2 (commercial DVDs)');
            if (!deps.bluray) missing.push('libbluray');
            if (!deps.mmbd) missing.push('MakeMKV libmmbd (4K UHD decryption)');
            sumEl.textContent = missing.length === 0
                ? 'All playback libraries are installed and ready (DVD, Blu-Ray & 4K UHD).'
                : `Missing: ${missing.join(', ')}. Click Install / Update All to set up.`;
        }
        renderUi();
    }

    async function refreshDrive() {
        const dev = ['/dev/sr0', '/dev/cdrom', '/dev/dvd'].find(d => {
            try { return fs.existsSync(d); } catch (e) { return false; }
        });

        if (!dev) {
            driveState = { dev: '', hasDrive: false, hasMedia: false, mediaType: 'dvd', mediaLabel: '', model: '' };
            renderUi();
            return;
        }

        const udevRes = await runCmd('udevadm', ['info', '--query=property', `--name=${dev}`], 2500);
        const props = {};
        if (udevRes.ok && udevRes.stdout) {
            udevRes.stdout.split('\n').forEach(line => {
                const idx = line.indexOf('=');
                if (idx > 0) props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
            });
        }

        const hasMedia = props.ID_CDROM_MEDIA === '1';
        let rawLabel = (props.ID_FS_LABEL || '').trim();
        if (hasMedia && !rawLabel) {
            const lb = await runCmd('lsblk', ['-no', 'LABEL', dev], 2000);
            if (lb.ok) rawLabel = lb.stdout.trim().split('\n')[0].trim();
        }
        const label = rawLabel.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
        const model = (props.ID_MODEL || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

        let mediaType = 'dvd';
        if (props.ID_CDROM_MEDIA_BD === '1') {
            let isUhd = false;
            try {
                const realDev = fs.realpathSync(dev);
                const sectors = parseInt(fs.readFileSync(`/sys/block/${path.basename(realDev)}/size`, 'utf8').trim(), 10);
                if (Number.isFinite(sectors) && sectors > 105000000) isUhd = true;
            } catch (e) {}
            if (!isUhd) {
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
                            if (buf.toString('ascii') === 'INDX0300') isUhd = true;
                        }
                    } catch (e) {}
                }
            }
            mediaType = isUhd ? 'uhd' : 'bluray';
        }
        else if (props.ID_CDROM_MEDIA_DVD === '1') mediaType = 'dvd';
        else if (props.ID_CDROM_MEDIA_CD === '1') mediaType = 'cd';

        driveState = {
            dev,
            hasDrive: true,
            hasMedia,
            mediaType,
            mediaLabel: label,
            model
        };
        renderUi();
    }

    function renderUi() {
        const hero = document.getElementById('dp-disc-hero');
        const eyebrow = document.getElementById('dp-eyebrow');
        const title = document.getElementById('dp-title');
        const sub = document.getElementById('dp-sub');
        const typePill = document.getElementById('dp-type-pill');
        const playBtn = document.getElementById('dp-btn-play');
        const directBtn = document.getElementById('dp-btn-play-direct');
        const driveInfo = document.getElementById('dp-drive-info');

        if (hero) hero.classList.toggle('has-disc', driveState.hasMedia);
        if (driveInfo) {
            driveInfo.textContent = driveState.hasDrive
                ? `${driveState.model || 'Optical Drive'} (${driveState.dev})`
                : 'No optical drive detected on this machine.';
        }

        const typeLabels = { uhd: '4K UHD Blu-Ray', bluray: 'Blu-Ray', dvd: 'DVD', cd: 'Audio CD' };
        const typeName = typeLabels[driveState.mediaType] || 'Disc';

        if (typePill) {
            if (driveState.hasMedia) {
                typePill.style.display = 'inline-flex';
                typePill.className = 'pill ready';
                typePill.innerHTML = `<span class="dot"></span>${typeName} Ready`;
            } else if (driveState.hasDrive) {
                typePill.style.display = 'inline-flex';
                typePill.className = 'pill warn';
                typePill.innerHTML = '<span class="dot"></span>No Disc';
            } else {
                typePill.style.display = 'none';
            }
        }

        if (!driveState.hasDrive) {
            if (eyebrow) eyebrow.textContent = 'Optical Drive';
            if (title) title.textContent = 'No Optical Drive Found';
            if (sub) sub.textContent = 'Connect a USB or internal DVD/Blu-Ray drive to play discs.';
        } else if (!driveState.hasMedia) {
            if (eyebrow) eyebrow.textContent = driveState.model || 'Optical Drive Ready';
            if (title) title.textContent = 'Insert a Disc';
            if (sub) sub.textContent = 'Insert a DVD, Blu-Ray, or Audio CD and it will appear here automatically.';
        } else {
            if (eyebrow) eyebrow.textContent = `${typeName} Detected`;
            if (title) title.textContent = driveState.mediaLabel || `${typeName} Disc`;
            if (sub) {
                sub.textContent = !deps.vlc
                    ? 'VLC is required to play discs — open Settings (⚙) to install.'
                    : (!deps.dvdcss && driveState.mediaType === 'dvd'
                        ? 'Tip: Install libdvdcss2 in Settings (⚙) if this commercial DVD fails to decrypt.'
                        : 'Ready for fullscreen playback with interactive disc menus.');
            }
        }

        const canPlay = !busy && deps.vlc && driveState.hasMedia;
        if (playBtn) {
            playBtn.disabled = !canPlay;
            playBtn.textContent = !deps.vlc
                ? 'Install VLC in Settings (⚙)'
                : (driveState.hasMedia ? `Play ${typeName}` : 'Insert a Disc to Play');
        }
        if (directBtn) {
            const showDirect = canPlay && (driveState.mediaType === 'dvd' || driveState.mediaType === 'bluray');
            directBtn.style.display = showDirect ? '' : 'none';
        }
    }

    window.playInsertedDisc = async function (withMenus = true) {
        if (!ipcRenderer || !driveState.hasMedia || !deps.vlc || busy) return;
        const res = await ipcRenderer.invoke('launch-disc-player', {
            device: driveState.dev || '/dev/sr0',
            mediaType: driveState.mediaType,
            menus: Boolean(withMenus)
        });
        if (!res || !res.ok) {
            showToast((res && res.message) || 'Could not launch VLC disc player.');
        }
    };

    window.ejectOpticalDisc = async function () {
        const dev = driveState.dev || '/dev/sr0';
        await runCmd('udisksctl', ['unmount', '--no-user-interaction', '-b', dev], 3000);
        await runCmd('eject', ['-i', 'off', dev], 3000);
        let res = await runCmd('eject', [dev], 6000);
        if (!res.ok) res = await runCmd('eject', ['/dev/cdrom'], 6000);
        if (!res.ok && ipcRenderer) {
            const helperRes = await ipcRenderer.invoke('run-plugin-helper', {
                pluginId: 'disc-player',
                scriptName: 'disc-player-helper.sh',
                args: ['eject-disc']
            }).catch(() => ({ ok: false }));
            if (helperRes && helperRes.ok) res = { ok: true };
        }
        showToast(res.ok ? 'Disc ejected' : 'Could not eject disc');
        setTimeout(refreshDrive, 800);
    };

    window.openDpSettings = function () {
        document.getElementById('dp-settings-overlay')?.classList.add('open');
        checkDeps();
        refreshDrive();
    };

    window.closeDpSettings = function () {
        document.getElementById('dp-settings-overlay')?.classList.remove('open');
    };

    window.installDiscPlayerDeps = async function () {
        if (!ipcRenderer || busy) return;
        busy = true;
        renderUi();
        const btn = document.getElementById('dp-btn-install');
        const logEl = document.getElementById('dp-install-log');
        if (btn) { btn.disabled = true; btn.textContent = 'Installing...'; }
        if (logEl) { logEl.style.display = 'block'; logEl.textContent = 'Installing VLC & disc playback libraries...\n'; }

        const onLog = (_e, payload) => {
            if (payload && payload.pluginId === 'disc-player' && payload.line && logEl) {
                logEl.textContent += payload.line + '\n';
                logEl.scrollTop = logEl.scrollHeight;
            }
        };
        ipcRenderer.on('plugin-helper-log', onLog);

        try {
            const res = await ipcRenderer.invoke('run-plugin-helper', {
                pluginId: 'disc-player',
                scriptName: 'disc-player-helper.sh',
                args: ['install-deps']
            });
            if (res && res.ok) {
                showToast('Disc playback libraries installed!');
            } else {
                const msg = (res && (res.stderr || res.stdout)) || 'Permission denied. Re-run install.sh to authorize disc-player-helper.sh.';
                if (logEl) logEl.textContent += msg + '\n';
                showToast(msg.split('\n')[0]);
            }
        } finally {
            ipcRenderer.removeListener('plugin-helper-log', onLog);
            busy = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Install / Update All'; }
            await checkDeps();
        }
    };

    // Init
    checkDeps();
    refreshDrive();
    setInterval(refreshDrive, 3000);
})();

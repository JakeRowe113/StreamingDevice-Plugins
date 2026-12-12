(function () {
    'use strict';

    const { ipcRenderer } = require('electron');

    let currentStatus = null;
    let selectedHostMode = 'shared';
    let toastTimer = null;

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function showToast(msg) {
        const el = document.getElementById('wt-toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
    }

    window.selectHostMode = function (mode) {
        selectedHostMode = mode === 'host-only' ? 'host-only' : 'shared';
        const sharedBtn = document.getElementById('wt-host-mode-shared');
        const hostBtn = document.getElementById('wt-host-mode-host');
        if (sharedBtn) sharedBtn.classList.toggle('active', selectedHostMode === 'shared');
        if (hostBtn) hostBtn.classList.toggle('active', selectedHostMode === 'host-only');
    };

    window.startHostingRoom = async function () {
        const pinInput = document.getElementById('wt-host-pin');
        const autoUrlEl = document.getElementById('wt-host-autosync-url');
        const rawPin = pinInput ? pinInput.value.trim() : '';
        const opts = {
            controlMode: selectedHostMode,
            autoSyncUrl: autoUrlEl ? Boolean(autoUrlEl.checked) : true
        };
        if (rawPin) opts.roomCode = rawPin;

        const res = await ipcRenderer.invoke('watch-sync-host', opts);
        if (res && res.ok) {
            renderStatus(res.status);
            showToast(`Hosting Watch Together room (Code: ${res.status.roomCode || 'Open'})`);
        } else {
            showToast((res && res.message) || 'Could not start hosting.');
        }
    };

    window.joinDiscoveredRoom = async function (ip, port, requiresCode, name) {
        let code = '';
        if (requiresCode) {
            const inputEl = document.getElementById('wt-join-code');
            code = (inputEl && inputEl.value.trim()) || '';
            if (!code) {
                const entered = window.prompt(`Enter room code for "${name}":`, '');
                if (entered === null) return;
                code = entered.trim();
            }
        }
        const res = await ipcRenderer.invoke('watch-sync-join', { ip, port, roomCode: code });
        if (res && res.ok) {
            renderStatus(res.status);
            showToast(`Joined ${name}'s room!`);
        } else {
            showToast((res && res.message) || 'Failed to join room.');
        }
    };

    window.joinByManualIp = async function () {
        const ipRaw = (document.getElementById('wt-join-ip').value || '').trim();
        const code = (document.getElementById('wt-join-code').value || '').trim();
        if (!ipRaw) {
            showToast('Enter a host IP address first.');
            return;
        }
        let ip = ipRaw;
        let port = 41235;
        if (ipRaw.includes(':')) {
            const parts = ipRaw.split(':');
            ip = parts[0].trim();
            port = Number(parts[1]) || 41235;
        }
        const res = await ipcRenderer.invoke('watch-sync-join', { ip, port, roomCode: code });
        if (res && res.ok) {
            renderStatus(res.status);
            showToast(`Connected to ${ip}`);
        } else {
            showToast((res && res.message) || 'Could not connect.');
        }
    };

    window.leaveWatchRoom = async function () {
        const res = await ipcRenderer.invoke('watch-sync-leave');
        if (res && res.status) renderStatus(res.status);
        showToast('Left Watch Together room.');
    };

    window.setActiveControlMode = async function (mode) {
        const res = await ipcRenderer.invoke('watch-sync-update-settings', { controlMode: mode });
        if (res && res.ok) {
            renderStatus(res.status);
            showToast(mode === 'host-only' ? 'Switched to Host-Only Control' : 'Switched to Shared Control');
        }
    };

    window.setActiveAutoSyncUrl = async function () {
        const el = document.getElementById('wt-active-autosync-url');
        const res = await ipcRenderer.invoke('watch-sync-update-settings', { autoSyncUrl: Boolean(el && el.checked) });
        if (res && res.ok) renderStatus(res.status);
    };

    window.launchSyncedApp = async function (url, ua) {
        const res = await ipcRenderer.invoke('watch-sync-launch-url', { url, ua });
        if (!res || !res.ok) {
            showToast((res && res.message) || 'Could not launch URL.');
        }
    };

    window.launchCustomSyncedUrl = function () {
        const input = document.getElementById('wt-custom-url');
        let url = (input && input.value || '').trim();
        if (!url) return;
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        const ua = /youtube\.com\/tv/i.test(url) ? 'tv' : '';
        window.launchSyncedApp(url, ua);
    };

    function renderStatus(st) {
        if (!st) return;
        currentStatus = st;

        const idEl = document.getElementById('wt-device-identity');
        if (idEl) {
            const parts = [st.deviceName || 'Device'];
            if (st.hostname && st.hostname !== st.deviceName) parts.push(`hostname: ${st.hostname}`);
            if (st.localIp) parts.push(`LAN ${st.localIp}`);
            idEl.textContent = parts.join(' • ');
        }

        const badge = document.getElementById('wt-status-badge');
        const badgeText = document.getElementById('wt-status-text');
        if (badge && badgeText) {
            if (st.active) {
                badge.className = 'status-badge success';
                badgeText.textContent = st.role === 'host'
                    ? `Hosting • ${st.peerCount} device${st.peerCount === 1 ? '' : 's'}`
                    : `Synced to ${st.hostInfo ? st.hostInfo.deviceName : 'Host'}`;
            } else {
                badge.className = 'status-badge muted';
                badgeText.textContent = 'Not Paired';
            }
        }

        const activeCard = document.getElementById('wt-active-card');
        const setupGrid = document.getElementById('wt-setup-grid');
        if (activeCard) activeCard.style.display = st.active ? 'flex' : 'none';
        if (setupGrid) setupGrid.style.display = st.active ? 'none' : 'grid';

        if (st.active) {
            const titleEl = document.getElementById('wt-active-title');
            if (titleEl) {
                titleEl.textContent = st.role === 'host'
                    ? `Hosting as ${st.deviceName}`
                    : `Joined ${st.hostInfo ? st.hostInfo.deviceName : 'Room'}`;
            }

            const codeWrap = document.getElementById('wt-room-code-wrap');
            const codeEl = document.getElementById('wt-room-code');
            if (codeWrap && codeEl) {
                if (st.role === 'host') {
                    codeWrap.style.display = 'inline-flex';
                    codeEl.textContent = st.roomCode || 'OPEN';
                } else {
                    codeWrap.style.display = 'none';
                }
            }

            const hostControls = document.getElementById('wt-host-controls');
            const clientMeta = document.getElementById('wt-client-meta');
            if (st.role === 'host') {
                if (hostControls) hostControls.style.display = 'flex';
                if (clientMeta) clientMeta.style.display = 'none';
                const sBtn = document.getElementById('wt-active-mode-shared');
                const hBtn = document.getElementById('wt-active-mode-host');
                const uBox = document.getElementById('wt-active-autosync-url');
                if (sBtn) sBtn.classList.toggle('active', st.controlMode === 'shared');
                if (hBtn) hBtn.classList.toggle('active', st.controlMode === 'host-only');
                if (uBox) uBox.checked = st.autoSyncUrl !== false;
            } else {
                if (hostControls) hostControls.style.display = 'none';
                if (clientMeta) {
                    clientMeta.style.display = 'block';
                    const modeStr = st.controlMode === 'host-only' ? 'Host-Only Control' : 'Shared Control';
                    const rttStr = st.rttMs !== null ? ` • Latency ${st.rttMs} ms` : '';
                    clientMeta.textContent = `${modeStr}${rttStr}`;
                }
            }

            const peersEl = document.getElementById('wt-peers-list');
            if (peersEl) {
                const peers = Array.isArray(st.peers) ? st.peers : [];
                if (peers.length === 0) {
                    peersEl.innerHTML = '<div class="sub">Waiting for devices to join...</div>';
                } else {
                    peersEl.innerHTML = peers.map(p => {
                        const isMe = p.deviceId === st.deviceId;
                        const rolePill = p.role === 'host'
                            ? '<span class="pill host">Host</span>'
                            : '<span class="pill">Peer</span>';
                        const rttPill = (typeof p.rttMs === 'number' && p.role !== 'host')
                            ? `<span class="pill latency">${p.rttMs} ms</span>`
                            : '';
                        const subMeta = [p.hostname, p.ip].filter(Boolean).join(' • ');
                        return `
                            <div class="list-item">
                                <div>
                                    <div class="peer-name">${escapeHtml(p.deviceName)}${isMe ? ' (This Device)' : ''}</div>
                                    ${subMeta ? `<div class="peer-meta">${escapeHtml(subMeta)}</div>` : ''}
                                </div>
                                <div style="display: flex; align-items: center; gap: 6px;">
                                    ${rttPill}
                                    ${rolePill}
                                </div>
                            </div>
                        `;
                    }).join('');
                }
            }
        } else {
            const discEl = document.getElementById('wt-discovered-list');
            const scanLabel = document.getElementById('wt-scan-label');
            const rooms = Array.isArray(st.discoveredRooms) ? st.discoveredRooms : [];
            if (scanLabel) {
                scanLabel.textContent = rooms.length > 0 ? `${rooms.length} found` : 'Listening on LAN...';
            }
            if (discEl) {
                if (rooms.length === 0) {
                    discEl.innerHTML = '<div class="sub">No rooms detected on this network yet. Start hosting on another device, or join by IP below.</div>';
                } else {
                    discEl.innerHTML = rooms.map(r => {
                        const modeStr = r.controlMode === 'host-only' ? 'Host-Only' : 'Shared';
                        const lockStr = r.requiresCode ? 'PIN Required' : 'Open';
                        return `
                            <div class="list-item">
                                <div>
                                    <div class="peer-name">${escapeHtml(r.deviceName)}</div>
                                    <div class="peer-meta">${escapeHtml(r.ip)} • ${r.peerCount} device${r.peerCount === 1 ? '' : 's'} • ${modeStr} • ${lockStr}</div>
                                </div>
                                <button class="btn primary" onclick="joinDiscoveredRoom('${escapeHtml(r.ip)}', ${Number(r.port)}, ${Boolean(r.requiresCode)}, '${escapeHtml(r.deviceName)}')">Join</button>
                            </div>
                        `;
                    }).join('');
                }
            }
        }
    }

    ipcRenderer.on('watch-sync-status', (_e, st) => renderStatus(st));
    ipcRenderer.invoke('watch-sync-get-status').then(renderStatus).catch(() => {});
})();

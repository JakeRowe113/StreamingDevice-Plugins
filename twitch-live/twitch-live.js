(function () {
    'use strict';

    let pollTimer = null;
    let toastTimer = null;

    function showToast(msg) {
        const el = document.getElementById('tl-toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
    }

    function esc(s) {
        return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function getViewerUrl(targetUrl) {
        const appDir = window.__HOST_APP_DIR || '';
        const base = appDir ? `file://${encodeURI(appDir + '/viewer.html')}` : 'viewer.html';
        return `${base}?url=${encodeURIComponent(targetUrl)}`;
    }

    window.openTwitchHome = function () {
        window.location.href = getViewerUrl('https://www.twitch.tv');
    };

    function syncAccountUi() {
        const helper = window.TwitchHelper;
        if (!helper) return;
        const pill = document.getElementById('tl-status-pill');
        const sub = document.getElementById('tl-profile-sub');
        const input = document.getElementById('tl-client-id');
        const linkBtn = document.getElementById('tl-btn-link');
        const testBtn = document.getElementById('tl-btn-test');
        const unlinkBtn = document.getElementById('tl-btn-unlink');

        if (input) input.value = helper.getClientId();
        const profName = (window.ProfileStore && typeof window.ProfileStore.getActiveProfile === 'function')
            ? (window.ProfileStore.getActiveProfile().name || 'Default')
            : 'Default';

        const auth = helper.getAuth();
        if (auth) {
            if (pill) { pill.textContent = `@${auth.login}`; pill.className = 'pill ok'; }
            if (sub) sub.textContent = `Linked to ${auth.displayName} (@${auth.login}) for profile "${profName}".`;
            if (linkBtn) linkBtn.textContent = 'Re-link Twitch Account';
            if (testBtn) testBtn.style.display = '';
            if (unlinkBtn) unlinkBtn.style.display = '';
        } else {
            if (pill) { pill.textContent = 'Not Linked'; pill.className = 'pill'; }
            if (sub) sub.textContent = `Not linked for profile "${profName}". Link via QR code to see followed live streams.`;
            if (linkBtn) linkBtn.textContent = 'Link Twitch Account';
            if (testBtn) testBtn.style.display = 'none';
            if (unlinkBtn) unlinkBtn.style.display = 'none';
        }
    }

    window.refreshStreams = async function (userTriggered = false) {
        const container = document.getElementById('tl-content');
        const helper = window.TwitchHelper;
        if (!container || !helper) return;

        syncAccountUi();
        const auth = helper.getAuth();
        if (!auth) {
            container.innerHTML = `
                <div class="empty">
                    <h2>Link your Twitch account</h2>
                    <p>Sign in with a quick QR code to see all live creators you follow here and on your Home screen banner.</p>
                    <button class="btn primary" onclick="openAccountModal()">Link Twitch Account</button>
                </div>
            `;
            return;
        }

        container.innerHTML = `<div class="empty"><p style="margin:0;">Loading live followed channels...</p></div>`;
        try {
            const streams = await helper.fetchFollowedLiveStreams(24);
            if (!streams || streams.length === 0) {
                container.innerHTML = `
                    <div class="empty">
                        <h2>No followed channels live right now</h2>
                        <p>None of the creators @${esc(auth.login)} follows are currently live.</p>
                        <button class="btn primary" onclick="openTwitchHome()">Browse Twitch.tv</button>
                    </div>
                `;
                if (userTriggered) showToast('No followed channels live');
                return;
            }

            container.innerHTML = `<div class="grid">${streams.map(s => {
                const viewers = helper.formatViewers(s.viewerCount);
                const href = getViewerUrl(s.streamUrl);
                return `
                    <a class="card" href="${href}">
                        <div class="thumb">
                            <img src="${esc(s.thumbnailUrl)}" alt="" loading="lazy">
                            <span class="live-badge">LIVE</span>
                            ${viewers ? `<span class="viewer-badge">${esc(viewers)}</span>` : ''}
                        </div>
                        <div class="card-body">
                            <div class="card-name">${esc(s.userName)}</div>
                            <div class="card-title">${esc(s.title)}</div>
                            <div class="card-game">${esc(s.gameName || 'Live')}</div>
                        </div>
                    </a>
                `;
            }).join('')}</div>`;
            if (userTriggered) showToast(`${streams.length} live channel${streams.length === 1 ? '' : 's'} found`);
        } catch (err) {
            container.innerHTML = `
                <div class="empty">
                    <h2>Could not load Twitch streams</h2>
                    <p>${esc(err.message || 'Check your internet connection or re-link your Twitch account.')}</p>
                    <button class="btn primary" onclick="openAccountModal()">Account Settings</button>
                </div>
            `;
        }
    };

    window.openAccountModal = function () {
        syncAccountUi();
        document.getElementById('tl-modal')?.classList.add('open');
    };

    window.closeAccountModal = function () {
        window.cancelLinkFlow();
        document.getElementById('tl-modal')?.classList.remove('open');
    };

    window.onClientIdChange = function () {
        const val = (document.getElementById('tl-client-id')?.value || '').trim();
        if (window.TwitchHelper) window.TwitchHelper.saveClientId(val);
    };

    window.cancelLinkFlow = function () {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        document.getElementById('tl-device-box')?.classList.remove('show');
        const cBtn = document.getElementById('tl-btn-cancel');
        const lBtn = document.getElementById('tl-btn-link');
        if (cBtn) cBtn.style.display = 'none';
        if (lBtn) lBtn.disabled = false;
    };

    window.startLinkFlow = async function () {
        const helper = window.TwitchHelper;
        if (!helper) return;
        window.cancelLinkFlow();
        const clientId = (document.getElementById('tl-client-id')?.value || '').trim();
        if (!clientId) { showToast('Enter your Twitch Client ID first.'); return; }

        const lBtn = document.getElementById('tl-btn-link');
        const cBtn = document.getElementById('tl-btn-cancel');
        const box = document.getElementById('tl-device-box');
        const qr = document.getElementById('tl-qr-img');
        const codeEl = document.getElementById('tl-user-code');
        const pollEl = document.getElementById('tl-poll-status');
        if (lBtn) lBtn.disabled = true;

        const res = await helper.startDeviceAuth(clientId);
        if (!res.ok) {
            if (lBtn) lBtn.disabled = false;
            showToast(res.message || 'Could not start Twitch login');
            return;
        }

        if (codeEl) codeEl.textContent = res.userCode;
        if (qr) qr.src = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(res.verificationUri)}`;
        if (pollEl) pollEl.textContent = 'Waiting for approval on your phone...';
        if (box) box.classList.add('show');
        if (cBtn) cBtn.style.display = '';

        const intervalMs = Math.max(4, Number(res.interval) || 5) * 1000;
        const expiresAt = Date.now() + (Number(res.expiresIn) || 1800) * 1000;

        pollTimer = setInterval(async () => {
            if (Date.now() > expiresAt) {
                window.cancelLinkFlow();
                showToast('Twitch activation code expired.');
                return;
            }
            const pr = await helper.pollDeviceToken(clientId, res.deviceCode);
            if (pr.status === 'authorized') {
                window.cancelLinkFlow();
                syncAccountUi();
                showToast(`Linked Twitch account @${pr.auth.login}!`);
                window.refreshStreams(false);
            } else if (pr.status === 'error') {
                window.cancelLinkFlow();
                showToast(pr.message || 'Twitch authorization failed.');
            }
        }, intervalMs);
    };

    window.testConnection = async function () {
        const helper = window.TwitchHelper;
        if (!helper) return;
        try {
            const streams = await helper.fetchFollowedLiveStreams(5);
            showToast(`Twitch connected (${streams.length} live now)`);
        } catch (err) {
            showToast(err.message || 'Twitch connection failed');
        }
    };

    window.unlinkAccount = function () {
        if (window.TwitchHelper) window.TwitchHelper.clearAuth();
        syncAccountUi();
        window.refreshStreams(false);
        showToast('Twitch account unlinked');
    };

    window.refreshStreams(false);
})();

/**
 * twitch.js
 * Twitch Helix API & OAuth Device Code Flow helper for StreamingDevice-Host.
 * Stores Client ID globally and OAuth tokens per active profile so each profile
 * sees its own live followed Twitch creators on the Home screen banner.
 */
(function () {
    'use strict';

    const CLIENT_ID_KEY = 'twitch_client_id';
    const DEFAULT_AUTH_KEY = 'twitch_auth_v1';

    function getAuthStorageKey() {
        if (window.ProfileStore && typeof window.ProfileStore.getTwitchAuthKey === 'function') {
            return window.ProfileStore.getTwitchAuthKey();
        }
        return DEFAULT_AUTH_KEY;
    }

    function getClientId() {
        try {
            return (localStorage.getItem(CLIENT_ID_KEY) || '').trim();
        } catch (e) {
            return '';
        }
    }

    function saveClientId(id) {
        try {
            const clean = String(id || '').trim();
            if (clean) localStorage.setItem(CLIENT_ID_KEY, clean);
            else localStorage.removeItem(CLIENT_ID_KEY);
        } catch (e) {}
    }

    function getAuth() {
        try {
            const raw = localStorage.getItem(getAuthStorageKey());
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            return (parsed && parsed.accessToken && parsed.userId) ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    function saveAuth(authObj) {
        try {
            localStorage.setItem(getAuthStorageKey(), JSON.stringify(authObj));
        } catch (e) {}
    }

    function clearAuth() {
        try {
            localStorage.removeItem(getAuthStorageKey());
        } catch (e) {}
    }

    async function fetchTwitchUser(clientId, accessToken) {
        const res = await fetch('https://api.twitch.tv/helix/users', {
            headers: {
                'Client-Id': clientId,
                'Authorization': `Bearer ${accessToken}`
            }
        });
        if (!res.ok) throw new Error(`Twitch user lookup failed (HTTP ${res.status})`);
        const data = await res.json();
        const user = data && data.data && data.data[0];
        if (!user) throw new Error('No Twitch user returned.');
        return {
            userId: user.id,
            login: user.login,
            displayName: user.display_name || user.login,
            profileImage: user.profile_image_url || ''
        };
    }

    async function startDeviceAuth(clientIdOverride) {
        const clientId = (clientIdOverride || getClientId()).trim();
        if (!clientId) {
            return { ok: false, message: 'Enter your Twitch Client ID first.' };
        }
        saveClientId(clientId);
        try {
            const body = new URLSearchParams({
                client_id: clientId,
                scopes: 'user:read:follows'
            });
            const res = await fetch('https://id.twitch.tv/oauth2/device', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString()
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.device_code || !data.user_code) {
                return {
                    ok: false,
                    message: data.message || `Twitch rejected Client ID (HTTP ${res.status}). Make sure your app is set to "Public" client type in dev.twitch.tv.`
                };
            }
            return {
                ok: true,
                deviceCode: data.device_code,
                userCode: data.user_code,
                verificationUri: data.verification_uri || 'https://www.twitch.tv/activate',
                expiresIn: data.expires_in || 1800,
                interval: data.interval || 5
            };
        } catch (err) {
            return { ok: false, message: err.message || 'Could not reach Twitch OAuth.' };
        }
    }

    async function pollDeviceToken(clientId, deviceCode) {
        try {
            const body = new URLSearchParams({
                client_id: clientId,
                scopes: 'user:read:follows',
                device_code: deviceCode,
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
            });
            const res = await fetch('https://id.twitch.tv/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString()
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.access_token) {
                const user = await fetchTwitchUser(clientId, data.access_token);
                const auth = {
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token || '',
                    expiresAt: Date.now() + ((data.expires_in || 14400) * 1000) - 60000,
                    userId: user.userId,
                    login: user.login,
                    displayName: user.displayName,
                    profileImage: user.profileImage
                };
                saveAuth(auth);
                return { status: 'authorized', auth };
            }
            const msg = String(data.message || '').toLowerCase();
            if (msg.includes('authorization_pending')) return { status: 'pending' };
            if (msg.includes('slow_down')) return { status: 'slow_down' };
            if (msg.includes('expired') || msg.includes('invalid device code')) {
                return { status: 'expired', message: 'Activation code expired. Click Link Twitch Account to try again.' };
            }
            return { status: 'error', message: data.message || `Twitch auth failed (HTTP ${res.status})` };
        } catch (err) {
            return { status: 'pending' };
        }
    }

    async function refreshAccessToken() {
        const clientId = getClientId();
        const auth = getAuth();
        if (!clientId || !auth || !auth.refreshToken) return null;
        try {
            const body = new URLSearchParams({
                client_id: clientId,
                grant_type: 'refresh_token',
                refresh_token: auth.refreshToken
            });
            const res = await fetch('https://id.twitch.tv/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString()
            });
            if (!res.ok) return null;
            const data = await res.json();
            if (!data.access_token) return null;
            const updated = Object.assign({}, auth, {
                accessToken: data.access_token,
                refreshToken: data.refresh_token || auth.refreshToken,
                expiresAt: Date.now() + ((data.expires_in || 14400) * 1000) - 60000
            });
            saveAuth(updated);
            return updated;
        } catch (e) {
            return null;
        }
    }

    async function getValidAuth() {
        const clientId = getClientId();
        let auth = getAuth();
        if (!clientId || !auth) return null;
        if (auth.expiresAt && Date.now() >= auth.expiresAt && auth.refreshToken) {
            const refreshed = await refreshAccessToken();
            if (refreshed) auth = refreshed;
        }
        return { clientId, auth };
    }

    async function fetchFollowedLiveStreams(limit = 6) {
        const creds = await getValidAuth();
        if (!creds) return [];
        const { clientId } = creds;
        let { auth } = creds;

        const callApi = (token) => fetch(
            `https://api.twitch.tv/helix/streams/followed?user_id=${encodeURIComponent(auth.userId)}&first=${Math.min(20, limit)}`,
            {
                headers: {
                    'Client-Id': clientId,
                    'Authorization': `Bearer ${token}`
                }
            }
        );

        try {
            let res = await callApi(auth.accessToken);
            if (res.status === 401 && auth.refreshToken) {
                const refreshed = await refreshAccessToken();
                if (refreshed) {
                    auth = refreshed;
                    res = await callApi(auth.accessToken);
                }
            }
            if (!res.ok) return [];
            const json = await res.json();
            const nowTs = Date.now();
            return (json.data || []).map(s => ({
                id: s.id,
                userId: s.user_id,
                userLogin: s.user_login,
                userName: s.user_name || s.user_login,
                gameName: s.game_name || 'Live',
                title: s.title || 'Live on Twitch',
                viewerCount: typeof s.viewer_count === 'number' ? s.viewer_count : 0,
                thumbnailUrl: (s.thumbnail_url || '')
                    .replace('{width}', '1920')
                    .replace('{height}', '1080') + `?t=${Math.floor(nowTs / 60000)}`,
                streamUrl: `https://www.twitch.tv/${encodeURIComponent(s.user_login)}`
            }));
        } catch (e) {
            return [];
        }
    }

    function formatViewers(n) {
        if (!n || n < 0) return '';
        if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M viewers`;
        if (n >= 1000) return `${(n / 1000).toFixed(1)}K viewers`;
        return `${n} viewers`;
    }

    window.TwitchHelper = {
        getClientId,
        saveClientId,
        getAuth,
        saveAuth,
        clearAuth,
        startDeviceAuth,
        pollDeviceToken,
        refreshAccessToken,
        fetchFollowedLiveStreams,
        formatViewers
    };
})();

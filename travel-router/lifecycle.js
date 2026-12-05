/**
 * lifecycle.js — Install, Uninstall, and Boot Auto-Start hooks for Travel Router (PIA VPN).
 */
const path = require('path');

async function onInstall({ pluginDir, log, execCmd, runStreamingCmd }) {
    const travelRouter = require(path.join(pluginDir, 'travel-router.js'));
    log('Checking OpenVPN, iptables, dnsmasq-base, and unzip dependencies...');
    const [ovpnCheck, unzipCheck] = await Promise.all([
        execCmd('which', ['openvpn'], 3000),
        execCmd('which', ['unzip'], 3000)
    ]);

    if (!ovpnCheck.ok || !unzipCheck.ok) {
        log('Installing required networking packages (openvpn, iptables, dnsmasq-base, unzip)...');
        await travelRouter.runPrivilegedHelper(['install-deps'], log);
        const recheck = await execCmd('which', ['openvpn'], 3000);
        if (!recheck.ok) {
            return {
                ok: false,
                message: 'OpenVPN/unzip not installed yet. Run "sudo apt-get install -y openvpn iptables dnsmasq-base unzip" once on the device, then click Install again.'
            };
        }
    }

    const dlRes = await travelRouter.downloadPiaProfiles(log);
    if (!dlRes.ok) return dlRes;

    return { ok: true };
}

async function onUninstall({ pluginDir, log }) {
    try {
        const travelRouter = require(path.join(pluginDir, 'travel-router.js'));
        log('Stopping active Travel Router tunnel & hotspot (if running)...');
        await travelRouter.stopRouter(log).catch(() => {});
        log('Removing PIA OpenVPN profiles & Travel Router credentials...');
        travelRouter.removeLocalData();
    } catch (e) {}
    return { ok: true };
}

async function onBoot({ pluginDir, execCmd }) {
    try {
        const travelRouter = require(path.join(pluginDir, 'travel-router.js'));
        const cfg = travelRouter.loadConfig();
        if (!cfg) return;

        const st = await travelRouter.getRouterStatus();
        if (st && st.running) {
            travelRouter.writeHostNetworkState(true, {
                wanIface: cfg.wanInterface,
                lanIface: st.activeLanDev || cfg.lanInterface,
                lanIp: st.lanGateway || '10.42.0.1',
                lanSsid: cfg.ssid,
                vpnIface: 'tun_pia0'
            });
            return;
        }

        // Always bring up the LAN Wi-Fi hotspot on boot (if configured) so phones can control the TV even without WAN/VPN
        const hasLanConfigured = Boolean(cfg.lanInterface && (!/^wl/i.test(cfg.lanInterface) || (cfg.wifiPassword && cfg.wifiPassword.length >= 8)));
        if (hasLanConfigured && !(st && st.lanUp)) {
            await travelRouter.startLanOnly(cfg).catch(() => {});
        }

        if (!cfg.autoStartOnBoot) return;

        // Wait up to 18s after cold boot for WAN interface to receive an IPv4 address
        if (cfg.wanInterface) {
            for (let i = 0; i < 12; i++) {
                const ipCheck = await execCmd('ip', ['-4', 'addr', 'show', 'dev', cfg.wanInterface], 2500);
                if (ipCheck.ok && /inet\s+[0-9.]+/.test(ipCheck.stdout)) break;
                await new Promise(r => setTimeout(r, 1500));
            }
        }

        const res = await travelRouter.startRouter(cfg);
        if (!res.ok) {
            console.warn('Travel Router auto-start VPN on boot failed (LAN hotspot remains active):', res.message);
        }
    } catch (e) {
        console.warn('Travel Router boot hook skipped:', e.message);
    }
}

async function getNetworkState({ pluginDir }) {
    try {
        const travelRouter = require(path.join(pluginDir, 'travel-router.js'));
        if (typeof travelRouter.getNetworkState === 'function') {
            return await travelRouter.getNetworkState();
        }
    } catch (e) {}
    return null;
}

module.exports = { onInstall, onUninstall, onBoot, getNetworkState };

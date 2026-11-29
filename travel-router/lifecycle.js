/**
 * lifecycle.js — Install & Uninstall hooks for the Travel Router (PIA VPN) plugin.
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
        let depRes = await runStreamingCmd('sudo', ['-n', travelRouter.HELPER_SCRIPT, 'install-deps'], log, 240000);
        if (!depRes.ok) {
            depRes = await runStreamingCmd('sudo', ['-n', 'apt-get', 'install', '-y', 'openvpn', 'iptables', 'dnsmasq-base', 'curl', 'unzip'], log, 240000);
        }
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

module.exports = { onInstall, onUninstall };

/**
 * travel-router.js
 * Backend manager for the StreamingDevice-Host Travel Router (PIA VPN) Plugin.
 * Handles network interface discovery (WAN/LAN), Private Internet Access OpenVPN
 * server profiles, secure config storage, start/stop lifecycle, and client/IP status.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const CONFIG_ROOT = path.join(os.homedir(), '.config', 'streaming-device');
const HOST_NETWORK_STATE_FILE = path.join(CONFIG_ROOT, 'network-state.json');
const TR_DIR = path.join(CONFIG_ROOT, 'travel-router');
const OVPN_DIR = path.join(TR_DIR, 'ovpn');
const CONFIG_FILE = path.join(TR_DIR, 'config.json');
const AUTH_FILE = path.join(TR_DIR, 'pia-auth.txt');
const RUNTIME_CFG_FILE = path.join(TR_DIR, 'runtime-start.json');
const HELPER_SCRIPT = path.join(__dirname, 'travel-router-helper.sh');
const OVPN_LOG_FILE = '/run/streaming-travel-router/ovpn.log';
const PIA_OVPN_ZIP_URL = 'https://www.privateinternetaccess.com/openvpn/openvpn.zip';

const DEFAULT_CONFIG = {
    wanInterface: '',
    lanInterface: '',
    ssid: 'Rowe-Travel-VPN',
    wifiPassword: '',
    band: 'bg', // 'bg' (2.4 GHz) | 'a' (5 GHz)
    piaUsername: '',
    piaPassword: '',
    piaRegion: 'us_east.ovpn',
    killSwitch: true,
    autoStartOnBoot: false,
    wanMacMode: 'default', // 'default' | 'random' | 'custom'
    wanCustomMac: ''
};

function escapeWifiQrField(str) {
    return String(str || '').replace(/([\\;,:"])/g, '\\$1');
}

function buildWifiQrPayload(ssid, password) {
    const s = escapeWifiQrField(ssid || 'Rowe-Travel-VPN');
    const p = escapeWifiQrField(password || '');
    return p ? `WIFI:T:WPA;S:${s};P:${p};;` : `WIFI:T:nopass;S:${s};;`;
}

function isValidMac(mac) {
    return /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(String(mac || '').trim());
}

function generateRandomMac() {
    const bytes = [];
    for (let i = 0; i < 6; i++) bytes.push(Math.floor(Math.random() * 256));
    // Locally administered, unicast MAC (bit 1 = 1, bit 0 = 0)
    bytes[0] = (bytes[0] | 0x02) & 0xfe;
    return bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
}

function ensureDirs() {
    if (!fs.existsSync(CONFIG_ROOT)) fs.mkdirSync(CONFIG_ROOT, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(TR_DIR)) fs.mkdirSync(TR_DIR, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(OVPN_DIR)) fs.mkdirSync(OVPN_DIR, { recursive: true, mode: 0o700 });
}

function writeHostNetworkState(active, details = {}) {
    ensureDirs();
    const cfg = loadConfig();
    const lanIface = details.lanIface || cfg.lanInterface || '';
    const wanIface = details.wanIface || cfg.wanInterface || '';
    const payload = {
        pluginId: 'travel-router',
        pluginName: 'Travel Router',
        active: Boolean(active),
        isolateWan: Boolean(active),
        wanIface: active ? wanIface : '',
        lanIface: active ? lanIface : '',
        lanIp: active ? (details.lanIp || '10.42.0.1') : '',
        lanSsid: active ? (details.lanSsid || cfg.ssid || 'Rowe-Travel-VPN') : '',
        vpnIface: active ? (details.vpnIface || 'tun_pia0') : '',
        protectedWifiIfaces: active && lanIface ? [lanIface] : [],
        updatedAt: new Date().toISOString()
    };
    try {
        const tmp = `${HOST_NETWORK_STATE_FILE}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, HOST_NETWORK_STATE_FILE);
    } catch (e) {}
    return payload;
}

async function notifyHostNetworkChanged() {
    if (typeof process !== 'undefined' && process.type === 'renderer') {
        try {
            const { ipcRenderer } = require('electron');
            await ipcRenderer.invoke('notify-network-state-changed');
        } catch (e) {}
    }
}

async function getNetworkState() {
    const st = await getRouterStatus();
    const active = Boolean(st.running || st.lanUp);
    const lanIface = st.activeLanDev || st.config.lanInterface || '';
    return {
        pluginId: 'travel-router',
        pluginName: 'Travel Router',
        active,
        isolateWan: active,
        wanIface: active ? (st.config.wanInterface || '') : '',
        lanIface: active ? lanIface : '',
        lanIp: active ? (st.lanGateway || '10.42.0.1') : '',
        lanSsid: active ? (st.config.ssid || 'Rowe-Travel-VPN') : '',
        vpnIface: st.tunUp ? 'tun_pia0' : '',
        protectedWifiIfaces: active && lanIface ? [lanIface] : []
    };
}

function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            return Object.assign({}, DEFAULT_CONFIG, raw || {});
        }
    } catch (e) {}
    return Object.assign({}, DEFAULT_CONFIG);
}

function saveConfig(partial) {
    ensureDirs();
    const merged = Object.assign({}, loadConfig(), partial || {});
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), { mode: 0o600 });
        try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (e) {}
    } catch (e) {
        console.error('Failed to save Travel Router config:', e);
    }
    return merged;
}

function execCmd(bin, args, timeout = 8000) {
    return new Promise((resolve) => {
        execFile(bin, args, { timeout, env: Object.assign({}, process.env, { LC_ALL: 'C' }) }, (error, stdout, stderr) => {
            resolve({
                ok: !error,
                stdout: (stdout || '').toString(),
                stderr: (stderr || '').toString(),
                error
            });
        });
    });
}

function runStreaming(bin, args, onLog, timeoutMs = 90000) {
    return new Promise((resolve) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        let done = false;
        let child;
        try {
            child = spawn(bin, args, { env: Object.assign({}, process.env, { LC_ALL: 'C' }) });
        } catch (err) {
            resolve({ ok: false, stdout: '', stderr: err.message });
            return;
        }
        const timer = setTimeout(() => {
            if (!done) {
                done = true;
                try { child.kill('SIGTERM'); } catch (e) {}
                resolve({ ok: false, stdout: stdoutBuf, stderr: stderrBuf + '\nTimed out.' });
            }
        }, timeoutMs);

        const emitLines = (chunk) => {
            if (typeof onLog !== 'function') return;
            chunk.toString().split(/[\r\n]+/).map(s => s.trim()).filter(Boolean).forEach(l => onLog(l));
        };
        child.stdout.on('data', (d) => { stdoutBuf += d.toString(); emitLines(d); });
        child.stderr.on('data', (d) => { stderrBuf += d.toString(); emitLines(d); });
        child.on('error', (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ ok: false, stdout: stdoutBuf, stderr: err.message });
        });
        child.on('close', (code) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ ok: code === 0, stdout: stdoutBuf, stderr: stderrBuf });
        });
    });
}

function hasPiaProfilesSync() {
    try {
        if (!fs.existsSync(OVPN_DIR)) return false;
        return fs.readdirSync(OVPN_DIR).some(f => f.toLowerCase().endsWith('.ovpn'));
    } catch (e) {
        return false;
    }
}

async function downloadPiaProfiles(onLog = null) {
    const log = (m) => { if (typeof onLog === 'function') onLog(m); };
    ensureDirs();
    const zipPath = path.join(TR_DIR, 'pia-openvpn.zip');

    log('Downloading official Private Internet Access OpenVPN server profiles...');
    const dlRes = await runStreaming('curl', ['-fsSL', '--max-time', '45', '-o', zipPath, PIA_OVPN_ZIP_URL], log, 50000);
    if (!dlRes.ok || !fs.existsSync(zipPath)) {
        return { ok: false, message: (dlRes.stderr || 'Failed to download PIA OpenVPN profiles. Check internet connection.').trim() };
    }

    log('Extracting PIA server profiles & certificates...');
    const unzipRes = await runStreaming('unzip', ['-o', '-q', zipPath, '-d', OVPN_DIR], log, 30000);
    try { fs.unlinkSync(zipPath); } catch (e) {}

    if (!unzipRes.ok || !hasPiaProfilesSync()) {
        return { ok: false, message: (unzipRes.stderr || 'Failed to extract PIA OpenVPN archive.').trim() };
    }

    const count = listPiaRegions().length;
    log(`Loaded ${count} PIA VPN server regions.`);
    return { ok: true, count };
}

function formatRegionName(filename) {
    const base = filename.replace(/\.ovpn$/i, '');
    return base
        .split(/[_-]+/)
        .map(w => {
            const up = w.toUpperCase();
            if (['US', 'UK', 'CA', 'DE', 'NL', 'JP', 'AU', 'FR', 'CH', 'SE', 'IT', 'ES', 'UAE', 'DC', 'NYC'].includes(up)) return up;
            return w.charAt(0).toUpperCase() + w.slice(1);
        })
        .join(' ');
}

function listPiaRegions() {
    try {
        if (!fs.existsSync(OVPN_DIR)) return [];
        const files = fs.readdirSync(OVPN_DIR).filter(f => f.toLowerCase().endsWith('.ovpn'));
        const preferredPrefix = ['us_east', 'us_new_york', 'us_chicago', 'us_atlanta', 'us_west', 'us_california', 'us_seattle', 'us_texas', 'us_florida', 'ca_toronto', 'uk_london'];
        return files.map(file => {
            const stem = file.replace(/\.ovpn$/i, '').toLowerCase();
            const pIdx = preferredPrefix.findIndex(p => stem.startsWith(p));
            return {
                file,
                label: formatRegionName(file),
                priority: pIdx >= 0 ? pIdx : (stem.startsWith('us_') ? 20 : 50)
            };
        }).sort((a, b) => (a.priority - b.priority) || a.label.localeCompare(b.label));
    } catch (e) {
        return [];
    }
}

async function listNetworkInterfaces() {
    const interfaces = [];
    const nmRes = await execCmd('nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device'], 4000);
    const ipRes = await execCmd('ip', ['-j', '-4', 'addr'], 3000);

    const ipMap = {};
    if (ipRes.ok && ipRes.stdout.trim()) {
        try {
            const parsed = JSON.parse(ipRes.stdout);
            parsed.forEach(iface => {
                const v4 = (iface.addr_info || []).find(a => a.family === 'inet');
                if (v4 && v4.local) ipMap[iface.ifname] = v4.local;
            });
        } catch (e) {}
    }

    if (nmRes.ok && nmRes.stdout.trim()) {
        nmRes.stdout.trim().split('\n').forEach(line => {
            const parts = line.split(':');
            const dev = (parts[0] || '').trim();
            const type = (parts[1] || '').trim().toLowerCase();
            const state = (parts[2] || '').trim();
            const conn = parts.slice(3).join(':').trim();
            if (!dev || dev === 'lo' || dev.startsWith('tun') || dev.startsWith('p2p-dev-')) return;
            if (type !== 'wifi' && type !== 'ethernet') return;
            interfaces.push({
                name: dev,
                type,
                state,
                connection: conn && conn !== '--' ? conn : '',
                ip: ipMap[dev] || ''
            });
        });
    }

    // Fallback to /sys/class/net if nmcli didn't return physical interfaces
    if (interfaces.length === 0) {
        try {
            const netDir = '/sys/class/net';
            if (fs.existsSync(netDir)) {
                fs.readdirSync(netDir).forEach(dev => {
                    if (dev === 'lo' || dev.startsWith('tun') || dev.startsWith('veth') || dev.startsWith('docker') || dev.startsWith('br-')) return;
                    const isWifi = fs.existsSync(path.join(netDir, dev, 'wireless')) || /^wl/i.test(dev);
                    interfaces.push({
                        name: dev,
                        type: isWifi ? 'wifi' : 'ethernet',
                        state: 'available',
                        connection: '',
                        ip: ipMap[dev] || ''
                    });
                });
            }
        } catch (e) {}
    }

    return interfaces;
}

async function getConnectedClients(lanIf) {
    if (!lanIf) return [];
    const clients = [];
    const leaseHostnameMap = {};

    // Read NetworkManager dnsmasq leases if readable
    try {
        const nmDir = '/var/lib/NetworkManager';
        if (fs.existsSync(nmDir)) {
            const leaseFiles = fs.readdirSync(nmDir).filter(f => f.endsWith('.leases'));
            leaseFiles.forEach(f => {
                try {
                    const content = fs.readFileSync(path.join(nmDir, f), 'utf8');
                    content.split('\n').forEach(line => {
                        const p = line.trim().split(/\s+/);
                        // <expiry> <mac> <ip> <hostname> <clientid>
                        if (p.length >= 4 && p[2].startsWith('10.42.0.')) {
                            leaseHostnameMap[p[2]] = {
                                mac: p[1].toUpperCase(),
                                hostname: p[3] !== '*' ? p[3] : ''
                            };
                        }
                    });
                } catch (e) {}
            });
        }
    } catch (e) {}

    const neighRes = await execCmd('ip', ['neigh', 'show', 'dev', lanIf], 3000);
    if (neighRes.ok && neighRes.stdout.trim()) {
        neighRes.stdout.trim().split('\n').forEach(line => {
            const m = line.match(/^([0-9.]+)\s+lladdr\s+([0-9a-f:]+)\s+(\S+)/i);
            if (m && !/FAILED/i.test(m[3])) {
                const ip = m[1];
                const mac = m[2].toUpperCase();
                const lease = leaseHostnameMap[ip] || {};
                clients.push({
                    ip,
                    mac,
                    hostname: lease.hostname || 'Connected Device',
                    state: m[3]
                });
            }
        });
    }

    Object.entries(leaseHostnameMap).forEach(([ip, info]) => {
        if (!clients.some(c => c.ip === ip)) {
            clients.push({
                ip,
                mac: info.mac,
                hostname: info.hostname || 'DHCP Client',
                state: 'LEASED'
            });
        }
    });

    return clients;
}

async function getRouterStatus() {
    const cfg = loadConfig();
    const [tunRes, nmActiveRes] = await Promise.all([
        execCmd('ip', ['-4', 'addr', 'show', 'dev', 'tun_pia0'], 2500),
        execCmd('nmcli', ['-t', '-f', 'NAME,DEVICE', 'connection', 'show', '--active'], 3000)
    ]);

    const tunUp = tunRes.ok && /inet\s+([0-9.]+)/.test(tunRes.stdout);
    const tunIp = tunUp ? (tunRes.stdout.match(/inet\s+([0-9.]+)/)[1] || '') : '';

    let lanUp = false;
    let activeLanDev = cfg.lanInterface || '';
    if (nmActiveRes.ok && nmActiveRes.stdout.trim()) {
        nmActiveRes.stdout.trim().split('\n').forEach(line => {
            const [name, dev] = line.split(':');
            if (name === 'streaming-travel-lan') {
                lanUp = true;
                if (dev) activeLanDev = dev.trim();
            }
        });
    }

    const clients = lanUp ? await getConnectedClients(activeLanDev) : [];

    let recentLogs = [];
    try {
        if (fs.existsSync(OVPN_LOG_FILE)) {
            recentLogs = fs.readFileSync(OVPN_LOG_FILE, 'utf8')
                .split('\n')
                .map(l => l.trim())
                .filter(Boolean)
                .slice(-18);
        }
    } catch (e) {}

    return {
        running: tunUp && lanUp,
        tunUp,
        tunIp,
        lanUp,
        activeLanDev,
        lanGateway: lanUp ? '10.42.0.1' : '',
        clients,
        recentLogs,
        config: cfg
    };
}

async function checkCaptivePortal(wanIf = '') {
    const args = ['-sS', '-o', '/dev/null', '-w', '%{http_code}|%{redirect_url}', '--max-time', '4'];
    if (wanIf) args.push('--interface', wanIf);
    args.push('http://connectivitycheck.gstatic.com/generate_204');

    const res = await execCmd('curl', args, 5000);
    if (!res.ok || !res.stdout) {
        return { status: 'offline', portalDetected: false, portalUrl: '' };
    }
    const [codeStr, redirectUrl] = res.stdout.trim().split('|');
    const code = parseInt(codeStr, 10) || 0;
    if (code === 204) {
        return { status: 'online', portalDetected: false, portalUrl: '' };
    }
    if (code >= 200 && code < 400) {
        const portalUrl = (redirectUrl && /^https?:\/\//i.test(redirectUrl))
            ? redirectUrl.trim()
            : 'http://neverssl.com';
        return { status: 'portal', portalDetected: true, portalUrl };
    }
    return { status: 'offline', portalDetected: false, portalUrl: '' };
}

async function applyWanMac(wanIf, macMode = 'default', customMac = '', onLog = null) {
    if (!wanIf) return { ok: false, message: 'No WAN interface selected.' };
    const mode = ['default', 'random', 'custom'].includes(macMode) ? macMode : 'default';
    if (mode === 'custom' && !isValidMac(customMac)) {
        return { ok: false, message: 'Custom MAC must be formatted as AA:BB:CC:DD:EE:FF.' };
    }
    const res = await runPrivilegedHelper(['apply-wan-mac', wanIf, mode, customMac || ''], onLog);
    if (!res.ok) {
        return { ok: false, message: (res.stderr || res.stdout || 'Failed to apply WAN MAC address.').trim() };
    }
    return { ok: true, message: mode === 'default' ? 'Restored hardware MAC.' : 'Applied WAN MAC address.' };
}

async function fetchPublicVpnInfo() {
    const res = await execCmd('curl', ['--interface', 'tun_pia0', '-fsSL', '--max-time', '5', 'https://ipinfo.io/json'], 6000);
    if (!res.ok || !res.stdout.trim()) return null;
    try {
        const data = JSON.parse(res.stdout);
        return {
            ip: data.ip || '',
            city: data.city || '',
            region: data.region || '',
            country: data.country || '',
            org: data.org || ''
        };
    } catch (e) {
        return null;
    }
}

async function runPrivilegedHelper(args, onLog = null) {
    // Electron renderer processes have PR_SET_NO_NEW_PRIVS set by Chromium's sandbox,
    // which prevents sudo from elevating. Delegate to main.js IPC when in renderer!
    if (typeof process !== 'undefined' && process.type === 'renderer') {
        try {
            const { ipcRenderer } = require('electron');
            const logHandler = (_event, payload) => {
                if (payload && payload.pluginId === 'travel-router' && typeof onLog === 'function') {
                    onLog(payload.line);
                }
            };
            ipcRenderer.on('plugin-helper-log', logHandler);
            try {
                return await ipcRenderer.invoke('run-plugin-helper', {
                    pluginId: 'travel-router',
                    scriptName: 'travel-router-helper.sh',
                    args
                });
            } finally {
                ipcRenderer.removeListener('plugin-helper-log', logHandler);
            }
        } catch (e) {}
    }
    return runStreaming('sudo', ['-n', HELPER_SCRIPT, ...args], onLog, 60000);
}

async function startLanOnly(cfgInput = null, onLog = null) {
    const log = (m) => { if (typeof onLog === 'function') onLog(m); };
    const cfg = cfgInput ? saveConfig(cfgInput) : loadConfig();

    if (!cfg.lanInterface) {
        return { ok: false, message: 'Please select a LAN interface.' };
    }
    if (cfg.wanInterface && cfg.wanInterface === cfg.lanInterface) {
        return { ok: false, message: 'WAN and LAN must use two different network interfaces.' };
    }

    const ifaces = await listNetworkInterfaces();
    const lanObj = ifaces.find(i => i.name === cfg.lanInterface);
    const lanType = lanObj ? lanObj.type : (/^wl/i.test(cfg.lanInterface) ? 'wifi' : 'ethernet');

    if (lanType === 'wifi') {
        if (!cfg.ssid || !cfg.ssid.trim()) {
            return { ok: false, message: 'Please enter a Wi-Fi SSID name.' };
        }
        if (!cfg.wifiPassword || cfg.wifiPassword.length < 8) {
            return { ok: false, message: 'Wi-Fi WPA2 password must be at least 8 characters long.' };
        }
    }

    ensureDirs();
    const runtimePayload = {
        wanInterface: cfg.wanInterface || '',
        lanInterface: cfg.lanInterface,
        lanType,
        ssid: (cfg.ssid || 'Rowe-Travel-VPN').trim(),
        wifiPassword: cfg.wifiPassword || '',
        band: cfg.band === 'a' ? 'a' : 'bg',
        killSwitch: cfg.killSwitch !== false
    };
    fs.writeFileSync(RUNTIME_CFG_FILE, JSON.stringify(runtimePayload, null, 2), { mode: 0o600 });

    const res = await runPrivilegedHelper(['start-lan', RUNTIME_CFG_FILE], log);
    try { fs.unlinkSync(RUNTIME_CFG_FILE); } catch (e) {}

    if (!res.ok) {
        return {
            ok: false,
            message: (res.stderr || res.stdout || 'Failed to start LAN hotspot.').trim()
        };
    }

    writeHostNetworkState(true, {
        wanIface: cfg.wanInterface || '',
        lanIface: cfg.lanInterface,
        lanIp: '10.42.0.1',
        lanSsid: (cfg.ssid || 'Rowe-Travel-VPN').trim(),
        vpnIface: ''
    });
    await notifyHostNetworkChanged();
    return { ok: true, lanUp: true, message: 'LAN hotspot is active.' };
}

async function stopVpnOnly(onLog = null) {
    const log = (m) => { if (typeof onLog === 'function') onLog(m); };
    const cfg = loadConfig();
    const res = await runPrivilegedHelper(['stop-vpn'], log);
    if (!res.ok) {
        return { ok: false, message: (res.stderr || res.stdout || 'Failed to disconnect VPN.').trim() };
    }
    const st = await getRouterStatus();
    if (st && st.lanUp) {
        writeHostNetworkState(true, {
            wanIface: cfg.wanInterface || '',
            lanIface: st.activeLanDev || cfg.lanInterface || '',
            lanIp: st.lanGateway || '10.42.0.1',
            lanSsid: (cfg.ssid || 'Rowe-Travel-VPN').trim(),
            vpnIface: ''
        });
    } else {
        writeHostNetworkState(false);
    }
    await notifyHostNetworkChanged();
    return { ok: true, message: 'VPN disconnected. LAN Wi-Fi remains active.' };
}

async function startRouter(cfgInput = null, onLog = null) {
    const log = (m) => { if (typeof onLog === 'function') onLog(m); };
    const cfg = cfgInput ? saveConfig(cfgInput) : loadConfig();

    if (!cfg.wanInterface || !cfg.lanInterface) {
        return { ok: false, message: 'Please select both a WAN (Internet) interface and a LAN (Private Network) interface.' };
    }
    if (cfg.wanInterface === cfg.lanInterface) {
        return { ok: false, message: 'WAN and LAN must use two different network interfaces (e.g. Ethernet WAN + Wi-Fi LAN, or a second USB Wi-Fi/Ethernet adapter).' };
    }
    if (!cfg.piaUsername || !cfg.piaPassword) {
        return { ok: false, message: 'Please enter your Private Internet Access (PIA) username and password.' };
    }

    const ifaces = await listNetworkInterfaces();
    const lanObj = ifaces.find(i => i.name === cfg.lanInterface);
    const lanType = lanObj ? lanObj.type : (/^wl/i.test(cfg.lanInterface) ? 'wifi' : 'ethernet');

    if (lanType === 'wifi') {
        if (!cfg.ssid || !cfg.ssid.trim()) {
            return { ok: false, message: 'Please enter a Wi-Fi SSID name for your Travel Router.' };
        }
        if (!cfg.wifiPassword || cfg.wifiPassword.length < 8) {
            return { ok: false, message: 'Wi-Fi WPA2 password must be at least 8 characters long.' };
        }
    }

    if (!hasPiaProfilesSync()) {
        const dl = await downloadPiaProfiles(log);
        if (!dl.ok) return dl;
    }

    const regions = listPiaRegions();
    const chosenFile = regions.some(r => r.file === cfg.piaRegion)
        ? cfg.piaRegion
        : (regions[0] && regions[0].file);
    if (!chosenFile) {
        return { ok: false, message: 'No PIA OpenVPN region profiles found.' };
    }
    const ovpnPath = path.join(OVPN_DIR, chosenFile);

    ensureDirs();
    fs.writeFileSync(AUTH_FILE, `${cfg.piaUsername.trim()}\n${cfg.piaPassword}\n`, { mode: 0o600 });
    try { fs.chmodSync(AUTH_FILE, 0o600); } catch (e) {}

    const wanMacMode = ['default', 'random', 'custom'].includes(cfg.wanMacMode) ? cfg.wanMacMode : 'default';
    const wanCustomMac = String(cfg.wanCustomMac || '').trim();
    if (wanMacMode === 'custom' && !isValidMac(wanCustomMac)) {
        return { ok: false, message: 'Custom WAN MAC address must be formatted as AA:BB:CC:DD:EE:FF.' };
    }

    const runtimePayload = {
        wanInterface: cfg.wanInterface,
        lanInterface: cfg.lanInterface,
        lanType,
        ssid: (cfg.ssid || 'Rowe-Travel-VPN').trim(),
        wifiPassword: cfg.wifiPassword,
        band: cfg.band === 'a' ? 'a' : 'bg',
        ovpnPath,
        authPath: AUTH_FILE,
        killSwitch: cfg.killSwitch !== false,
        wanMacMode,
        wanCustomMac
    };
    fs.writeFileSync(RUNTIME_CFG_FILE, JSON.stringify(runtimePayload, null, 2), { mode: 0o600 });

    const res = await runPrivilegedHelper(['start', RUNTIME_CFG_FILE], log);
    try { fs.unlinkSync(RUNTIME_CFG_FILE); } catch (e) {}
    // OpenVPN runs with --auth-nocache and reads credentials only at startup; wipe temp auth file immediately
    try { fs.unlinkSync(AUTH_FILE); } catch (e) {}

    if (!res.ok) {
        const errText = (res.stderr || res.stdout || '').trim();
        const stAfter = await getRouterStatus();
        if (stAfter && stAfter.lanUp) {
            writeHostNetworkState(true, {
                wanIface: cfg.wanInterface,
                lanIface: stAfter.activeLanDev || cfg.lanInterface,
                lanIp: stAfter.lanGateway || '10.42.0.1',
                lanSsid: (cfg.ssid || 'Rowe-Travel-VPN').trim(),
                vpnIface: ''
            });
            await notifyHostNetworkChanged();
        }
        if (/sudo: a password is required/i.test(errText)) {
            return {
                ok: false,
                lanUp: Boolean(stAfter && stAfter.lanUp),
                message: `Sudoers permission needed once: sudo sh -c 'echo "$(whoami) ALL=(root) NOPASSWD: ${HELPER_SCRIPT}" > /etc/sudoers.d/streaming-travel-router'`
            };
        }
        return {
            ok: false,
            lanUp: Boolean(stAfter && stAfter.lanUp),
            message: errText.split('\n').slice(-2).join(' ') || 'Failed to start PIA VPN.'
        };
    }

    writeHostNetworkState(true, {
        wanIface: cfg.wanInterface,
        lanIface: cfg.lanInterface,
        lanIp: '10.42.0.1',
        lanSsid: (cfg.ssid || 'Rowe-Travel-VPN').trim(),
        vpnIface: 'tun_pia0'
    });
    await notifyHostNetworkChanged();

    return { ok: true, lanUp: true, message: 'Travel Router is online, stealth-locked on WAN, and tunneling all LAN traffic through PIA VPN.' };
}

async function restartRouter(cfgInput = null, onLog = null, options = {}) {
    const log = (m) => { if (typeof onLog === 'function') onLog(m); };
    const cfg = cfgInput ? saveConfig(cfgInput) : loadConfig();
    const shouldConnectVpn = options.connectVpn !== false;
    log('Restarting Travel Router with updated interfaces...');
    await runPrivilegedHelper(['stop'], log);
    if (shouldConnectVpn) {
        return await startRouter(cfg, log);
    }
    return await startLanOnly(cfg, log);
}

async function stopRouter(onLog = null) {
    const log = (m) => { if (typeof onLog === 'function') onLog(m); };
    const res = await runPrivilegedHelper(['stop'], log);
    if (!res.ok) {
        return {
            ok: false,
            message: (res.stderr || res.stdout || 'Failed to stop Travel Router.').trim()
        };
    }
    writeHostNetworkState(false);
    await notifyHostNetworkChanged();
    return { ok: true, message: 'Travel Router stopped.' };
}

function removeLocalData() {
    try {
        if (fs.existsSync(TR_DIR)) {
            fs.rmSync(TR_DIR, { recursive: true, force: true });
        }
    } catch (e) {}
    try {
        if (fs.existsSync(HOST_NETWORK_STATE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(HOST_NETWORK_STATE_FILE, 'utf8'));
            if (parsed && parsed.pluginId === 'travel-router') {
                fs.unlinkSync(HOST_NETWORK_STATE_FILE);
            }
        }
    } catch (e) {}
}

module.exports = {
    TR_DIR,
    OVPN_DIR,
    HELPER_SCRIPT,
    HOST_NETWORK_STATE_FILE,
    loadConfig,
    saveConfig,
    writeHostNetworkState,
    getNetworkState,
    hasPiaProfilesSync,
    downloadPiaProfiles,
    listPiaRegions,
    listNetworkInterfaces,
    getRouterStatus,
    fetchPublicVpnInfo,
    checkCaptivePortal,
    applyWanMac,
    buildWifiQrPayload,
    isValidMac,
    generateRandomMac,
    runPrivilegedHelper,
    startLanOnly,
    stopVpnOnly,
    startRouter,
    restartRouter,
    stopRouter,
    removeLocalData
};

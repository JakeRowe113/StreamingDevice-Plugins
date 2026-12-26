/**
 * travel-router/banner.js
 * Home screen hero banner provider for Travel Router (PIA VPN).
 * Displays live VPN / Wi-Fi Hotspot status on the Home banner when active.
 */
const path = require('path');

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function getTravelRouterHref() {
  try {
    const pm = require(path.join(process.cwd(), 'plugins'));
    if (pm && typeof pm.getPluginPageUrl === 'function') {
      const url = pm.getPluginPageUrl('travel-router');
      if (url) return url;
    }
  } catch (e) {}
  try {
    const htmlPath = path.join(__dirname, 'travel-router.html');
    const appDir = encodeURIComponent(process.cwd());
    const home = encodeURIComponent(window.location.href);
    return `file://${encodeURI(htmlPath)}?appDir=${appDir}&home=${home}`;
  } catch (e) {
    return '#';
  }
}

async function fetchBannerSlides() {
  try {
    const travelRouter = require(path.join(__dirname, 'travel-router.js'));
    if (!travelRouter || typeof travelRouter.getRouterStatus !== 'function') return [];

    const [st, cfg] = await Promise.all([
      travelRouter.getRouterStatus().catch(() => null),
      Promise.resolve(typeof travelRouter.loadConfig === 'function' ? travelRouter.loadConfig() : null)
    ]);

    if (!st || (!st.running && !st.lanUp)) return [];

    const href = getTravelRouterHref();
    const ssid = esc((cfg && cfg.ssid) || 'Travel Hotspot');
    const region = esc((cfg && (cfg.regionLabel || cfg.region)) || 'PIA VPN');
    const gateway = esc(st.lanGateway || '10.42.0.1');

    if (st.running) {
      return [`
        <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(46, 213, 115, 0.24) 0%, rgba(56, 189, 248, 0.12) 38%, rgba(7, 7, 11, 0.96) 72%), linear-gradient(125deg, #090e0c 0%, #0d1412 100%);">
          <div class="banner-content">
            <div class="banner-tag-group">
              <span class="espn-live-dot" style="background: #2ed573; box-shadow: 0 0 10px #2ed573;" aria-label="Active" title="VPN Active"></span>
              <span class="banner-tag" style="background-color: #2ed573; color: #09090b;">TRAVEL ROUTER • VPN ACTIVE</span>
              <span class="broadcast-pill">${region}</span>
              <span class="broadcast-pill">Wi-Fi: ${ssid}</span>
            </div>
            <h2 class="banner-title">Protected Travel Hotspot</h2>
            <p class="banner-desc">PIA VPN tunnel active — devices on "${ssid}" (${gateway}) are encrypted.</p>
            <div class="banner-btn-group">
              <a href="${href}" class="banner-btn" style="background: #2ed573; color: #09090b;">
                <svg viewBox="0 0 24 24"><rect x="2" y="14" width="20" height="6" rx="2"></rect><path d="M6 14V6M18 14V6"></path></svg>
                Manage Travel Router
              </a>
            </div>
          </div>
        </div>
      `];
    }

    // Hotspot active without VPN tunnel
    return [`
      <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(251, 191, 36, 0.22) 0%, rgba(7, 7, 11, 0.96) 70%), linear-gradient(125deg, #100e09 0%, #14120c 100%);">
        <div class="banner-content">
          <div class="banner-tag-group">
            <span class="espn-live-dot" style="background: #fbbf24; box-shadow: 0 0 10px #fbbf24;" aria-label="Hotspot" title="Hotspot Active"></span>
            <span class="banner-tag" style="background-color: #fbbf24; color: #09090b;">TRAVEL ROUTER • HOTSPOT ONLY</span>
            <span class="broadcast-pill">Wi-Fi: ${ssid}</span>
          </div>
          <h2 class="banner-title">Local Hotspot Active (VPN Off)</h2>
          <p class="banner-desc">Wi-Fi "${ssid}" (${gateway}) is broadcasting locally. Open Travel Router to connect PIA VPN.</p>
          <div class="banner-btn-group">
            <a href="${href}" class="banner-btn" style="background: #fbbf24; color: #09090b;">
              <svg viewBox="0 0 24 24"><rect x="2" y="14" width="20" height="6" rx="2"></rect><path d="M6 14V6M18 14V6"></path></svg>
              Connect VPN
            </a>
          </div>
        </div>
      </div>
    `];
  } catch (err) {
    console.warn('[travel-router] Banner status fetch failed:', err && err.message ? err.message : err);
    return [];
  }
}

module.exports = {
  id: 'travel-router',
  bucket: 'live',
  fetchBannerSlides
};

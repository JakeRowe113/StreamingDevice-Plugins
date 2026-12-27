/**
 * discord-desktop/banner.js (v1.0.0)
 * Home screen hero banner provider for Discord Desktop (Vesktop).
 * Appears whenever Vesktop is actively running in the background.
 */
const path = require('path');

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function getPageHref() {
  try {
    const pm = require(path.join(process.cwd(), 'plugins'));
    if (pm && typeof pm.getPluginPageUrl === 'function') {
      const url = pm.getPluginPageUrl('discord-desktop');
      if (url) return url;
    }
  } catch (e) {}
  try {
    const htmlPath = path.join(__dirname, 'discord-desktop.html');
    const appDir = encodeURIComponent(process.cwd());
    const home = encodeURIComponent(window.location.href);
    return `file://${encodeURI(htmlPath)}?appDir=${appDir}&home=${home}`;
  } catch (e) {
    return '#';
  }
}

async function fetchBannerSlides() {
  try {
    const { ipcRenderer } = require('electron');
    const st = await ipcRenderer.invoke('discord-desktop-get-state');
    if (!st || !st.running) return [];

    const href = getPageHref();
    const label = esc(st.clientLabel || 'Vesktop');
    const popPill = st.popoutOpen ? '<span class="broadcast-pill">Call Popout Active</span>' : '';

    return [`
      <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(71, 82, 196, 0.36) 0%, rgba(56, 189, 248, 0.14) 38%, rgba(7, 7, 11, 0.96) 72%), linear-gradient(125deg, #0b0c18 0%, #12152a 100%);">
        <div class="banner-content">
          <div class="banner-tag-group">
            <span class="espn-live-dot" style="background: #4ade80; box-shadow: 0 0 10px #4ade80;" aria-label="Running" title="Running"></span>
            <span class="banner-tag" style="background-color: #4752C4; color: #ffffff;">DISCORD DESKTOP • RUNNING</span>
            <span class="broadcast-pill">${label}</span>
            ${popPill}
          </div>
          <h2 class="banner-title">Discord Desktop is Active</h2>
          <p class="banner-desc">Switch straight back to Vesktop anytime, or launch any TV app while your Call Popout stays floating on top.</p>
          <div class="banner-btn-group">
            <button type="button" class="banner-btn" style="background: #5865F2; color: #ffffff;" onclick="require('electron').ipcRenderer.invoke('discord-desktop-focus-discord')">
              ↗ Switch to Discord
            </button>
            <a href="${href}" class="banner-btn" style="background: rgba(255, 255, 255, 0.1); color: #ffffff;">
              Controls
            </a>
            <button type="button" class="banner-btn" style="background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.5);" onclick="require('electron').ipcRenderer.invoke('discord-desktop-quit').then(() => location.reload())">
              ✕ Quit
            </button>
          </div>
        </div>
      </div>
    `];
  } catch (err) {
    console.warn('[discord-desktop] Banner fetch failed:', err && err.message ? err.message : err);
    return [];
  }
}

module.exports = {
  id: 'discord-desktop',
  bucket: 'live',
  fetchBannerSlides
};

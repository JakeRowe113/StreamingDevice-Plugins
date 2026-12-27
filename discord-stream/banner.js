/**
 * discord-stream/banner.js (v3.0.0 — Vesktop Desktop Edition)
 * Home screen hero banner provider showing when Discord (Vesktop) is running
 * in the background, with one-click Bring to Front and Quit buttons.
 */
async function fetchBannerSlides() {
  try {
    const { ipcRenderer } = require('electron');
    const st = await ipcRenderer.invoke('discord-stream-get-state');
    if (!st || !st.running) return [];

    return [`
      <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(88, 101, 242, 0.34) 0%, rgba(74, 222, 128, 0.12) 42%, rgba(7, 7, 11, 0.96) 72%), linear-gradient(125deg, #0b0c18 0%, #121428 100%);">
        <div class="banner-content">
          <div class="banner-tag-group">
            <span class="espn-live-dot" style="background: #4ade80; box-shadow: 0 0 10px #4ade80;" aria-label="Running" title="Running"></span>
            <span class="banner-tag" style="background-color: #5865F2; color: #ffffff;">DISCORD • ACTIVE</span>
            ${st.popoutOpen ? '<span class="broadcast-pill">Cameras Popout Active</span>' : ''}
          </div>
          <h2 class="banner-title">Discord Running in Background</h2>
          <p class="banner-desc">Switch back to Discord anytime to manage your voice call, screen share, or popout cameras.</p>
          <div class="banner-btn-group">
            <button type="button" class="banner-btn" style="background: #5865F2; color: #ffffff;" onclick="require('electron').ipcRenderer.invoke('discord-stream-open')">
              Open Discord
            </button>
            <button type="button" class="banner-btn" style="background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.5);" onclick="require('electron').ipcRenderer.invoke('discord-stream-quit').then(() => location.reload())">
              ✕ Quit Discord
            </button>
          </div>
        </div>
      </div>
    `];
  } catch (err) {
    console.warn('[discord-stream] Banner fetch failed:', err && err.message ? err.message : err);
    return [];
  }
}

module.exports = {
  id: 'discord-stream',
  bucket: 'live',
  fetchBannerSlides
};

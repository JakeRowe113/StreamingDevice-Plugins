/**
 * discord-stream/banner.js
 * Home screen hero banner provider for Discord Stream.
 * Shows a live Blurple banner whenever you are streaming the interface or
 * connected to a Discord Voice Channel in the background.
 */
const path = require('path');

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function getDiscordPageHref() {
  try {
    const pm = require(path.join(process.cwd(), 'plugins'));
    if (pm && typeof pm.getPluginPageUrl === 'function') {
      const url = pm.getPluginPageUrl('discord-stream');
      if (url) return url;
    }
  } catch (e) {}
  try {
    const htmlPath = path.join(__dirname, 'discord-stream.html');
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
    const st = await ipcRenderer.invoke('discord-stream-get-state');
    if (!st || (!st.streaming && !st.inVoice)) return [];

    const href = getDiscordPageHref();
    const cfg = st.config || { resolution: 1080, fps: 30, includeAudio: true };
    const chLabel = st.channelName ? `#${esc(st.channelName)}` : 'Voice Channel';
    const guildPill = st.guildName ? `<span class="broadcast-pill">${esc(st.guildName)}</span>` : '';

    if (st.streaming) {
      return [`
        <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(88, 101, 242, 0.36) 0%, rgba(239, 68, 68, 0.14) 38%, rgba(7, 7, 11, 0.96) 72%), linear-gradient(125deg, #0b0c18 0%, #121428 100%);">
          <div class="banner-content">
            <div class="banner-tag-group">
              <span class="espn-live-dot" style="background: #ef4444; box-shadow: 0 0 10px #ef4444;" aria-label="Live" title="Live"></span>
              <span class="banner-tag" style="background-color: #5865F2; color: #ffffff;">DISCORD • LIVE STREAMING</span>
              <span class="broadcast-pill">${cfg.resolution}p ${cfg.fps}fps</span>
              ${cfg.includeAudio ? '<span class="broadcast-pill">System Audio</span>' : ''}
              ${guildPill}
            </div>
            <h2 class="banner-title">Streaming to ${chLabel}</h2>
            <p class="banner-desc">Your entire StreamingDevice interface is broadcasting live in the background — launch any app to watch together.</p>
            <div class="banner-btn-group">
              <a href="${href}" class="banner-btn" style="background: #5865F2; color: #ffffff;">
                <svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm-1 14.5v-9l7 4.5z" fill="currentColor" stroke="none"/></svg>
                Open Discord Controls
              </a>
              <button type="button" class="banner-btn" style="background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.5);" onclick="require('electron').ipcRenderer.invoke('discord-stream-disconnect').then(() => location.reload())">
                ✕ Leave VC
              </button>
            </div>
          </div>
        </div>
      `];
    }

    return [`
      <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(88, 101, 242, 0.28) 0%, rgba(74, 222, 128, 0.12) 40%, rgba(7, 7, 11, 0.96) 72%), linear-gradient(125deg, #0b0c16 0%, #111324 100%);">
        <div class="banner-content">
          <div class="banner-tag-group">
            <span class="espn-live-dot" style="background: #4ade80; box-shadow: 0 0 10px #4ade80;" aria-label="Connected" title="Connected"></span>
            <span class="banner-tag" style="background-color: #5865F2; color: #ffffff;">DISCORD • IN VOICE</span>
            ${guildPill}
          </div>
          <h2 class="banner-title">Connected to ${chLabel}</h2>
          <p class="banner-desc">Open Discord Stream to broadcast your entire screen into the voice channel.</p>
          <div class="banner-btn-group">
            <a href="${href}" class="banner-btn" style="background: #5865F2; color: #ffffff;">
              Open Discord Stream
            </a>
            <button type="button" class="banner-btn" style="background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.5);" onclick="require('electron').ipcRenderer.invoke('discord-stream-disconnect').then(() => location.reload())">
              ✕ Leave VC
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

/**
 * twitch-live/banner.js
 * Home screen banner provider for the Twitch Live plugin.
 * Loaded dynamically by StreamingDevice-Host when twitch-live is installed.
 */
const path = require('path');

function buildTwitchLiveSlide(stream, helper) {
  const watchUrl = `viewer.html?url=${encodeURIComponent(stream.streamUrl)}`;
  const viewers = helper && typeof helper.formatViewers === 'function' ? helper.formatViewers(stream.viewerCount) : '';
  const safeTitle = String(stream.title || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeName = String(stream.userName || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeGame = String(stream.gameName || 'Live').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `
    <div class="banner-slide" style="background-image: linear-gradient(to right, rgba(8,6,14,0.94) 0%, rgba(18,10,34,0.58) 52%, rgba(0,0,0,0.22) 100%), url('${stream.thumbnailUrl}');">
      <div class="banner-content">
        <div class="banner-tag-group">
          <span class="espn-live-dot" aria-label="Live" title="Live"></span>
          <span class="banner-tag" style="background-color: #9146FF; color: #fff;">TWITCH LIVE</span>
          <span class="broadcast-pill">${safeGame}</span>
          ${viewers ? `<span class="broadcast-pill">${viewers}</span>` : ''}
        </div>
        <h2 class="banner-title">${safeName}</h2>
        <p class="banner-desc">${safeTitle}</p>
        <div class="banner-btn-group">
          <a href="${watchUrl}" class="banner-btn" style="background: #9146FF; color: #ffffff;">
            <svg viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"></polygon></svg>
            Watch Live
          </a>
        </div>
      </div>
    </div>
  `;
}

async function fetchBannerSlides() {
  try {
    if (typeof window !== 'undefined' && !window.TwitchHelper) {
      require(path.join(__dirname, 'twitch.js'));
    }
    const helper = typeof window !== 'undefined' ? window.TwitchHelper : null;
    if (!helper || typeof helper.fetchFollowedLiveStreams !== 'function') return [];
    const streams = await helper.fetchFollowedLiveStreams(4);
    return streams.map(s => buildTwitchLiveSlide(s, helper));
  } catch (err) {
    console.warn('[twitch-live] Banner fetch failed:', err && err.message ? err.message : err);
    return [];
  }
}

module.exports = {
  id: 'twitch-live',
  bucket: 'live',
  fetchBannerSlides
};

/**
 * rip-disc/banner.js
 * Home screen hero banner provider for RipDisc.
 * Shows live rip progress (with progress bar) while a rip is active, or
 * a completion/failure summary slide when a background rip finishes.
 */
const path = require('path');

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function getRipDiscPageHref() {
  try {
    const pm = require(path.join(process.cwd(), 'plugins'));
    if (pm && typeof pm.getPluginPageUrl === 'function') {
      const url = pm.getPluginPageUrl('rip-disc');
      if (url) return url;
    }
  } catch (e) {}
  try {
    const htmlPath = path.join(__dirname, 'rip-disc.html');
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
    const st = await ipcRenderer.invoke('rip-disc-get-state');
    if (!st) return [];

    const href = getRipDiscPageHref();

    if (st.active) {
      const pct = Math.max(0, Math.min(100, Number(st.pct || 0)));
      const pctText = `${pct.toFixed(1)}%`;
      const stepTitle = esc(st.stepTitle || 'Ripping Disc');
      const eyebrow = esc(st.stepEyebrow || 'In Progress');
      const modeLabel = st.mode === 'tv' ? 'TV Show' : 'Movie';

      return [`
        <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, rgba(56, 189, 248, 0.24) 0%, rgba(238, 165, 9, 0.14) 36%, rgba(7, 7, 11, 0.96) 72%), linear-gradient(125deg, #0b0d14 0%, #10131e 100%);">
          <div class="banner-content">
            <div class="banner-tag-group">
              <span class="espn-live-dot" style="background: #eea509; box-shadow: 0 0 10px #eea509;" aria-label="Active" title="Ripping"></span>
              <span class="banner-tag" style="background-color: #eea509; color: #09090b;">RIPDISC • ACTIVE</span>
              <span class="broadcast-pill">${eyebrow}</span>
              <span class="broadcast-pill">${modeLabel}</span>
            </div>
            <h2 class="banner-title">${stepTitle} — ${pctText}</h2>
            <div style="width: 100%; max-width: 440px; height: 8px; border-radius: 999px; background: rgba(255,255,255,0.12); overflow: hidden; margin: 10px 0 12px;">
              <div style="width: ${pct}%; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #38bdf8, #4ade80); transition: width 0.3s ease;"></div>
            </div>
            <p class="banner-desc">Ripping in the background — keep watching and check progress anytime.</p>
            <div class="banner-btn-group">
              <a href="${href}" class="banner-btn" style="background: #eea509; color: #09090b;">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="3"></circle></svg>
                View Rip Progress
              </a>
            </div>
          </div>
        </div>
      `];
    }

    if (st.done) {
      const ok = Boolean(st.success);
      const tagColor = ok ? '#4ade80' : '#f87171';
      const tagText = ok ? 'RIPDISC • COMPLETE' : 'RIPDISC • ATTENTION';
      const title = esc(st.doneTitle || (ok ? 'Disc Rip Complete' : 'Disc Rip Failed'));
      const sub = esc(st.doneSub || (ok ? 'Added to your library.' : 'Open RipDisc for details.'));
      const accentRgba = ok ? 'rgba(74, 222, 128, 0.22)' : 'rgba(248, 113, 113, 0.22)';

      return [`
        <div class="banner-slide" style="background-image: radial-gradient(circle at 82% 50%, ${accentRgba} 0%, rgba(7, 7, 11, 0.96) 68%), linear-gradient(125deg, #0b0d12 0%, #121218 100%);">
          <div class="banner-content">
            <div class="banner-tag-group">
              <span class="banner-tag" style="background-color: ${tagColor}; color: #09090b;">${tagText}</span>
            </div>
            <h2 class="banner-title">${title}</h2>
            <p class="banner-desc">${sub}</p>
            <div class="banner-btn-group">
              <a href="${href}" class="banner-btn" style="background: ${tagColor}; color: #09090b;">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="3"></circle></svg>
                Open RipDisc
              </a>
            </div>
          </div>
        </div>
      `];
    }

    return [];
  } catch (err) {
    console.warn('[rip-disc] Banner status fetch failed:', err && err.message ? err.message : err);
    return [];
  }
}

module.exports = {
  id: 'rip-disc',
  bucket: 'live',
  fetchBannerSlides
};

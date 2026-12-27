/**
 * rip-disc/backend.js
 * Main-process backend module for the RipDisc plugin.
 * Loaded dynamically by StreamingDevice-Host's PluginHost.
 */
const { RipJobRunner } = require('./rip-job-runner');

function init(hostApi) {
  const runner = new RipJobRunner();
  let lastRipActive = false;

  runner.on('state', (st) => {
    hostApi.sendToMain('rip-disc-state', st);
    if (lastRipActive && !st.active && st.done) {
      const wasCancelled = /cancel/i.test(String(st.doneSub || ''));
      if (!wasCancelled) {
        hostApi.showSystemToast({
          eyebrow: 'RipDisc',
          title: st.doneTitle || (st.success ? 'Disc Rip Complete' : 'Disc Rip Failed'),
          body: st.doneSub || (st.success ? 'Added to your library.' : 'Open RipDisc for details.'),
          type: st.success ? 'success' : 'error',
          durationMs: st.success ? 8000 : 9500
        });
      }
    }
    lastRipActive = Boolean(st.active);
  });

  hostApi.handle('rip-disc-get-state', () => runner.getState());
  hostApi.handle('rip-disc-hw-info', async () => await runner.detectHardwareProfile());
  hostApi.handle('rip-disc-scan-titles', async (_e, payload = {}) => await runner.scanDiscTitles(payload));
  hostApi.handle('rip-disc-start', async (_e, payload = {}) => await runner.start(payload));
  hostApi.handle('rip-disc-queue-next', (_e, payload = {}) => runner.queueNext(payload));
  hostApi.handle('rip-disc-clear-queue', (_e, id = null) => runner.clearQueue(id));
  hostApi.handle('rip-disc-cancel', () => runner.cancel());
  hostApi.handle('rip-disc-clear-done', () => runner.clearDone());
  hostApi.handle('rip-disc-retry-transfer', async (_e, payload = {}) => await runner.retryPendingTransfer(payload));
  hostApi.handle('rip-disc-discard-pending', (_e, payload = {}) => runner.discardPendingTransfer(Boolean(payload && payload.cleanTemp)));
  hostApi.handle('rip-disc-scan-recoverable', (_e, baseTempDirs = []) => runner.scanRecoverableJobs(baseTempDirs));
  hostApi.handle('rip-disc-recover-job', async (_e, payload = {}) => await runner.recoverFailedJob(payload));
  hostApi.handle('rip-disc-discard-failed', (_e, payload = {}) => runner.discardFailedJob(payload));
  hostApi.handle('rip-disc-clean-temp', () => runner.cleanLastTempDir());
  hostApi.handle('rip-disc-list-logs', () => runner.listLogs());
  hostApi.handle('rip-disc-read-log', (_e, filename) => runner.readLog(filename));

  return () => {
    try { runner.cancel(); } catch (e) {}
  };
}

module.exports = { init };

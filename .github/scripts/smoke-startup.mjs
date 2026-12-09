// Startup probe for the packaged smoke. On slow CI runners (Windows
// Defender first-run scans) the very first Runtime.evaluate can legitimately
// outlive the per-call CDP reply timeout while the page is still coming up.
// The probe is idempotent DOM inspection only — a reply timeout is retried
// inside the caller's existing wait budget; every other error propagates.

export const CDP_REPLY_TIMEOUT = 'HARBOR_CDP_REPLY_TIMEOUT';

// Same predicate the packaged smoke always used: menu chrome present and
// the bottom Shell pane showing real PTY output.
const WORKBENCH_PROBE = `Boolean(document.querySelector('.menu-label') &&
  document.querySelector('#bottom-area .pane.active .xterm-rows')?.textContent.trim())`;

export async function waitForPackagedWorkbench({
  evaluate,
  waitFor,
  platform = process.platform,
  onProbeTimeout = () => {},
}) {
  const budget = platform === 'win32' ? 60000 : 20000;
  let reported = false;
  return waitFor('interactive packaged workbench', async () => {
    try {
      return await evaluate(WORKBENCH_PROBE, { awaitPromise: false });
    } catch (err) {
      if (err && err.code === CDP_REPLY_TIMEOUT) {
        if (!reported) {
          reported = true;
          onProbeTimeout(err);
        }
        return false;
      }
      throw err;
    }
  }, budget);
}

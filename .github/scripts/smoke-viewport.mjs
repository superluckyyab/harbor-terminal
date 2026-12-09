// Bounded CDP viewport override for packaged smoke: emulates one exact
// size, runs the check, always clears, then waits until the renderer
// reports the ORIGINAL size again before returning — callers may click
// immediately afterward without a hidden viewport/hit-test race.
export async function withSmokeViewport({ cdp, evaluate, waitFor }, { width, height }, check) {
  const [origW, origH] = await evaluate('[innerWidth, innerHeight]');
  const isSize = (w, h) => `innerWidth === ${w} && innerHeight === ${h}`;
  try {
    await cdp('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false });
    await waitFor(`emulated ${width}x${height} viewport`,
      () => evaluate(isSize(width, height)), 5000);
    return await check();
  } finally {
    await cdp('Emulation.clearDeviceMetricsOverride');
    await waitFor(`restored ${origW}x${origH} viewport`,
      () => evaluate(isSize(origW, origH)), 5000);
  }
}

/** Presentation deadlines are wall-clock time, not simulated game ticks.
 * Slow or suspended renderers may miss animation frames, but must not block
 * the menu after the initial asset loading has completed.
 */
export function fadeSplashAlpha(from, to, durationMs, apply, clock = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => cancelAnimationFrame(id),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (id) => clearTimeout(id)
}) {
  return new Promise((resolve) => {
    const startedAt = clock.now();
    let finished = false;
    let frameId = null;
    let timerId = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (frameId !== null) clock.cancelFrame(frameId);
      if (timerId !== null) clock.clearTimer(timerId);
      apply(to);
      resolve();
    };
    const tick = () => {
      if (finished) return;
      const fraction = Math.min(1, (clock.now() - startedAt) / durationMs);
      if (fraction >= 1) {
        finish();
        return;
      }
      const eased = (1 - Math.cos(Math.PI * fraction)) / 2;
      apply(from + (to - from) * eased);
      frameId = clock.requestFrame(tick);
    };
    if (durationMs <= 0) {
      finish();
      return;
    }
    timerId = clock.setTimer(finish, durationMs);
    frameId = clock.requestFrame(tick);
  });
}

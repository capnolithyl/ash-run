import { test } from "node:test";
import assert from "node:assert/strict";
import { fadeSplashAlpha } from "../src/game/boot/wallClockSplash.js";

test("splash fade completes at the deadline even if the renderer delivers no frames", async () => {
  let timer;
  let cancelled = false;
  const values = [];
  const clock = {
    now: () => 0,
    requestFrame: () => 1,
    cancelFrame: (id) => { assert.equal(id, 1); cancelled = true; },
    setTimer: (callback, ms) => { assert.equal(ms, 260); timer = callback; return 2; },
    clearTimer: () => {}
  };
  const completion = fadeSplashAlpha(0, 1, 260, (value) => values.push(value), clock);
  timer();
  await completion;
  assert.deepEqual(values, [1]);
  assert.equal(cancelled, true);
});

test("splash fade samples actual elapsed time and preserves smooth easing", async () => {
  let now = 0;
  let frame;
  let timer;
  const values = [];
  const clock = {
    now: () => now,
    requestFrame: (callback) => { frame = callback; return 1; },
    cancelFrame: () => {},
    setTimer: (callback) => { timer = callback; return 2; },
    clearTimer: () => {}
  };
  const completion = fadeSplashAlpha(1, 0, 260, (value) => values.push(value), clock);
  now = 130;
  frame();
  assert.ok(Math.abs(values[0] - 0.5) < 1e-10);
  timer();
  await completion;
  assert.equal(values.at(-1), 0);
});

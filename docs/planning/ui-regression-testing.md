# UI Regression Testing

Ash Run now has Playwright coverage for both live flows and deterministic screenshot scenes.

## What exists now

- `tests/ui/visual-regression.spec.js`
  - screenshot baselines for high-value menu, setup, and battle overlay states
- `tests/ui/live-flow.spec.js`
  - live click-through smoke tests for run flow, skirmish flow, and title utility screens
- `ui-harness.html`
  - a deterministic scene host for visual snapshots
- `src/dev/uiHarnessFixtures.js`
  - the single source of truth for harness scenes and their fixture states

## Main commands

- `npm run test:ui`
  - compare screenshots against committed baselines
- `npm run test:ui:update`
  - refresh baselines after an intentional visual change

## Adding a new screenshot scene

1. Add a new fixture builder in `src/dev/uiHarnessFixtures.js`.
2. Register the scene in `UI_HARNESS_SCENES` with:
   - a stable `id`
   - a readable `label`
   - the correct `locator` for the screenshot root
3. Wire the scene into `renderSceneMarkup()` in `src/dev/uiHarnessMain.js`.
4. Run `npm run test:ui:update`.
5. Review the new baseline images under `tests/ui/visual-regression.spec.js-snapshots/`.

## Good scene targets

- title and top-level menus
- commander select and loadout
- skirmish setup
- battle targeting and pause
- reward, level-up, victory, defeat, and progression overlays

## Snapshot rules

- Keep fixture data deterministic. Avoid `Date.now()` and random seeds unless they are fixed.
- Prefer states that highlight layout, readability, and missing-art regressions.
- If a scene includes animation, the snapshot should still be meaningful when Playwright disables motion.

## CI expectation

The GitHub Actions workflow runs the Playwright suite on Windows so the committed `win32` baselines stay authoritative.

CI discovers the named projects from `playwright.config.js` once after dependency
installation. Core validation (unit tests, full-playthrough smoke, build and
unused-code sweep) runs once on Windows. After it succeeds, up to six independent
Windows runners execute one Playwright viewport project each; individual
projects retain a single worker and their original test coverage and baselines.
Each project uploads its own uniquely named Playwright artifact even on failure.
The final `validate` check remains successful only when both core and every
browser matrix member succeed; skipped or cancelled checks are not treated as
passes. Local `npm run test:ui` still runs all projects. For an individual
viewport locally, use `npm run test:ui -- --project=preset-1280x720-chromium`.

This reduces elapsed wait rather than total browser work: extra independent
runner setup may increase total Actions minutes. New viewport projects are
automatically included without editing the workflow.

### Boot and screenshot stability

Phaser's registered audio/sprite assets are loaded once by Phaser; the DOM
cache does not duplicate them or re-preload the browser's JS/CSS graph.
The title and commander-selection UI art, cursor and font cache is still
awaited before the interactive title; unrelated optional art/media warms with
bounded concurrency afterward. A stalled optional browser cache entry has
a timeout and warning instead of blocking the remaining queue indefinitely.
Live startup checks use the same 45-second title readiness assertion, including
combat fixtures, rather than a shorter conflicting cold-boot allowance.

Visual scenes run independently so one stale screenshot cannot suppress every
following scene. The title backdrop is loaded/decoded before screenshot
comparison. The six Windows title baselines were refreshed from the actual
CI artifacts for run 53158834492 after reviewing the intended CSS splash
backdrop versus the obsolete black background; no screenshot tolerance changed.

Follow-up from Windows CI run 53161771808: the title baselines now pass.
Reviewed the newly visible screenshot differences rather than accepting all
failures. The new run maps, ten-stage editor selectors and expanded upgrade
catalog explain the 12 refreshed skirmish-map/map-editor/progression snapshots.
The commander artwork overlapping its subtitle was a real layout regression;
the art now stays in its allocated grid row and the original commander baselines
remain authoritative. Playwright uses the same Detroit timezone as those
baselines for fixture save timestamps. An added geometry check rejects artwork
overlapping subtitles. Cold boot readiness is bounded at 60 seconds per load
with 90-second test budgets for workflows that reload on software-rendered CI.

The combat focus timeout was also reproduced locally: the UI timeline advanced
while the Phaser scene timer never began its zoom. Combat focus/restore now
use browser wall-clock timing and frame interpolation, with cleanup on scene
shutdown. The original move-then-fire timing, focus-zoom and camera-restoration
assertions pass unchanged, with an extra stalled-clock regression unit test.

### Follow-up: Windows runner stability

The subsequent matrix (53165209213 and 53165210634) passed core, 1366×768 and 1440×900. The remaining failures were heterogeneous; Chromium explicitly reported `ERR_NO_BUFFER_SPACE` in a navigation. Split each viewport into two individually reported shards, using one worker per runner, to reduce accumulated browser/network resource pressure. Each viewport still runs all 55 cases (28 + 27), with the original scoped skips and no new retry or tolerance policy. Retain traces for failures.

Both wide skirmish commander baselines differed identically (16,104 pixels) after the frame-layout fix. Inspected each Windows expected/actual/diff: the art fills the bounded portrait without overlapping the subtitle, with no other layout regression. Update only the two mismatching baselines. The geometry assertions remain active.

Preserve mission drawer keyboard focus when battle HUD is replaced within the same session. Synchronize the gamepad test's press and release with rendered frames, wait for the real commander hover transition to settle, and measure tutorial camera stability from the actual Redo click.

### Follow-up: reinforcement palette and headless WebGL

Runs 53168021512 and 53168029354 passed every visual shard and core. A repeated reinforcement-editor assertion (one unit, zero trigger tiles) was traced to the forced click failing to select Trigger Tile after the scrollable palette rebuilt. The Windows trace shows the active tool still reading Grunt Reinforcement. Use ordinary Playwright actionability, verify that the palette is open and Trigger Tile becomes active, then still paint the canvas and assert both counts and overflow bounds. No gameplay assertion was removed.

One commander-hover failure showed a newly slid portrait remaining under the stationary pointer. Suppress mouse-only portrait hover until the next deliberate pointer movement following slider movement; keyboard focus remains available. Assert suppression after the transition and release on pointer movement.

One 2560px cold-boot timeout was independently traced to a Phaser WebGL framebuffer creation exception and context loss; all 162 recorded HTTP responses were 200. In the combat setup alone, recover once from that exact pre-game exception with an annotated reload. Other errors, a second exception, and every subsequent battle assertion still fail normally. No blanket Playwright retries.

A separate actual local 2560×1440 software-WebGL run then reproduced a startup stall even without a page error: all 680 recorded responses were HTTP 200/304, the progress bar was full, yet the first studio logo remained stuck mid-fade after 60 seconds. The splash previously awaited Phaser simulation-clock tween and delay callbacks, which can stall under software rendering. Make the minimum splash display period use wall-clock timers and the fade sample actual elapsed time, with a deadline independent of animation frames; still await required asset loading. Both clock regression tests pass. The same real WebGL left-edge zoom test then passed in 36.4 seconds, without weakening any assertion.

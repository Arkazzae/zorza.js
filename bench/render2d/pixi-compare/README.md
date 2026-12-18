# Zorza and PixiJS comparison

Run `sh bench/fetch-vendors.sh` if the pinned PixiJS build is missing. Then run `node bench/render2d/pixi-compare/run.ts --out <directory>`. The runner launches a local Chrome page for each backend. `--backend webgpu` or `--backend webgl2` selects one. The output has the browser receipts, a side-by-side image for each backend, and the machine and load data.

Both engines render 270 moving, partially overlapping sprites in painter order. One case repeats 16 distinct textures and the next repeats 17. A third case draws 100 eight-digit labels from one prebuilt bitmap atlas and changes one digit. The texture colors, glyph bitmaps, positions, painter order, camera, canvas size and phase changes come from the same fixture. Zorza uses its public 2D engine and bitmap text API. PixiJS uses its public sprite, bitmap font and bitmap text APIs. [PixiJS renderer API](https://pixijs.download/v8.22.0/docs/rendering.html), [PixiJS BitmapFont API](https://pixijs.download/v8.22.0/docs/text.BitmapFont.html).

Before timing a case, the page checks the canvas dimensions, compares every RGB pixel in both phases with zero tolerance, checks that every pixel is opaque and requires the phase change to alter visible pixels. The sprite cases also verify 1,024 seeded world-space point queries against an independent topmost-rectangle reference. The query timings cover the public hit-test functions without browser event dispatch. [PixiJS EventBoundary API](https://pixijs.download/v8.22.0/docs/events.EventBoundary.html).

CPU timings cover each update plus draw submission. Each sample averages eight alternating updates. The page alternates which renderer runs first, discards 12 warm-up pairs and reports 24 measured pairs. The counts come from separate warmed frames instrumented after timing. They report native draw calls and logical buffer and texture transfers at the browser graphics API boundary. Calls that allocate storage without transferring source data are excluded. Presentation draws are included. Initial texture and font creation are outside the warmed measurements.

The local run is a short diagnostic on the tested browser and adapter. The browser receipt records the paired measurements and validates the rendered output before any timings are reported.

## Production comparison

The [paired runner](../../../tools/bench/pixi-pairs.ts) uses 8.22.0 by default. Keep the 8.23.0 install separate so the other benchmarks retain their pinned builds. Run from the repository root after installing the benchmark dependencies.

```sh
npm install --prefix .shots/pixi823 --ignore-scripts --no-audit --no-fund --save-exact pixi.js@8.23.0
node tools/bench/pixi-pairs.ts run --root . --pixi bench/.vendor --production --paints 32 --out .shots/pairs822
node tools/bench/pixi-pairs.ts run --root . --pixi .shots/pixi823 --pixi-version 8.23.0 --production --paints 32 --out .shots/pairs823
```

For the shorter sensitivity check, pass `--paints 8` with a fresh output directory. Each directory records the revision, build hashes, PixiJS version, build mode and sample length in `machine.json`. Changes to these inputs prevent resuming a partial run. The spread estimate in `verdicts.json` is diagnostic. The [release comparison](../../../docs/development/plan-0.8.0.md#20-2d-rendering-against-pixijs) also requires independent control runs and GPU measurements.

## CPU controls

Use the isolated PixiJS 8.23.0 install above and an empty output directory.

```sh
node tools/bench/pixi-pairs.ts run --root . --pixi .shots/pixi823 --pixi-version 8.23.0 --production --paints 32 --controls --out .shots/pairs823-controls
```

Keep the defaults of nine groups and both backends. Controls require 32 updates per sample and a production build. Omit `--deadline`. Each group opens four fresh browsers per backend. All 72 reports must be distinct and complete. Keep the Chrome version and flags fixed, with a stable hardware renderer, image checks and work counters on each backend. An interrupted run requires a fresh directory.

Read `controls.json` directly. It contains the launch rows and six `controls` entries, one per scene and backend. Each entry reports the ratios, validated margin and `verdict.decision` for CPU update and draw submission. The `judge` command only handles diagnostic runs. A CPU win still requires a separate GPU regression check. Measure frame rate separately.

### Isolated clock diagnostic

With a 100 µs clock step, a sample of 32 updates changes in increments of 3.125 µs per update. Repeat the CPU comparison in a separate directory to check sensitivity to clock resolution.

```sh
node tools/bench/pixi-pairs.ts run --root . --pixi .shots/pixi823 --pixi-version 8.23.0 --production --paints 32 --controls --isolated-clock --out .shots/pairs823-controls-isolated
```

`--isolated-clock` asks `tools/shot.ts` to enable cross-origin isolation and measure the smallest positive increment of `performance.now()` in 10,000 reads. Each launch must confirm `crossOriginIsolated`, observe a positive increment below 100 µs and cover at least ten such steps in each renderer's median sample for all three scenes. The launch records `clock` and each case records `medianWindowSteps`, calculated as the per-update median in milliseconds times the number of updates divided by `clock.minimumStepMs`. The A/A controls and decision thresholds stay the same.

The flag also works without `--controls` for diagnostic runs with 8 or 32 updates. Resume those runs with the same flag. The `judge` command reads the mode from `machine.json`. Keep the two modes separate when reporting results.

### How the controls decide

The [shared procedure](../../../tools/bench/pixi-controls.ts) rotates the launch order of A, B, C and D. Each launch times both libraries in the same order within a group. The roles are fixed before timing.

1. **Calibrate with A and B.** Use Zorza's B/A time ratios in the first five groups. The margin is the larger of 5% and the 90th percentile of `abs(ratio - 1)`.
2. **Validate with C and D.** Zorza's D/C ratios must yield a tie over the first five groups and again over all nine. Both medians must lie between `1 / (1 + margin)` and `1 + margin`, inclusive. Failed validation leaves the decision `incomplete`.
3. **Compare in A.** Use the nine PixiJS/Zorza time ratios from A alone. A win requires at least eight ratios above 1 and a median at or above the upper bound. A loss requires at least eight below 1 and a median at or below the lower bound. Other complete results tie.

## Separate GPU timings

Run the [GPU driver](../../../tools/bench/pixi-gpu.ts) from the repository root with the separate 8.23.0 install.

```sh
node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --out .shots/gpu-pairs823 --launches 1
```

Each launch uses twelve fresh browsers. Each measures one engine, scene and backend. The two renderers must agree in both phases and reproduce the starting image after timing. The page measures 48 moving frames after 16 warm-up frames. Subsequent launches reverse the order.

The raw reports retain every sample. `summary.json` lists the median in milliseconds per browser and the transfer and draw counts. The [GPU clocks](../pixi-blocks/README.md#separate-gpu-run) cover different work on WebGPU and WebGL 2. Compare engines within a backend. These runs give diagnostic timings without a control margin.

### GPU controls for small scenes

```sh
node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --controls --case sprites16 --out .shots/gpu16-controls
```

Choose one of `sprites16`, `sprites17` or `labels` per directory. The nine groups on each backend require 90 fresh browsers in total. Each group places a PixiJS launch next to A and reverses the order on alternate groups. B/A calibrates the margin and D/C validates it, as in the [CPU controls](#how-the-controls-decide). Read `summary[].verdict.decision` in `summary.json` for the two GPU results. A failed control leaves that result open.

## First use and frame intervals

Run each scene separately with PixiJS 8.23.0. Use a fresh output directory for each command.

```sh
node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --frames --case sprites16 --out .shots/frames16
node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --frames --case sprites17 --out .shots/frames17
node tools/bench/pixi-gpu.ts --pixi .shots/pixi823 --frames --case labels --out .shots/frames-labels
```

Each command runs nine groups by default. Use `--launches 1` for a quick check. Each group opens four browsers, one per engine and backend. Alternate groups reverse the order. The page measures one engine before opening the other to check both images and replay the starting pose. Run `--controls` separately.

In `summary.json`, `firstUseMs` covers setup through the first draw submission and `firstDrawMs` covers the first draw call to the adapter, including its update. Both exclude image readback. The page counts draw commands in the first frame, 16 warm-up frames and 120 measured frames. Each count must match a separate instrumented draw. The raw reports retain all counts and animation callback intervals in `stats.frames`. The summary gives the median of each timing across launches, including the per-launch 99th percentile of intervals (`frameP99Ms`). Browser scheduling and display refresh affect these intervals.

`peakTargetBytes` reports the maximum logical offscreen storage. Direct WebGL 2 requires an `SRGB8_ALPHA8` drawing buffer, a single pass in each of 137 frames and zero offscreen attachments. The fallback uses one 512 × 288 presentation target (589,824 bytes). WebGPU uses a four-byte startup probe. PixiJS draws directly to the canvas in these scenes. The counts exclude sampled textures, browser swap chains and driver overhead.

The [shared WebGL monitor](../pixi-blocks/README.md#first-use-and-frame-intervals) verifies the fallback texture's dimensions, format and mip level through the first draw. Small scenes set the canvas size before engine creation.

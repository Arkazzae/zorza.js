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

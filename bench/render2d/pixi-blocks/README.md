# Moving 10,000 sprites

The [runner](../../../tools/bench/pixi-blocks.ts) compares `addSprite` with `Sprite` and `addMany2D` with `ParticleContainer` on WebGL 2 and WebGPU. The page uses minified builds for both libraries. Each launch creates new contexts and verifies the adapter. Both libraries receive positions and rotations from the same precomputed array.

## Run

From the repository root, install the [benchmark dependencies](../../fetch-vendors.sh). The default vendor directory contains PixiJS 8.22.0. Follow the [separate install instructions](../pixi-compare/README.md#production-comparison) to test 8.23.0. Give each run an empty output directory.

```sh
node tools/bench/pixi-blocks.ts --pixi bench/.vendor --out .shots/blocks822
node tools/bench/pixi-blocks.ts --pixi .shots/pixi823 --out .shots/blocks823
node tools/bench/pixi-blocks.ts --pixi .shots/pixi823 --angles mixed --out .shots/mixed823
```

By default the runner measures both `repeat` and `unique` with nine launches per backend and pattern. Use `--launches 1` for a quick check. To isolate one pattern, use `--angles` with a value from the table.

| Pattern | Directions in one frame | Rotations changing per frame |
| --- | ---: | ---: |
| `repeat` | 32 | 10,000 |
| `unique` | 10,000 | 10,000 |
| `mixed` | 10,000 | The first 256 in each block, 512 in total |

Two blocks of 5,000 sprites use one texture each. Every position changes every frame. The [fixture](fixture.ts) keeps each 6 × 4 sprite inside a 10 × 10 cell. It avoids nearest-texel ties. The distinct angles add small offsets to the 32 base directions to exercise rotation updates while keeping the pixel samples stable. The mixed case catches an optimisation that assumes every angle changed after looking only at the beginning of a block.

## Read the results

The runner records the build hashes in `machine.json`, individual browser reports in `launch-*.json` and medians across launches in `summary.json`. It checks three poses against an independent CPU calculation in RGBA, validates the requested poses and counts draw calls outside the timed frames.

Each launch uses 16 warm-up samples and 48 measured samples. Each sample times four updates and draw submissions per implementation, rotating and reversing the execution order. The unit is milliseconds of CPU time per update. GPU completion, display latency, generating the input poses and readbacks are outside the timer.

These are diagnostic timings. The [0.8.0 plan](../../../docs/development/plan-0.8.0.md#20-2d-rendering-against-pixijs) defines the independent controls, GPU measurements and additional checks needed before making a release claim.

## CPU controls

Run each pattern in its own empty directory with PixiJS 8.23.0. Keep the default nine groups. The runner requires an explicit `repeat` or `unique` selection for controls. Run `mixed` and `--gpu` separately.

```sh
node tools/bench/pixi-blocks.ts --pixi .shots/pixi823 --controls --angles unique --out .shots/unique823-controls
node tools/bench/pixi-blocks.ts --pixi .shots/pixi823 --controls --angles repeat --out .shots/repeat823-controls
```

Each command needs 72 distinct browser reports, four per group on each backend. Keep Chrome fixed and the renderer, adapter and work counters stable per backend. Each report must include valid timings for all four implementations.

In `summary.json`, `rows` contains every launch and `summary` uses only role A. Read `controls[].verdict.decision` for each API pair on each backend. The [shared CPU controls](../pixi-compare/README.md#how-the-controls-decide) calibrate noise with A and B and validate it with C and D. Zorza must beat PixiJS in at least eight of nine A launches and the median PixiJS/Zorza ratio must reach `1 + margin` (at least 1.05). A tie or an incomplete decision leaves the case open. A CPU win establishes neither GPU performance nor frame rate.

## Separate GPU run

```sh
node tools/bench/pixi-blocks.ts --gpu --angles unique --launches 1 --pixi .shots/pixi823 --out .shots/gpu823
```

One launch per backend and pattern opens four browsers in GPU mode. Each browser checks the four images and then times one implementation, with 16 warm-up frames and 48 measured frames. The measured implementation opens its device first. Each subsequent group reverses the order. The raw samples are in `stats.gpu` in the per-launch files.

On WebGPU, `passBusyMs` merges timestamp intervals from the application's render and compute passes. Uploads and copies outside those passes are excluded. The runner checks pass counts and rejects skipped timestamps. On WebGL 2, `elapsedMs` uses an elapsed-time query around the draw submission, including the presentation draw when needed. A disjoint clock invalidates the run. Both measurements exclude the system compositor. Compare the two libraries within the same backend.

## GPU controls for moving blocks

Use the command below for `addMany2D` and `ParticleContainer`. Add `--sprites` with a separate output directory to compare `addSprite` with `Sprite`.

```sh
node tools/bench/pixi-blocks-gpu.ts --pixi .shots/pixi823 --angles unique --out .shots/gpu-unique823-controls
```

Run `repeat` separately. For each pattern the [GPU driver](../../../tools/bench/pixi-blocks-gpu.ts) opens 90 fresh browsers. Each of the nine groups per backend measures the selected Zorza method four times (A, B, C and D) and its PixiJS counterpart once (P). P runs immediately before or after A, alternating across groups. The first backend alternates too.

Read `summary[].verdict.decision` in `summary.json`. B/A calibrates timing noise, D/C validates the margin and P/A decides the comparison. The medians use only A and P. The GPU measurements have their own margins, independent of CPU timing.

## First use and frame intervals

On a machine expected to support direct sRGB, run `examples/2d-check/?backend=webgl2&requireDirect=1` without timing options. The candidate must use direct sRGB and match the forced fallback byte for byte. Omit `requireDirect` to allow older contexts to use the fallback on both canvases.

The WebGL monitor checks each attached texture against its `texStorage2D` allocation and the expected dimensions before and after resize. It requires a single `SRGB8_ALPHA8` level attached at level zero. Allocation and binding checks contribute to startup and first draw timings and stop before warm-up. Later attachments fail the run.

```sh
node tools/bench/pixi-blocks.ts --pixi .shots/pixi823 --frames --angles unique --out .shots/frames-unique823
```

Each launch opens one renderer, creates the scene, submits a frame and checks it against the CPU image. `firstUseMs` runs from the start of renderer setup through that submission, including scene readiness. `firstDrawMs` covers the update and submission alone. Both exclude loading the libraries, generating poses, GPU completion and readback.

The page then draws once per animation callback. After 16 warm-up frames it records 120 callback intervals before opening any other renderers. This run checks draw counts on every frame. Pixel checks bracket the sample window. `frameP99Ms` is the median of the per-launch 99th percentiles. Browser scheduling and the display refresh rate affect these intervals. Use the separate controls above for performance decisions.

`peakTargetBytes` counts logical offscreen target storage from startup through the last measured frame. Direct WebGL 2 requires an `SRGB8_ALPHA8` drawing buffer, zero offscreen attachments, one pass and two block draws in each of 137 frames. The fallback releases the initial 300 × 150 presentation target before attaching the 1000 × 1000 target (4,000,000 bytes) and uses a third draw for presentation. Zorza's WebGPU device probe uses a 1 × 1 RGBA8 target (4 bytes) and releases it before the first scene draw. The page checks the probe, the live storage after each draw and the attachments on both backends. It rejects unexpected targets. This excludes browser swap chains, sampled sprite textures and driver overhead.

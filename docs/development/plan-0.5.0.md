# Plan for 0.5.0: performance

The owner's goal for 0.5.0: a release about performance, in which Zorza.js beats three.js (WebGPU), Babylon.js and PlayCanvas in every benchmark and every scene, with each scene looking the same in every engine. This page makes that goal measurable, lists where the engine stands, what is missing from the benchmark, why it loses where it loses (as hypotheses with the measurement that confirms each), and cuts the work into pieces that one agent each can take, so that 0.5.0 can start the day 0.4.0 lands. For whoever runs, extends or optimises against `bench/`.

How to read it:

- Every figure names its run (`bench/results/<run>.md`, git-ignored, so cited by name), its Chrome version and whether the cell was DIRTY. Figures from different runs are never compared without saying so.
- "Read, not run" marks a statement taken from source code or arithmetic, not from a measurement. Every hypothesis in section 4 is read, not run, until its confirming measurement has been made.
- "Not measured" means no result exists. Nothing in this plan is inferred for a cell that was never measured, the Apple M5 included.
- Written on 2026-12-01 against dev at 95ff436 (4a96d11 by the end of the day: additive alpha, per-instance UV, orbit; particles, `setMaterial`, primitives, texture inputs, glass G1/G3, ambient and IBL, physics P3 still in flight for 0.4.0).

## 0. Where things stand, in short

1. **No render figure on Linux is clean.** Every cell of `release-0.2.0-render`, `release-0.2.0b-render` and `release-0.3.0-render` is DIRTY, mostly because the GPU reference workload is flagged "N % slow" on almost every launch (28 of 32 dirty launches in `release-0.3.0-render`), which looks like a calibration fault on this GPU, not real contention (3.3). All three runs are quick mode, one repetition.
2. **On the GPU, Zorza loses more cells than the reports show.** The GPU column is the span from the first pass's beginning to the last pass's end. three.js leaves gaps between its passes (`static10k`: span 0.298 ms, sum of its passes 0.173). Judged by the time the GPU is busy, Zorza (0.217 ms) loses `static10k` to all three engines, `static10k:merge=0` to three.js and PlayCanvas, `skinned200` to all three and `lights500` to PlayCanvas, while drawing as many triangles or more (2–6 % more; 18 % more in `merge=0`). It wins `instances100k` everywhere. Engine CPU is won in every scene by 1.5× to 90×.
3. **The pictures agree with three.js and Babylon.js, not with PlayCanvas.** Measured for this plan on the `release-0.3.0-render` screenshots with the quality suite's measures and tolerance: Zorza is within mean 6.17 / local 18.46 of both references in all five scenes; PlayCanvas is outside it in four (local up to 77 of 255). The bench's own check (thumbnail correlation 0.993) did not see it. A PlayCanvas GPU "win" over Zorza is therefore not yet a win on the same picture.
4. **Never measured on Linux:** load time, JS heap, allocation per frame, garbage collections, GPU memory of the competitors. Zorza's bundle size was missing from every report; measured for this plan: 102 KiB gzip against 320 (three.js), 734 (PlayCanvas) and 1 941 KiB (Babylon.js). This machine's `bench/results` holds no M5 figure for 0.2.0 or later.
5. **Two bench scenes do not test what a game runs.** `skinned200` drives Zorza's joints with forward kinematics written in the adapter, not through `src/anim`; Babylon's documented fast path (`babylon-webgpu:snapshot=fast`) is in no release run, only in `linux-baseline` (Chrome 148, an older engine), where it beat Zorza's uncapped frame time in `lights500`.
6. **Physics loses on speed and wins on correctness.** In `release-0.3.0-physics` the module's mean step is 0.19–0.41× the speed of Rapier (SIMD) and Havok on `pile1000` and slower than Havok, Jolt or both on most other scenes, while it is the only engine besides tuned Jolt whose 20-cylinder stack stands, with a deepest overlap of 0.024 mm after `pile1000` against 7–40 mm. Whether physics is in the gate, and at what correctness, is the first open question (section 8).

## 1. The gate

### 1.1 Columns

| Column | Definition | Gated | Notes |
| --- | --- | --- | --- |
| Engine CPU | sync + render per frame, mean over the CPU window, capped launch (as now) | yes | the uncapped launch's figure, less the time spent inside `getCurrentTexture` and `queue.submit` (harness-wrapped, piece B2), is reported beside it; a cell where the two disagree in direction is re-measured once (1.4) |
| GPU busy | per frame, the union of the intervals of every render and compute pass (harness timer), median over the uncapped GPU window | yes | replaces the span as the GPU column; span and pass sum stay in the record. Union, not sum, so overlapping passes on the M5's tile GPU are not counted twice and gaps between passes are not counted at all |
| Uncapped frame time | ms per frame from `requestAnimationFrame` timestamps, uncapped launch (fps reported beside) | yes | a cell where both engines are within 1.25× the `null` page is "at floor" (1.4) |
| Hitches | p99 of engine CPU per frame, capped launch | yes | p99 frame interval and dropped frames (over 25 ms) reported, not gated: under vsync both sit at 16.7 ms and 0 unless the machine interferes |
| Allocation | bytes allocated per frame and GC count and time over the 900-frame heap window | yes | at floor when both are within the `null` page's spread |
| Retained heap | growth over 900 frames between forced collections | yes | must also stay under §11's bound for Zorza |
| JS heap after build | used heap after scene build and a forced collection | yes | |
| Load | navigation start to the first correct frame (`load`, and the streaming scene S10) | yes | at least 9 cold launches; heap peak during load reported |
| GPU memory | bytes of buffers and textures alive after build and in steady state, from the WebGPU census (B4), canvas textures excluded for everyone | yes | no engine-neutral source exists today; Zorza's own `bufferBytes`/`textureBytes`/`targetBytes` cannot be compared with the others' |
| Bundle size | the adapter entry bundled as the bench bundles the competitors (esbuild, minified ESM, es2022), gzip -9 and brotli 11 | yes | one measurement, exact |
| Draws, triangles, uploads, passes | the census (B4) | no | they are the work audit (4.0), not a result |

### 1.2 Machines, browser, resolutions, tier

| Machine | Who runs it | Browser | Gate resolutions | Also |
| --- | --- | --- | --- | --- |
| Linux desktop: i7-12700K (8 P-cores = CPUs 0–15, 4 E-cores = 16–19), RTX 4070 SUPER, CachyOS | agents | Chrome for Testing 158 inside gamescope (`tools/chrome-gamescope.sh`), WebGPU over Vulkan | 1920×1080 every column; 3840×2160 GPU busy and uncapped frame time only (the GPU-bound tier: at 1080p most GPU figures are 0.13–0.44 ms and three of Zorza's five uncapped cells are near the `null` floor, so clock state could decide a win) | 1280×720 for the small-resolution scene (S9) |
| Apple M5 laptop (the reference machine of §11) | the owner | Chrome 158, headless on the real GPU | 2560×1664 and 1920×1080, every column | WebGL rows (1.5); GPU busy counts only in cells that are GPU-bound there (uncapped ms per frame within 15 % of the busy time), because on the tile GPU small frames overlap |

- The Chrome version is pinned for the whole release (158 today) on both machines and recorded. It may matter a lot: in every engine the cost of uploading a megabyte rose about threefold between the Chrome 148 and Chrome 158 runs on this machine, all DIRTY (hypothesis H-I1 in 4.4).
- Zorza runs at tier `high` (MSAA 4×, anisotropy 8, render scale 1, dynamic resolution and every post effect off unless the scene uses it), the competitors at the equalised settings of `bench/README.md`. Tiers below `high` appear only as information in S9.
- Competitor versions are pinned once at the start of 0.5.0 (B6, open question 5) and not changed before the release run.

### 1.3 Repetitions, interleaving, clean launches

- **Release run:** 9 repetitions per cell, engines interleaved with the order rotated every repetition (as now), every competitor paired with the Zorza launch of the same repetition. **Development runs:** 5 repetitions.
- **A/A rows.** The same build served under another engine id and interleaved like a competitor. The clean baseline (R1) carries two, `zorza-aa1` and `zorza-aa2`: the margins of 1.4 are taken from the first and fixed for the release, and the rule must call at least 95 % of the second's cells a tie. Every later run that judges anything carries one, which tests the fixed margins the same way. A run that fails the test gets more repetitions; the margins are not widened.
- **Clean launches.** The present rules (`bench/README.md`, *Clean and dirty launches*), plus the Linux probes of piece B1: GPU utilisation, P-state and clocks from `nvidia-smi` before and during each launch, CPU pressure from `/proc/pressure/cpu`, another `gamescope` session alive (another agent's browser). The GPU reference is fixed first (B1). Release runs use `--strict`, which on this desktop needs the quiet window of open question 6.
- **Warm-up.** Frames 0–180 before any window (as now), the CPU loop warm-up (as now), and a sustained GPU warm-up before the reference workload (B1).

### 1.4 What "win" means

Per cell (machine × resolution × scene × column × competitor row), with n repetitions:

- **Paired ratios.** r_i = competitor_i / zorza_i for times, bytes and counts (fps is not used; frame time is), each i a repetition, both launches from the same repetition.
- **Margin.** m = max(5 %, the 90th percentile of |r − 1| over the pairs of R1's first A/A row in that column and scene), fixed after R1 (1.3). Never taken from the run it judges, so the A/A test of a run cannot pass by construction.
- **Win:** median r ≥ 1 + m and at least 8 of 9 r_i > 1 (one-sided sign test, p = 10/512 ≈ 0.02). In a 5-repetition development run: median r ≥ 1 + m and 5 of 5 (p ≈ 0.03). **Loss:** the same rule with the roles swapped. Otherwise **tie**.
- **At floor.** A tie where both engines sit at a floor counts as a pass: uncapped frame time both within 1.25× `null`; p99 at the vsync interval with no dropped frame; allocation and GCs both within the `null` page's spread.
- **Not the same picture.** A cell whose competitor row fails look parity (section 2) is reported but is neither a win nor a loss until the adapter is equalised or the difference is listed with its size (2.4).
- **The gate.** Every cell is a win or a tie at floor. A tie that is not at a floor blocks like a loss and is reported as a tie (open question 3).
- **Re-runs, fixed in advance.** A cell that is a loss or a non-floor tie in the release run is re-measured once, all 9 repetitions, interleaved with the same rows. The second result replaces the first only when the first had a recorded dirty cause or that scene's A/A row broke its own rule; otherwise the first stands. Both are published. With some thousands of cells, ties by chance are expected; the rule keeps them from being re-rolled until they pass.

### 1.5 Competitor rows

- **Gated rows:** `three-webgpu`, `babylon-webgpu`, `babylon-webgpu:snapshot=fast` (Babylon's documented fast path; its pictures were pixel-identical to the default renderer's in all four frame scenes) and `playcanvas-webgpu`, plus any variant that the adapter audit (B6) finds to be that engine's best documented configuration for a scene (candidates: three.js `BatchedMesh` for `static10k:merge=0` and `instances100k`). Per engine and cell the comparator is its fastest row whose picture passes parity.
- **WebGL rows** (`three-webgl`, `babylon-webgl`, `playcanvas-webgl`): no context can be created on Linux under `--use-angle=vulkan` (`webgl-probe-148`, `webgl-probe-158`), and `--use-angle=gl` changes Zorza's own figures (`static10k` GPU span 0.21 → 1.09 ms in one launch), so they are measured on the M5 only. Recommended (open question 4): gated on engine CPU, uncapped frame time and load, which compare across APIs; not on GPU busy, which WebGL cannot time.

### 1.6 Physics

The suite (`bench/physics/`) compares the module with Rapier, Rapier SIMD, Havok, Jolt and cannon-es on step time, ray-cast time, time to first step, heap and download size. Its scenes test correctness too (stacks that must stand, a disc that must not tunnel, overlaps after settling), and the engines differ there by two orders of magnitude, so a speed comparison at each engine's defaults compares different work. Recommended rule (open question 1):

- **Equal correctness (gated).** The comparators are the competitor configurations that pass the suite's own tuning criterion, which Zorza's configuration must pass too: both stacks stand and the disc does not tunnel with continuous collision on (`CANDIDATES` in `bench/physics/suite.ts`). The win rule of 1.4 on mean step time, in Node and in Chrome. In `release-0.3.0-physics` only tuned Jolt passes. Overlap and bodies lost are reported beside each figure, not part of the criterion: with an overlap threshold at what Zorza reaches (0.024 mm in `pile1000`, 1.44 mm in `bin`) no competitor configuration would qualify (tuned Jolt: 1.128 and 14.69 mm), and Zorza's default lets one sphere through the floor in `rays1000` where tuned Jolt loses none.
- **At defaults (reported, a target).** Each engine at its documented defaults, with Zorza's overlap and stack results beside the time, so the price of correctness stays visible.

## 2. Look parity

### 2.1 What the bench checks today

Every launch compares a 64×36 luminance thumbnail of frame 180 with its own engine's earlier launches, and the report prints each engine's thumbnail correlation with Zorza's. That catches a black or half-drawn frame, not a different scene: PlayCanvas's `static10k` frame has correlation 0.993 with Zorza's and one 32×32 tile 69.6 of 255 apart.

Measured for this plan (Node, `bench/quality/metrics.ts` `comparePictures` on the full-resolution PNGs of `release-0.3.0-render`, 1920×1080, frame 180; mean = mean absolute channel difference over covered pixels, local = worst 32×32 tile; tolerance of `release-0.3.0-quality`, mean 6.17 and local 18.46):

| scene | Zorza–three | Zorza–Babylon | three–Babylon | Zorza–PlayCanvas | three–PlayCanvas | Babylon–PlayCanvas |
| --- | --- | --- | --- | --- | --- | --- |
| `static10k` (and `merge=0`, same pictures) | 1.61 / 15.10 | 2.23 / 6.55 | 2.48 / 14.13 | **6.53 / 69.59** | **7.25 / 77.15** | **7.51 / 71.91** |
| `instances100k` | 2.00 / 6.21 | 3.49 / 11.07 | 3.90 / 12.06 | **6.62** / 15.90 | **6.82** / 15.96 | **6.36** / 15.12 |
| `skinned200` | 1.08 / 6.21 | 1.15 / 6.24 | 1.34 / 4.04 | 2.62 / 6.26 | 2.84 / 6.09 | 3.03 / 7.57 |
| `lights500` | 0.60 / 6.21 | 3.90 / 7.14 | 3.72 / 7.00 | **8.73 / 48.74** | **9.07 / 49.11** | **11.60 / 48.90** |

Bold: outside the tolerance. Three.js and Babylon.js agree on every tile of every scene (no disputed tile). PlayCanvas's worst tile in `static10k` is the same one against all three engines (corner 928, 992: the ground at the bottom edge of the view, in the middle), and its `lights500` frame is darker (mean luminance 34.6 against 40.1–42.4).

### 2.2 The rule

- **Shots.** The configuration that is timed is the configuration that is photographed: no setting changes for the shots. Frames 60, 180 and 420 of every frame scene (the first frame for `load`), in the first repetition's capped launch, at 1920×1080: frame 180 where it is taken now, before the windows, and frames 60 and 420 after the windows through `__bench.renderAt`, as the end check already renders frame 180 again, so no window is disturbed. Two changes are made in the adapters for timing and shots alike: Zorza's `Scene.clearColor` becomes black like everyone's (it was the whole of the `load` scene's brightness gap), and Zorza keeps its ±1 LSB dither, its default, which is far inside the tolerance.
- **Measures and tolerance.** The quality suite's (`bench/quality/metrics.ts`, `verdict.ts`), with the tolerance of its latest full run (`--tolerance-from`), today mean 6.17 and local 18.46. It was derived at 1280×960; at 1920×1080 a 32 px tile is 3.0 % of the frame height against 3.3 %, so it is used unchanged there. Parity is judged at 1080p only; other resolutions keep the per-launch self-consistency checks of today, since the verdict is about the scene's set-up, not its size.
- **Per scene, in order:**
  1. three.js against Babylon.js. They must agree in the mean, and every group of disputed tiles (where they differ by more than the local limit) must have a listed cause. Otherwise the scene has an equalisation fault, and no timing of that scene counts until it is fixed.
  2. Zorza is judged by `judge()` of `verdict.ts`: against both references outside the groups, against the nearer one inside each.
  3. Every other row (PlayCanvas, Babylon's snapshot row, variants) is judged exactly as Zorza is. A row that differs is "not the same picture" (1.4).
- **Optimisations keep the picture.** A Zorza change is accepted only if no scene's parity verdict changes and the quality suite's agreeing models still agree (§11).

### 2.3 Known differences: equalised or listed

| Difference | Engines | Handling |
| --- | --- | --- |
| Where MSAA is resolved | Zorza and three.js resolve HDR samples, then tone-map; Babylon.js and PlayCanvas tone-map per sample in the material, then resolve | listed; inside the tolerance, which the two references, differing in the same way, calibrated |
| Tone mapping | Khronos PBR Neutral in every engine and every scene that does not test tone mapping. For ACES: Zorza's ACES at exposure 1.6 is three.js's `ACESFilmicToneMapping` at 0.96 to 1e-12; Babylon's and PlayCanvas's ACES curves are to be read in their sources before a scene uses one | equalised |
| Colour space | sRGB output everywhere; PlayCanvas linearises the colours it is given, so it gets sRGB | equalised |
| Background | Zorza's default clear colour (0.012, 0.010, 0.009) | equalised to black (2.2) |
| Dither | Zorza ±1 LSB | listed |
| PlayCanvas light units | inverse square as 16/(d² + 1), Lambert without 1/π, so its specular is π× dimmer relative to diffuse | to be equalised through documented material parameters (B6); listed with figures if that cannot be done |
| Highlights narrower than a pixel, multiple scattering, mip chains, vertex quantisation | each engine its own (`bench/README.md`, *What could not be equalised*) | listed; calibrated by the tolerance |
| Shadow filtering | Zorza: 5×5 tent from 9 bilinear comparison taps; each competitor its own PCF | closest filter and the same map texel density chosen per engine; penumbrae by the fallback below |
| Fog distance | Babylon.js measures from the camera, the others view depth | listed; density and colour equalised as in the quality suite (`bench/quality/fog.ts`) |
| Bloom, depth of field | different algorithms in every engine | fallback below |
| Stock particle systems | different motion, randomness and curves | the gated row uses one closed-form motion written in each engine's shader API (S5) |

### 2.4 Where 1:1 cannot hold: one fallback, stated per scene

A scene with an effect that cannot be drawn identically is judged twice: (a) **the same scene with the effect off**, at the full tolerance, which proves that everything else is the same work; (b) **the effect on**, under a named criterion fixed in the scene's README section before any engine is measured:

| Effect | Criterion with the effect on |
| --- | --- |
| Shadows (penumbra width) | shadow masks (a covered pixel is in shadow when it is under half its unshadowed luminance in an effect-off/effect-on pair of the same engine) agree on at least 98 % of covered pixels, and the full tolerance holds outside tiles that contain a mask edge |
| Bloom | the luminance added by bloom (effect-on minus effect-off, per engine) agrees within 5 % in total and within 10 % in each of four rings around each of eight emissive probes |
| Depth of field | the full tolerance on the in-focus band; the blur width at two high-contrast step edges (10–90 % rise) within 1 px |
| PlayCanvas light units, if not equalisable | none: the row stays "not the same picture" and its figures are reported as such |

## 3. Inventory

### 3.1 Render scenes

`release-0.3.0-render`: 2026-12-01 05:08–05:16 UTC, Chrome 158.0.8127.88, engine tree `1ef839fcfa2d4a0c`, quick mode (one repetition, CPU window 300 frames, GPU window 150), load average 0.71–1.97; 32 of 50 launches dirty and **every cell below DIRTY**. CPU = engine CPU (capped), ms; frame = uncapped ms per frame; span and busy-sum in ms (busy-sum: the sum of pass durations, which equals the union when passes do not overlap, as on this GPU, where every engine's sum is at most its span). Standing: Zorza against each competitor by the plain ratio, since one dirty repetition cannot be judged by 1.4.

| Scene | Column | Zorza | three.js | Babylon.js | PlayCanvas | Zorza's standing |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `static10k` | CPU | 0.087 | 1.458 | 2.983 | 0.993 | wins 11–34× |
| | frame | 0.237 (near floor) | 1.276 | 3.520 | 0.865 | wins |
| | GPU span | 0.220 | 0.298 | 0.128 | 0.154 | |
| | GPU busy-sum | 0.217 | 0.173 | 0.128 | 0.154 | **loses to all three** |
| | draws / triangles | 301 / 101 322 | 276 / 95 561 | 276 / 96 436 | 274 / – | |
| `static10k:merge=0` | CPU | 0.087 | 3.577 | 7.941 | 2.006 | wins 23–91× |
| | frame | 0.242 (near floor) | 4.357 | 8.722 | 2.055 | wins |
| | GPU busy-sum | 0.217 | 0.174 | 0.686 | 0.155 | **loses to three.js and PlayCanvas** |
| | draws / triangles | 765 / 101 322 | 640 / 85 209 | 645 / 86 124 | 641 / – | |
| `instances100k` | CPU | 1.880 | 2.771 | 2.837 | 3.029 | wins 1.47–1.61× |
| | frame | 3.301 | 4.275 | 4.272 | 4.412 | wins |
| | GPU busy-sum | 0.784 | 1.152 | 1.101 | 1.278 | wins 1.40–1.63× |
| | draws / triangles | 5 / 2 184 508 (42 033 of 100 000 instances in view) | 6 / 5 200 033 | 5 / 5 200 032 | 25 / – | |
| `skinned200` | CPU | 0.538 | 2.653 | 3.018 | 2.684 | wins 4.9–5.6× |
| | frame | 1.313 (near floor) | 3.409 | 3.700 | 3.292 | wins |
| | GPU busy-sum | 0.418 | 0.264 | 0.237 | 0.303 | **loses to all three** |
| | draws / triangles | 2 / 975 840 (193 of 200 in view) | 190 / 950 561 | 190 / 955 616 | 189 / – | |
| `lights500` | CPU | 0.257 | 0.535 | 0.771 | 1.033 | wins 2.1–4.0× |
| | frame | 0.469 | 0.668 | 0.846 | 1.240 | wins |
| | GPU busy-sum | 0.435 | 0.737 | 0.583 | 0.413 | **loses to PlayCanvas (0.95×)** |
| | draws / triangles | 67 / 56 288 | 68 / 56 289 | 68 / 57 288 | 67 / – | |
| `load` | first correct frame | not measured | not measured | not measured | not measured | |

Zorza's own split in that run (engine stats, capped): `instances100k` transforms 0.714, cull 1.005, render 1.853 ms; `lights500` cluster build 0.165 ms.

**Babylon's snapshot row** exists only in `linux-baseline` (2026-11-30 13:11 UTC, Chrome 148.0.7778.178, engine tree `d44f0eba…`, quick, every cell DIRTY): engine CPU 0.358 / 1.750 / 2.817 / 0.436 / 0.538 ms (`static10k`, `instances100k`, `skinned200`, `lights500`, `merge=0`) against Zorza's 0.140 / 2.364 / 0.535 / 0.278 / 0.111 then; GPU span 0.129 / 1.080 / 0.239 / 0.638 / 0.154 against 0.200 / 0.762 / 0.364 / 0.414 / 0.198; uncapped `lights500` 0.432 ms per frame against Zorza's 0.477 (Zorza loses the frame time). Not comparable with `release-0.3.0-render` (another Chrome, another engine tree).

### 3.2 Not measured

| What | State |
| --- | --- |
| `load` | no load cell in any result file on Linux |
| allocation, GCs, retained heap, heap after build | `n/a` in every result file |
| p99 and dropped frames | measured, at the floor: p99 16.7 ms in every cell, 0–1 dropped frames per window, in every engine |
| GPU memory | competitors: not measurable today; Zorza's own counters only (`gpuTargetBytes` 74.6 MB at 1080p: HDR MSAA colour, MSAA depth, resolved colour) |
| bundle size | competitors in every report; Zorza never. Measured for this plan (vendored esbuild 0.28.2, the options of `tools/bench.ts`, adapter entry; competitor bundles from the last bench build): Zorza 288.0 KiB minified, 101.7 KiB gzip -9, 86.3 KiB brotli; three-webgpu 1 155.6 / 319.6 / 256.6; playcanvas-webgpu 2 800.9 / 733.5 / 569.1; babylon-webgpu 8 615.5 / 1 940.6 / 1 410.5. Zorza's package entry (`src/index.ts`) 300.0 / 106.3 / 90.2 |
| Apple M5 | no result file for 0.2.0 or later in this machine's `bench/results` |
| WebGL rows | no context on Linux under the Vulkan flags; one `--use-angle=gl` launch (`webgl-probe-flags`, load average 20–23, DIRTY): `three-webgl` `static10k` engine CPU 1.363 ms against Zorza 0.306 |

### 3.3 Why the cells are untrustworthy

- **The GPU reference.** `release-0.3.0-render` records a best GPU reference of 0.019 ms per dispatch and flags launches at "1178 % slow", about 0.24 ms. The reference (`bench/harness/calibrate.ts`) is 12 dispatches of about 0.2 ms of work in all, run right after the page has been idle. That fits a GPU still at its idle clocks (`nvidia-smi` showed 540 MHz SM in P5 at idle on this machine, against a 3 135 MHz maximum); inferred, not measured. Piece B1.
- **The desktop session.** Every launch of `release-0.2.0-render` and `release-0.2.0b-render` used over 0.5 cores of other processes (a remote-desktop server alone about 0.7). The clean rule cannot be met while the session runs; open question 6.
- **Quick mode.** One repetition, shorter windows. No figure above can be judged by 1.4.
- **Span against busy time.** three.js's span exceeds its pass sum by 0.12–0.26 ms in `static10k` and `merge=0`, Babylon's by 0.14 ms in `lights500`; piece B2.
- **Chrome versions.** `linux-baseline` and `linux-after-cull` ran Chrome 148, the release runs Chrome 158 (4.4, H-I1).

### 3.4 Physics

`release-0.3.0-physics`, Node, 3 repetitions, load average 1.2 / 1.6 / 5.6; mean ms per 1/60 s step (it includes settling); each engine at its defaults unless marked tuned.

| Scene | Zorza | Fastest competitor | Zorza ÷ it | Tuned Jolt (the one that stands both stacks) |
| --- | ---: | --- | ---: | ---: |
| `pile1000` | 2.230 | Rapier SIMD 0.431, Havok 0.922 | 0.19×, 0.41× | 3.107 (Zorza faster) |
| `rest2000` | 0.600 | Havok 0.106, Jolt 0.219 | 0.18× | 2.511 (faster) |
| `cylinders200` | 0.771 | Rapier SIMD 0.732 | 0.95× | 7.551 (faster) |
| `cylinderstack20` | 0.054 | Jolt 0.036 | 0.68× | 0.190 (faster) |
| `boxstack10` | 0.047 | Havok 0.019 | 0.40× | 0.039 (slower) |
| `disc` | 0.258 | Jolt 0.059 | 0.23× | 0.105 (slower) |
| `disc-ccd` | 0.244 | Jolt 0.068 | 0.28× | 0.097 (slower) |
| `rays1000` | 1.241 (rays 0.306) | Havok 0.299 (rays 0.189) | 0.24× | 2.491 (faster) |
| `chain20` | 0.182 | Havok 0.046 | 0.25× | 0.390 (faster) |

Also: time to first step (Node) Zorza 60 ms against Havok 26 and cannon-es 33; download 69 KiB gzip against cannon-es 36; heap growth over 2 000 steps the smallest (2 960 B). Settling: in `pour` and `bin` the active phase costs 8.6 and 13.4 ms per step against 3.1 and 1.5 (Rapier SIMD) and nothing ever sleeps (0.4.0's P3 addresses the sleeping). Correctness: Zorza's cylinder and box stacks stand, Rapier, Havok, cannon-es and default Jolt drop the cylinder stack; deepest overlap after `pile1000` 0.024 mm against 7.4–40 mm.

### 3.5 Quality

`release-0.3.0-quality`: 45 cases, 38 agree, 6 differ (`TransmissionTest`, `CompareTransmission`, `CompareVolume`, `AttenuationTest`, `CompareIor`: glass, in 0.4.0; `MultiUVTest`: second UV set), 1 not packed (`PotOfCoalsAnimationPointer`). Not a timing suite; in 0.5.0 it is the guard that no optimisation changes a picture.

### 3.6 Where Zorza loses

GPU busy in `static10k` (all three), `static10k:merge=0` (three.js, PlayCanvas), `skinned200` (all three), `lights500` (PlayCanvas); against Babylon's snapshot row the GPU in `static10k`, `skinned200` and `merge=0` and the uncapped frame time in `lights500` (old run); physics step time in most scenes. Unknown: load, heap, allocation, GPU memory, every new scene of section 5, every M5 cell. PlayCanvas's GPU figures in `static10k`, `merge=0` and `lights500` are on a different picture (2.1).

## 4. Root causes: hypotheses and how to confirm them

### 4.0 Same work first

A loss against an engine that does less work is a bench fault. From the engines' own counts in `release-0.3.0-render`:

- **Equal geometry.** `lights500` draws the same triangles in every engine; `static10k` and `skinned200` within 6 %, with Zorza drawing more, not less. `instances100k`: the competitors draw all 100 000 instances (no per-instance culling in their documented paths), Zorza 42 %.
- **More geometry in Zorza:** `static10k` 101 322 triangles against 95 561–96 436 (+5–6 %). The merge groups are the same (Zorza's `staticDrawsTotal` is 3 734, the count of chunk meshes `bench/README.md` gives for Babylon.js), so the difference is the culling grain: Zorza culls a chunk's box and then draws every group in a visible chunk (301 draws from 55 chunks), the others cull each group's own bounds (274–276); `merge=0` +18 % for the same reason with single objects; `skinned200` 193 characters against 189–190 (its cull sphere is centred on the instance origin with radius |c| + r: 1.85 m for a 1.8 m figure).
- **Settings reported equal:** MSAA 4 in every engine; HDR target in Zorza and three.js only; tone mapping inline in Babylon.js and PlayCanvas.
- **Not yet verified at the API level:** sample counts and formats of every target, depth formats, load and store operations, depth-only passes (a hidden prepass), uploads per frame, lights actually shaded (PlayCanvas silently dropped lights above 255 until the adapter raised `maxLights`). The census (B4) reads these from the WebGPU calls for every engine, so the check does not rest on each engine's own statistics.
- **Different picture:** PlayCanvas (2.1). Its adapter is equalised (B6) before its GPU figures are compared.

### 4.1 `static10k` and `static10k:merge=0`, GPU (Zorza 0.217 ms; three.js 0.173, Babylon.js 0.128, PlayCanvas 0.154)

Facts: Zorza's busy time is the same with 301 draws or 765 (0.2165, 0.2168), three.js's with 276 or 640 (0.173, 0.174), and only some 100 000 triangles are in view: the cost is per pixel and per frame, not per draw or per triangle.

| # | Hypothesis (read, not run) | Confirm by |
| --- | --- | --- |
| H-S1 | The output pass and the HDR resolve. Zorza and three.js draw into an HDR MSAA target, resolve it and run a full-screen output pass (at 1080p about 8 MB read and 8 MB written, some 0.03–0.04 ms at this GPU's bandwidth, arithmetic only); Babylon.js and PlayCanvas write the canvas directly. Explains part of the gap to them, none of the gap to three.js | Zorza with `timestamps: true` (stats slot 0 main, slot 1 output) at 1080p and 4K; the harness's per-pass times for three.js's second pass (B2) |
| H-S2 | Fragment cost per lit pixel: the specular footprint (normal derivatives, the closed form near a highlight), the multiple-scattering fit (about 30 multiply-adds, a square root and two divisions; measured at +0.004–0.008 ms on this scene, ARCHITECTURE §7), the uniform branches for environment, lightmap, shadows, clusters and fog | viewer A/B builds (B8) with each switched off; instruction counts of the compiled pipelines of all four engines from Dawn's shader dump (6.3) |
| H-S3 | Overdraw from draw order. Zorza runs visible chunk bundles in chunk order and statics in state order; three.js sorts opaque objects near to far (`painterSortStable`: group, render order, then view depth); Babylon.js sorts by material (`PainterSortCompare`), PlayCanvas by material and mesh (`SORTMODE_MATERIALMESH`). A camera 5–9 m above 10 000 objects sees a lot of overdraw | fragments shaded per pixel (a diagnostic build that counts fragments into a target); A/B with visible chunks sorted near to far before `executeBundles` (at most a few dozen per frame) |
| H-S4 | The 5–6 % extra triangles come from culling by chunk box rather than by each group's bounds (4.0); a bundle per group, or each group's box tested inside a visible chunk, would draw what the others draw | the census: the groups each engine draws in the same frame |
| H-S5 | Interpolants: every forward pipeline outputs world position, normal, tangent with sign, uv0 and lightmap uv, tint and flat ids (22 values) whether or not the material has a normal map or lightmap | count varyings in the dumped shaders of all engines; A/B with the unused ones removed per variant |
| H-S6 | Depth format and MSAA compression: Zorza `depth32float`, the others probably `depth24plus` variants | the census for the formats; a diagnostic build with another depth format (a measurement, not a candidate: reverse-Z needs float depth) |
| H-S7 | `merge=0`: per-chunk culling of unmerged statics draws 18 % more triangles | the census; A/B with smaller chunks for unmerged statics |

### 4.2 `skinned200`, GPU (Zorza 0.418 ms; three.js 0.264, Babylon.js 0.237, PlayCanvas 0.303)

Facts: triangles equal within 3 %; Zorza draws the 193 visible characters in one instanced draw, the others one draw per character.

| # | Hypothesis (read, not run) | Confirm by |
| --- | --- | --- |
| H-K1 | The fixed cost of H-S1 (some 0.04 ms) | as H-S1 |
| H-K2 | The vertex fetch chain. Per vertex: `instance_index` → `drawOrder` → the 112-byte record → the transform slot → 12 joint rows (4 joints × 3 rows) from a storage buffer, each load depending on the one before. The competitors read per-draw data from uniforms and bone matrices from a texture | A/B variants: one draw per character with `firstInstance` (no `drawOrder` step), joints from a texture; a RenderDoc replay with a trivial fragment shader for the vertex share (6.3) |
| H-K3 | Interpolants (H-S5): the skin material has no normal map, yet the tangent is skinned, rotated, normalised and interpolated | as H-S5 |
| H-K4 | Overdraw among characters: one instanced draw in slot order, while three.js draws its characters near to far | the fragment count of H-S3; A/B with the skinned segment's draw order sorted by depth (200 items) |
| H-K5 | 2 % more characters drawn (cull sphere, 4.0) | `stats.dynamicVisible` with a sphere around the box centre rotated by the instance |
| H-K6 | Fragment cost (H-S2) on a frame that characters and ground fill | as H-S2 |

### 4.3 `lights500`, GPU against PlayCanvas (Zorza 0.435 ms, PlayCanvas 0.413; the same triangles)

| # | Hypothesis | Confirm by |
| --- | --- | --- |
| H-L1 | Long light lists. Measured for this plan in Node (frame 180, Zorza's `buildClusters` on the scene's lights and camera, ground pixels only, every fourth pixel): a ground fragment walks **28.9** lights in Zorza's 16×9×24 froxel grid, **16.8** in a PlayCanvas-style world grid (24×4×24 cells over the lights' bounds, about 4.5 m cells), and **7.3** lights actually reach it. The visible ground lies in slices 19–23 of 24: the slices are logarithmic from 0.5 m, so 19 of them cover the empty space between the camera and the ground | a light-count heat map from a diagnostic build; A/B with the slice range fitted to the depth range of what is in view (nearest visible depth instead of 0.5 m) and with 32×18 tiles |
| H-L2 | Cost per light: Zorza evaluates the filtered distribution per light (with its reach test), the falloff and the multiple-scattering factor | dumped-shader comparison; A/B with the footprint switched off |
| H-L3 | Not the same picture: PlayCanvas's frame is darker (mean luminance 34.6 against 40.1–42.4, local 48.7 from Zorza's) | equalise first (B6), then compare; the gap may move either way |
| H-L4 | CPU: the cluster build (0.165 ms per frame for 500 moving lights) is part of every frame; it decides the uncapped frame time against Babylon's snapshot row (0.432 against 0.477 ms per frame in `linux-baseline`) | Zorza's `cpuMean.cluster` in an A/B with fitted slices (fewer pairs to sort) |

### 4.4 `instances100k`, CPU (a win, but a narrow and unstable one)

Zorza wins 1.47–1.61× in `release-0.3.0-render`, but lost 0.76× to three.js and Babylon.js in `linux-baseline` before the branch-free cull, and its two big steps moved between runs: transforms (one `writeBuffer` of 3.2 MB, `markMoved(0, N)`) and cull (100 000 bounding spheres).

| # | Hypothesis | Confirm by |
| --- | --- | --- |
| H-I1 | The upload got slower per megabyte. Zorza's transforms took 0.232 ms (`linux-baseline`, Chrome 148) and 0.252 (`linux-after-cull`, Chrome 148), then 0.810, 0.865 and 0.714 (`release-0.2.0-render`, `release-0.2.0b-render`, `release-0.3.0-render`, Chrome 158): +0.15 to +0.2 ms per MB. three.js's render step, which uploads its 6.4 MB of instance matrices, went from 0.786 to 1.703 ms between `linux-baseline` and `release-0.3.0-render`: +0.14 ms per MB, and no Zorza commit can move it. Babylon.js and PlayCanvas upload their 6.4 MB inside sync (`thinInstanceBufferUpdated` calls `updateDirectly`; `VertexBuffer.setData` unlocks), and their sync rose from 1.556 and 1.726 ms (`linux-after-cull`, Chrome 148) to 2.559 and 2.679 (`release-0.3.0-render`): +0.15 ms per MB each. Two confounds remain: the Chrome version, and Zorza's commits between 13:32 and 21:15 UTC on 2026-11-30 (7e6bff4, fc24382, 300310b, 3ab32f7, 2dabcc7 among them); every run DIRTY | one build under Chrome 148 and 158, interleaved; the commits on both sides of the merge (B8); a page that uploads 1–8 MB per frame by `writeBuffer` and by a ring of mapped staging buffers with `copyBufferToBuffer`, in both Chromes |
| H-I2 | The cull: 6.8–8 ns per instance under Node (ARCHITECTURE §7), 0.77 ms in `linux-after-cull`, 1.0–1.1 ms in the Chrome 158 runs | `cpuMean.cull` in the same A/B; candidates: one pass that culls and gathers the visible transforms (an upload of 1.3 MB in draw order instead of 3.2 MB, where no shadow view needs the rest), segment boxes that skip tests for segments wholly inside, a compute-cull variant behind a knob (§1 allows compute for an optional variant) |
| H-I3 | 32 bytes per instance | a compact encoding is a later option with a precision cost; not before H-I1 and H-I2 |

### 4.5 The fixed per-frame cost: HDR target and output pass

H-S1 and H-K1 share one cause that no shader change removes: Zorza draws into an HDR target and runs an output pass every frame, while Babylon.js and PlayCanvas tone-map in the material and write the canvas. It is each engine's normal path (`bench/README.md`), so it stays in the bench. Whether Zorza should get a direct path (tone-mapped in the forward shader, MSAA resolved into the canvas, no output pass) when no post effect needs the HDR colour is open question 2: it would change the picture of blended surfaces (blended in display values, as Babylon.js and PlayCanvas blend), and every post effect, auto exposure and the LUT would switch back to the HDR path. O1 measures the cost first.

### 4.6 Physics (read, not run)

| # | Hypothesis | Confirm by |
| --- | --- | --- |
| H-P1 | The solver: `solver.ts#solve` holds 39.9 % of self time in `pile1000` and 35.5 % in `cylinders200` (V8 profile in `release-0.3.0-physics`) | `tools/bench-physics.ts` phase times with the work counters; a struct-of-arrays layout of the constraint rows and fewer passes at the same correctness, judged by `test/physics/pile-gate.ts` |
| H-P2 | Piles that never sleep (`pour`, `bin`) pay the active cost to the end | 0.4.0's P3 |
| H-P3 | Fixed cost per step in small worlds: `disc` 0.128 ms median per step against 0.004–0.016 for the others | the phase split on `disc` and `chain20` |
| H-P4 | Ray casts: 0.306 ms per 100 rays against Rapier SIMD's 0.116 | the query's node visits per ray |

## 5. Missing scenes

What games do that no scene measures. Each scene is one neutral description in `bench/shared/scenes.ts` and an adapter path in every engine, written by the rule of `bench/README.md` (each engine's documented practice); each gets its parity criterion before any engine is timed. In value order:

| # | Scene | Content | three.js | Babylon.js | PlayCanvas | Parity | Needs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | `shadows` | `static10k`'s field under a sun with 4 cascades to 120 m plus 2 shadowed spot lights, 2 000 spawned casters moving; 1024² per cascade and spot view (tier `high`'s page, ARCHITECTURE §7), the competitors' maps at the same size | `DirectionalLight` shadows with the CSM node (`CSMShadowNode`), spot shadows | `CascadedShadowGenerator` (4 cascades, PCF), spot `ShadowGenerator` | directional light with 4 cascades, PCF | effect-off shot at full tolerance, shadow-mask criterion (2.4); filter and texel density matched | built |
| S2 | `animblend` | 300 characters of a 60-joint rig, three clips (walk, run, wave), a cross-fade and an upper-body layer, all through each engine's animation system | `AnimationMixer` with weighted actions | `AnimationGroup` weights and blending | anim component layers and a blend tree | full tolerance at three frames (each engine samples the same seconds) | `src/anim` (built); a rig generated in `bench/gen/` |
| S3 | `materials` | 4 000 statics over 256 materials, each with its own 1024² base colour, normal and ORM textures, plus spawned instances that switch materials | `MeshStandardMaterial` per material | frozen `PBRMaterial` per material | `StandardMaterial` per material | full tolerance | texture inputs from 0.4.0 if they change the content path |
| S4 | `blend` | 5 000 blended panes (alpha 0.25–0.75) at separated depths among opaque content, 2 000 alpha-masked foliage cards | `transparent: true`, `alphaTest` | `alpha` < 1 with `ALPHA_COMBINE`, `alphaCutOff` | `BLEND_NORMAL`, `alphaTest` | full tolerance (separated depths make every engine's centre-distance sort give one order) | built |
| S5 | `particles` | 20 emitters × 5 000 additive billboards with closed-form motion, plus one soft alpha emitter | the same closed form in a TSL position node on instanced sprites | the same in a `ShaderMaterial` on instances; stock `GPUParticleSystem` as an information row | the same in a shader-chunk override; stock particle system as an information row | full tolerance for the shared-motion rows; stock rows by mean added luminance within 10 % | §18 particles (0.4.0) |
| S6 | `post` | `static10k` with bloom, Neutral tone mapping and depth of field | `RenderPipeline` (formerly `PostProcessing`) with `BloomNode` and `DepthOfFieldNode` | `DefaultRenderingPipeline` (bloom, depth of field) | `CameraFrame` (bloom, depth of field) | effect-off shot; bloom and depth-of-field criteria (2.4); bloom levels and resolution matched | built |
| S7 | `static10k:fog=1` | exponential-squared fog over `static10k` | `FogExp2` | `FOGMODE_EXP2` with the quality suite's density and colour mapping | `FOG_EXP2` | full tolerance; Babylon's radial distance listed | built |
| S8 | `churn` | 50 000 dynamic instances, 2 000 despawned and 2 000 spawned per frame (projectiles, debris) | `InstancedMesh` count and swap-remove | thin-instance buffers with swap-remove | instancing buffer with swap-remove | full tolerance | built (§15) |
| S9 | small resolution | the five frame scenes at 1280×720; Zorza's `low` tier against the competitors without MSAA as an information row | as their scenes | | | as their scenes | none |
| S10 | `stream` | 16 packs (GLBs for the others) loaded while the camera flies; hitches (p99 engine CPU and frame interval) during loading, and the time until each region is drawn | `GLTFLoader` while rendering | `AppendSceneAsync` while rendering | asset registry while rendering | full tolerance on the last frame | built |
| S11 | `physics-render` | `pile1000` drawn: 1 000 boxes from each engine's usual physics pairing (Zorza's module; three.js with Rapier; Babylon.js with Havok; PlayCanvas with ammo.js) | | | | render side on poses recorded from Zorza's run (full tolerance); end to end judged by the physics rule (1.6), pictures not compared after the first contact | built |
| S12 | `anchors` | 500 HTML labels following moving instances | `CSS2DRenderer` | `Vector3.Project` and CSS transforms (the documented DOM route) | `worldToScreen` and CSS transforms | label rectangles within 1 px (from the DOM, not pixels); style recalculation and layout time from the trace | built (§16) |
| S13 | `glass` | transmissive spheres and panes refracting `static10k`'s field | `MeshPhysicalMaterial.transmission` | PBR sub-surface refraction | `refraction` with the dynamic grab pass | the quality suite's transmission rule; three.js taken where the references disagree, as for the glass models | glass G1 and G3 (0.4.0) |
| S14 | `aurora` | the procedural sky of branch `feat/aurora` (`examples/shared/aurora.wgsl.ts`, a pure `background(dir, time)` function, 6 ray segments per arc) behind `static10k` | the same WGSL in a `wgslFn` background node | the same WGSL in a WGSL `ShaderMaterial` on a far-plane quad | the same WGSL in a WGSL shader on a sky quad | full tolerance (one function text in every engine) | `feat/aurora` on dev (background hook, sky pass) |
| S15 | `ambient` | `static10k` lit by hemisphere ambient and an environment map | `HemisphereLight`, `scene.environment` | `HemisphericLight`, environment texture | ambient, skybox and environment atlas | full tolerance where the prefiltering matches; listed otherwise | ambient and IBL (0.4.0) |

## 6. Measurement protocol and tool work

### 6.1 Noise on the Linux desktop without root

Clocks cannot be pinned (`nvidia-smi -lgc` and the CPU governor need root; the governor is `powersave`). What can be done:

- **Quiet window.** No other agent, no remote-desktop session, no browser or editor running (open question 6). Checked before each launch by the B1 probes.
- **Cores.** The browser started under `taskset -c 0-15` (the P-cores; E-cores run at 3.8 GHz against 4.9–5.0), so the main thread never lands on an E-core. Recorded in every result.
- **GPU clocks.** A sustained warm-up (about 0.5 s of continuous dispatches) before the reference; `nvidia-smi --query-gpu=utilization.gpu,pstate,clocks.sm,clocks.mem,clocks_event_reasons.active --format=csv -lms 100` logged through each launch; a GPU window whose SM clock dropped below 90 % of the run's working clock is dirty. GPU figures are taken from uncapped launches only (capped ones let the GPU idle down).
- **Order and repetitions.** Interleaving with rotation, 9 repetitions for the release run, the A/A row, one re-run per failing cell (1.4).
- **Duration.** Estimated from `release-0.3.0-render` (about 9 s per quick launch) and the full windows (capped about 40 s with the heap window, uncapped about 10 s): the release run on Linux with 8 rows, 20 scenes and 9 repetitions at 1080p, the heap window in 3 repetitions and the 4K tier uncapped only, takes 12–16 hours, so two quiet nights.

### 6.2 GPU timing

- **Busy time** (union of pass intervals) for every engine from the harness timer (B2); span and sum beside it.
- **Per pass.** The harness already stamps every pass of every engine; B2 keeps each pass's interval with its attachments (formats, sample count, depth-only or not), so three.js's output pass and any engine's shadow or depth passes are named in the raw records.
- **Zorza's own slots** (`timestamps: true`: main, output, shadows, bloom, depth of field, depth resolve, glass) in diagnostic runs only, never in a gated run, where every engine is timed by the same timer.
- **Not covered:** work outside passes (`writeBuffer` copies, `copyBufferToBuffer`, `copyTextureToTexture`). An engine that uploads more pays it on the queue; the uncapped frame time and the census's upload bytes show it.

### 6.3 Profiling a GPU loss

Available here (checked, nothing installed): RenderDoc (`renderdoccmd`, `qrenderdoc`), `nvidia-smi`, `spirv-dis`, `glslangValidator`, `vulkaninfo`, MangoHud. Not available: Nsight Graphics and Nsight Systems (installing them is the owner's call, open question 8), `perf`.

- **Shader cost.** Chrome with `--enable-dawn-features=dump_shaders,disable_symbol_renaming` prints each pipeline's WGSL and the SPIR-V Dawn makes of it; `spirv-dis` gives comparable instruction counts for the same material in all four engines (H-S2, H-S5, H-L2).
- **Per draw.** A RenderDoc capture of Chrome's GPU process (Chrome started with `--disable-gpu-sandbox` and RenderDoc's launcher, inside gamescope; not yet tried on this machine, so the first profiling piece proves it works or records why not) gives per-draw durations, pipeline state and the bound resources, and a replay with a trivial fragment shader separates vertex from fragment cost (H-K2).
- **Zorza-only A/B.** The viewer's `ab=` switches and two engine trees in one run (B8), interleaved, GPU busy and stats per frame.
- **CPU.** DevTools CPU profiles and the `devtools.timeline` trace already used for the heap window; Chrome's `gpu` trace categories for the GPU process's side of `writeBuffer` (H-I1).

## 7. Pieces, in order

Each piece is one agent's work in its own worktree, landing on dev. Done means, besides its acceptance: tests pass, `node tools/check-architecture.ts` passes, the shot run is clean where it draws, no heap growth over 300 frames, and for engine changes the quality suite's agreeing models still agree and the bench scenes' parity verdicts do not change (§11, 2.2). Measurements in pieces before R1 are short development runs on a quiet GPU (`--launch-when` B1), never published figures.

### B: bench fixes and tools (before any baseline)

| Piece | Scope and files | Acceptance | Depends on | Risk |
| --- | --- | --- | --- | --- |
| B1 Linux probes and the GPU reference | `tools/bench.ts`: `nvidia-smi` sampling before and during each launch, `/proc/pressure/cpu`, another `gamescope` session, `--launch-when` for the render suite (as the quality suite has), `--cpus 0-15` (`taskset`); `bench/harness/calibrate.ts`: a sustained GPU warm-up, a burst of at least 2 ms, median of several; README | an idle desktop gives at least 90 % clean launches in a 2-repetition quick run; the GPU reference varies under 10 % between launches; a second browser drawing the viewer's `lights500` during a launch marks it dirty | none | low |
| B2 GPU busy and per-pass records | `bench/harness/gpu-timer.ts` (union of intervals, per-pass intervals with attachment labels), the harness's wrap of `getCurrentTexture` and `queue.submit` (time inside), `tools/bench.ts` (busy as the GPU column; span and sum beside) | tests on synthetic intervals (overlap, gaps, one pass); on a fresh run three.js's `static10k` busy time equals its pass sum within 1 % | none | low |
| B3 The gate in the report | `tools/bench.ts` aggregation and report; `test/bench/gate.test.ts`: the A/A rows (`zorza-aa1`, `zorza-aa2`), margins taken from one run and stored, paired ratios, sign test, floors, "not the same picture", re-run bookkeeping; a gate table (cell → win, loss, tie, at floor, not the same picture) | tests on synthetic run sets for every verdict; in a development run with both A/A rows, margins from the first make at least 95 % of the second's cells ties | B2 | medium: the rule is fixed here, before any baseline |
| B4 WebGPU census and GPU memory | new `bench/harness/census.ts`, installed like the timer and active only in its own window: textures and buffers created and destroyed (bytes, formats, sample counts), passes (attachments, load and store operations, depth-only), draws, indexed draws, indirect draws and bundles (counts recorded when a bundle is made), pipelines set, `writeBuffer`/`writeTexture` bytes | a "same work" table for the five scenes and every engine in the README; each engine's triangle count from the census equals its own; GPU memory column filled | none | medium: bundles and wrapped prototypes |
| B5 Look parity in the render report | `tools/bench.ts`: shots at frames 60, 180, 420; `comparePictures` and `judge()` from `bench/quality/`; a parity verdict per row and scene; `bench/adapters/zorza.ts`: black `Scene.clearColor` | re-judging `release-0.3.0-render`'s shots reproduces the table of 2.1; tests on synthetic pictures | none | low |
| B6 Adapter audit, equalisation, version pin | `bench/adapters/*-common.ts`, README *How each engine is used*: each engine's best documented configuration per scene at the pinned versions (three.js `BatchedMesh`; Babylon's snapshot row in every run; PlayCanvas layer and batching settings); PlayCanvas's light and specular units brought to parity through documented parameters; competitor versions re-pinned once (open question 5) | every competitor row of the five scenes passes parity, or its difference is listed with its measured size; a variant row stays only if it passes parity and is faster somewhere | B5 | medium-high: PlayCanvas parity may not be reachable through documented parameters |
| B7 Bundle size and load in every run | `tools/bench.ts`: Zorza's adapter bundled like the others', gzip and brotli for all; `load` with 9 cold launches in release runs; a `load:ktx2` variant giving three.js and Babylon.js (and PlayCanvas if it has the path) a GLB with KTX2 textures and meshopt geometry, their documented fast-loading form, the encoders vendored in `bench/.vendor` only | the report's bundle and load rows; the `load:ktx2` GLB draws the same first frame (parity) | none | medium: vendored encoders |
| B8 Two Zorza trees in one run | `tools/bench.ts`: `--zorza-tree name=path` builds another tree into `bench/.out/zorza-<name>` and interleaves it as an engine row | the working tree against itself gives ties (B3); used by every O piece | B3 | low |
| B9 `skinned200` through the engine | `bench/adapters/zorza.ts`: the scene's local joint rotations go through `src/anim` (the engine does hierarchy and joint × inverse bind, as the competitors' engines do); if `src/anim` has no entry for a game-written local pose, that entry is an engine piece first; the adapter's own forward kinematics kept as `skinned200:fk=1` | frame-180 parity unchanged; Zorza's sync then measures engine work | none | medium: possible API gap |

### S: new scenes (section 5), each with every adapter, its parity criterion and its README section

S1 `shadows`, S2 `animblend`, S3 `materials`, S4 `blend`, S7 `static10k:fog=1`, S8 `churn`, S9 small resolution, S6 `post`, S10 `stream`, S11 `physics-render`, S12 `anchors` can start once B5 exists (they need the parity gate to be judged); S5 `particles` after §18 lands, S13 `glass` after G1 and G3, S14 `aurora` after `feat/aurora` is on dev, S15 `ambient` after ambient and IBL. Acceptance for each: every engine draws it without errors; the reference pair agrees (2.2); Zorza's verdict and first development-run figures recorded in the README. Risk: medium for S1, S5, S6 and S11 (matching shadow, particle, post and physics set-ups across four engines), low for the rest.

### R: the clean baseline

| Piece | Scope | Acceptance | Depends on |
| --- | --- | --- | --- |
| R1 Linux baseline | every scene (the five, S1–S12 and whatever of S5, S13–S15 has landed), 5 repetitions, every column, 1080p and the 4K tier (720p for S9), `--strict` in a quiet window; published as `baseline-0.5.0-render` with parity and census; section 3 of this page rewritten from it, with each cell's verdict by 1.4 | no DIRTY cell; with the margins from `zorza-aa1`, at least 95 % of `zorza-aa2`'s cells are ties; the margins stored for every later run | B1–B9, the S pieces |
| R2 M5 baseline (the owner) | the same at 2560×1664 and 1920×1080, WebGL rows included; runbook below | as R1 | R1's build |

M5 runbook: `sh bench/fetch-vendors.sh`; `node tools/bench.ts --suite render --strict --reps 5 --res 2560x1664,1920x1080 --engines null,zorza,zorza-aa1,zorza-aa2,three-webgpu,three-webgl,babylon-webgpu,babylon-webgpu:snapshot=fast,babylon-webgl,playcanvas-webgpu,playcanvas-webgl --out m5-baseline-0.5.0` on mains power, low-power mode off, every other application closed; then `node tools/bench.ts --suite physics --out m5-baseline-0.5.0`; the result files added with `git add -f`.

### O: optimisation, one piece per loss

Each starts with its hypotheses' confirming measurements (section 4) and records which held. Each is measured with two trees interleaved (B8), 5 repetitions, on the cell it targets and on every other scene. Acceptance: the target cell becomes a win by 1.4 on Linux, no other cell moves beyond its A/A margin, the parity verdicts and the quality suite are unchanged, `lateCompiles` stays 0, the heap does not grow, and where a module text changes the shader-hash fixtures are updated with the reason.

| Piece | Target | Starts from |
| --- | --- | --- |
| O1 Fixed frame cost | `static10k`, `skinned200` GPU | H-S1/H-K1: the output pass and resolve measured at 1080p and 4K; the direct path only if open question 2 says so |
| O2 Opaque draw order | `static10k`, `skinned200` GPU | H-S3/H-K4: fragments per pixel, near-to-far chunk order, depth-sorted skinned segments |
| O3 Fragment and interpolant cost | `static10k`, `skinned200`, `lights500` GPU | H-S2, H-S5, H-K3, H-L2 |
| O4 Skinned vertex path | `skinned200` GPU | H-K2, H-K5 |
| O5 Cluster grid fit and build | `lights500` GPU and frame time | H-L1, H-L4 |
| O6 Upload path | `instances100k` CPU, `churn` | H-I1: the micro-benchmark decides between `writeBuffer` and mapped staging per size |
| O7 Instance cull | `instances100k` CPU | H-I2 |
| O8 Static geometry drawn | `static10k`, `merge=0` GPU | H-S4, H-S7 |
| O9 Physics step | the physics cells the owner puts in the gate | H-P1, H-P3, H-P4; after P3 (0.4.0) |
| O10… | losses R1 finds in S1–S15 and in load, heap, memory | defined after R1, in the same form |

### F: the release run

| Piece | Scope | Acceptance |
| --- | --- | --- |
| F1 Linux release run | every gated cell, 9 repetitions, `--strict`, two quiet nights; one re-run per failing cell by 1.4 | the gate of 1.4 holds, or the owner accepts the listed remaining cells |
| F2 M5 release run (the owner) | as R2 with 9 repetitions | as F1 |
| F3 Publication | result files added with `git add -f`; `bench/README.md` *Results*, `README.md` *Performance* and this page's section 3 written from F1 and F2, losses included | the figures in the docs match the result files |

## 8. Open questions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Is physics in the 0.5.0 gate, and at what correctness? Against each engine's defaults the module loses most cells by 2–5×; at equal correctness (only tuned Jolt passes the checks today) it wins six of nine. | In the gate at equal correctness (1.6), with the defaults table published beside it and O9 aimed at the active phase of `pile1000`, `pour` and `bin`. A raw-speed win against Rapier SIMD and Havok at their tolerances would need the module to trade correctness for speed, which the physics contract does not want. |
| 2 | May Zorza get a direct-to-canvas path (tone-mapped in the forward shader, no HDR target, no output pass) for frames with no post effect that needs HDR colour? It would remove the fixed cost Babylon.js and PlayCanvas do not pay, and change how blended surfaces mix (display values instead of linear light). | Measure first (O1). Build it only if the output pass and resolve account for at least the margin by which `static10k` and `skinned200` lose after O2–O4, as an engine option that is off by default, with the blended-picture difference listed. |
| 3 | Does a tie within the margin (5 % or the A/A noise) pass, outside the floors? | No for engine CPU and GPU busy at 1080p and 4K; yes at the floors of 1.4. A gate that ties is not "beating". |
| 4 | Are the competitors' WebGL builds in the gate? | Yes on the M5, for engine CPU, uncapped frame time and load; no GPU column (WebGL has no timestamps in Chrome). |
| 5 | When are competitor versions pinned? | Re-pin once to the latest stable releases when 0.5.0 starts (B6), then freeze until F1. Pinning later would turn finished O pieces into re-measurements. |
| 6 | Can the Linux desktop be quiet for the baseline and the release run (no agents, no remote-desktop session, nothing else open) for two nights each? | Yes, scheduled by the owner; agents stop GPU work for the window. Without it the clean rule cannot be met here. |
| 7 | Are Workers, `SharedArrayBuffer` or hand-written WebAssembly SIMD allowed for CPU hot loops (cull, cluster build, physics)? | Not in 0.5.0. Workers need cross-origin isolation, which restrictive embeds lack (§14); WebAssembly needs a decision on the zero-dependency rule and its tooling. Revisit if O7 or O9 cannot win without them. |
| 8 | May Nsight Graphics or Nsight Systems be installed for GPU profiling? | Only if RenderDoc and Dawn's shader dump (6.3) cannot explain O1–O4; it needs root, so it is the owner's to do. |
| 9 | Does Babylon's snapshot row count as a competitor, given that it skips per-frame culling? | Yes: it is Babylon's documented WebGPU fast path and its pictures equal the default renderer's. |
| 10 | Stock particle systems or one shared motion for the gated particle rows? | One shared closed-form motion in every engine's shader API for the gate (1:1 possible); stock systems as information rows. |
| 11 | Real phones? | Not in 0.5.0: 1280×720 on the desktop and the M5 (S9). |

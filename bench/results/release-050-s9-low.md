# Benchmark results 2026-12-03T20-08-19

Machine: Apple M5 (10 cores, 16384.0 MiB), Chrome/158.0.8127.36. Engine tree hash 6158c0351af6f2ae (src/ + shaders/). Mode: full, 3 repetition(s), engines interleaved.

Versions: three 0.187.0, @babylonjs/core 9.38.0, @babylonjs/loaders 9.38.0, playcanvas 2.24.3, esbuild 0.28.2.

Background load (1-min load average) min 4.49 / median 4.96 / max 5.24 over 6 runs.

| engine | measured (UTC) | engine tree hash | 1-min load avg min / median / max | runs (failed) |
|---|---|---|---|---|
| zorza | 2026-12-03T20:05 → 20:08 | 6158c0351af6f2ae | 4.49 / 4.96 / 5.24 | 6 (0) |

6 of 6 launches were dirty (6 × other processes used N CPU cores, 5 × CPU reference N % slow). A later measurement replaced 0.
CPU reference 3.225 ms and GPU reference 1.0328 ms. Tables use clean launches where possible and mark cells **DIRTY** when only dirty measurements are available. See [Clean and dirty launches](../render.md#clean-and-dirty-launches) for the thresholds.

Built bundles (minified): three-webgpu 1.2 MiB, three-webgl 914.5 KiB, babylon-webgpu 8.4 MiB, babylon-webgl 8.4 MiB, playcanvas-webgpu 2.8 MiB, playcanvas-webgl 2.8 MiB.

Ratios are competitor ÷ Zorza.js for times and Zorza.js ÷ competitor for frame rates, so **> 1× means Zorza.js is better**. Cells are median over repetitions (min–max).

Every launch proved it rendered (a lit frame at a fixed index that matches the engine's other launches, no lost GPU device or WebGL context, no page error, and the same frame rendered again after the windows); failed launches were retried and a cell that never succeeded counts as failed, with no figures. **near floor** marks an uncapped frame under 2× the empty page's (`null`): inspect it before trusting it.

Engine CPU is sync plus render time. The uncapped CPU column excluding WebGPU API time subtracts time spent synchronously in `getCurrentTexture` and `queue.submit` per frame. GPU busy is the union of pass timestamp intervals. GPU span includes gaps between passes. The GPU columns report uncapped per-frame medians for WebGPU.
For capped runs, p99 is the 99th percentile of frame intervals and dropped counts intervals above 25 ms. Alloc is JS bytes allocated per frame over 900 frames. Retained is heap growth after forced GC. GCs counts minor and major collections. Draws are engine-reported draw calls in the last frame. Shot corr compares the fixed screenshot against Zorza.js (1 is identical).

## static10k:tier=low @ 1280x720

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.086 (0.081–0.102) | – | 0.000 (0.000–0.001) | 0.002 (0.001–0.002) | 0.084 (0.080–0.100) | 0.041 (0.036–0.081) | 0.033 (0.029–0.065) | 5293.4 (2964.5–5883.4) | – | 0.60 (0.58–0.85) | – | 0.60 (0.58–0.85) | 16.7 (16.7–16.7) | 0 (0–0) | 1667 (1659–1679) | 27.1 KiB | 0+4 | 12.2 MiB | 1296 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.020, encode 0.058, render 0.091.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 1.44 CPU cores (WindowServer -daemon 0.29, Codex (Aperitif Renderer) 0.1, Brave Browser Helper (Aperitif) 0.08); CPU reference 82 % slow; other processes used 1.26 CPU cores (WindowServer -daemon 0.27, Cursor Helper (Renderer) 0.08, Codex (Aperitif Renderer) 0.08); CPU reference 40 % slow)
## WebGPU resource census

| Scene | Size | Engine | GPU bytes | Buffers | Textures | Passes | Draws | Bundles executed | Upload bytes in frame |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| static10k:tier=low | 1280x720 | zorza | 37.7 MiB | 19 | 16 | 2 | 479 | 87 | 3.7 KiB |

## Screenshots

- static10k:tier=low|1280x720|zorza: `bench/.shots/release-050-s9-low/static10k_tier_low-1280x720-zorza.png` (mean luma 72.38, lit 59.6 %)

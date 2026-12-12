# Benchmark results 2026-12-03T20-17-41

Apple M5 and Chrome 158.0.8127.36 completed all 14 Zorza.js launches on revision `6fbfd3e`. Static geometry, soft particles and a refractive sphere rendered and replayed the reference frame in both frame modes at 1920×1080 and 2560×1664. Each rendering launch recorded zero GPU errors and retained its device and context. Both fresh load profiles produced a visible first frame without page errors. Background activity marked all timing rows dirty. The release uses these runs to verify functionality.

Machine: Apple M5 (10 cores, 16384.0 MiB), Chrome/158.0.8127.36. Engine tree hash 6158c0351af6f2ae (src/ + shaders/). Mode: quick, 1 repetition(s), engines interleaved.

Versions: three 0.187.0, @babylonjs/core 9.38.0, @babylonjs/loaders 9.38.0, playcanvas 2.24.3, esbuild 0.28.2.

Background load (1-min load average) min 4.41 / median 4.67 / max 6.32 over 14 runs.

| engine | measured (UTC) | engine tree hash | 1-min load avg min / median / max | runs (failed) |
|---|---|---|---|---|
| zorza | 2026-12-03T20:14 → 20:17 | 6158c0351af6f2ae | 4.41 / 4.67 / 6.32 | 14 (0) |

14 of 14 launches were dirty (14 × other processes used N CPU cores, 13 × GPU N % busy before the launch, 12 × CPU reference N % slow). A later measurement replaced 0.
CPU reference 3.035 ms and GPU reference 1.0354 ms. Tables use clean launches where possible and mark cells **DIRTY** when only dirty measurements are available. See [Clean and dirty launches](../render.md#clean-and-dirty-launches) for the thresholds.

Built bundles (minified): three-webgpu 1.2 MiB, three-webgl 914.5 KiB, babylon-webgpu 8.4 MiB, babylon-webgl 8.4 MiB, playcanvas-webgpu 2.8 MiB, playcanvas-webgl 2.8 MiB.

Ratios are competitor ÷ Zorza.js for times and Zorza.js ÷ competitor for frame rates, so **> 1× means Zorza.js is better**. Cells are median over repetitions (min–max).

Every launch proved it rendered (a lit frame at a fixed index that matches the engine's other launches, no lost GPU device or WebGL context, no page error, and the same frame rendered again after the windows); failed launches were retried and a cell that never succeeded counts as failed, with no figures. **near floor** marks an uncapped frame under 2× the empty page's (`null`): inspect it before trusting it.

Engine CPU is sync plus render time. The uncapped CPU column excluding WebGPU API time subtracts time spent synchronously in `getCurrentTexture` and `queue.submit` per frame. GPU busy is the union of pass timestamp intervals. GPU span includes gaps between passes. The GPU columns report uncapped per-frame medians for WebGPU.
For capped runs, p99 is the 99th percentile of frame intervals and dropped counts intervals above 25 ms. Alloc is JS bytes allocated per frame over 900 frames. Retained is heap growth after forced GC. GCs counts minor and major collections. Draws are engine-reported draw calls in the last frame. Shot corr compares the fixed screenshot against Zorza.js (1 is identical).

## static10k @ 1920x1080

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.084 | – | 0.000 | 0.002 | 0.083 | 0.034 | 0.027 | 6134.6 | – | 1.61 | – | 1.61 | 16.7 | 0 | n/a | n/a | n/a | n/a | 301 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.020, encode 0.051, render 0.080.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 1.49 CPU cores (WindowServer -daemon 0.28, mds 0.26, mds_stores 0.12); GPU 15 % busy before the launch; CPU reference 48 % slow; other processes used 1.16 CPU cores (mds 0.3, WindowServer -daemon 0.26, Codex (Aperitif) 0.05))
## static10k @ 2560x1664

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.104 | – | 0.000 | 0.002 | 0.102 | 0.044 | 0.035 | 5728.5 | – | 2.25 | – | 2.25 | 16.7 | 0 | n/a | n/a | n/a | n/a | 279 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.022, encode 0.056, render 0.088.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 1.03 CPU cores (WindowServer -daemon 0.28, Codex (Aperitif Renderer) 0.25, Codex (Aperitif) 0.05); GPU 13 % busy before the launch; CPU reference 13 % slow; other processes used 1.31 CPU cores (WindowServer -daemon 0.27, Codex (Aperitif Renderer) 0.13, deleted 0.09))
## particles @ 1920x1080

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.101 | – | 0.001 | 0.003 | 0.098 | 0.041 | 0.034 | 6715.3 | – | 2.14 | – | 2.14 | 16.7 | 0 | n/a | n/a | n/a | n/a | 23 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.021, encode 0.053, render 0.090, particles 0.008.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 1.79 CPU cores (WindowServer -daemon 0.24, deleted 0.18, Codex (Aperitif Renderer) 0.12); GPU 14 % busy before the launch; CPU reference 67 % slow; other processes used 1.08 CPU cores (WindowServer -daemon 0.25, Codex (Aperitif Renderer) 0.06, fseventsd 0.05))
## particles @ 2560x1664

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.095 | – | 0.000 | 0.002 | 0.092 | 0.047 | 0.037 | 5892.8 | – | 3.01 | – | 3.01 | 16.7 | 0 | n/a | n/a | n/a | n/a | 23 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.020, encode 0.050, render 0.086, particles 0.007.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 0.89 CPU cores (WindowServer -daemon 0.27, Codex (Aperitif Renderer) 0.12, fseventsd 0.05); GPU 16 % busy before the launch; CPU reference 32 % slow; other processes used 1.34 CPU cores (WindowServer -daemon 0.29, Codex (Aperitif Renderer) 0.17, Cursor Helper (Renderer) 0.11))
## glass:count=1 @ 1920x1080

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.089 | – | 0.000 | 0.002 | 0.087 | 0.031 | 0.025 | 7944.7 | – | 1.60 | – | 1.60 | 16.7 | 0 | n/a | n/a | n/a | n/a | 5 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.019, encode 0.051, render 0.080.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 0.78 CPU cores (WindowServer -daemon 0.27, Codex (Aperitif Renderer) 0.05, Codex (Aperitif) 0.04); GPU 15 % busy before the launch; CPU reference 22 % slow; other processes used 0.78 CPU cores (WindowServer -daemon 0.25, fseventsd 0.05, Codex (Aperitif) 0.05))
## glass:count=1 @ 2560x1664

| engine | engine CPU ms | × | update ms | sync ms | render ms | uncapped CPU ms | uncapped CPU excl. API ms | uncapped fps | × | GPU busy ms | × | GPU span ms | p99 ms | dropped | alloc B/frame | retained | GCs | JS heap | draws | shot corr |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 0.089 | – | 0.001 | 0.002 | 0.088 | 0.041 | 0.033 | 6273.6 | – | 2.62 | – | 2.62 | 16.7 | 0 | n/a | n/a | n/a | n/a | 5 | ref |

Zorza's own CPU split (engine stats, mean ms, capped run): frame 0.018, encode 0.050, render 0.077.

- zorza **DIRTY** (no clean launch; these figures were measured while: other processes used 0.78 CPU cores (WindowServer -daemon 0.28, Codex (Aperitif) 0.04, Codex (Aperitif Renderer) 0.04); CPU reference 32 % slow; other processes used 0.95 CPU cores (WindowServer -daemon 0.24, Codex (Aperitif Renderer) 0.2, Codex (Aperitif) 0.06); GPU 12 % busy before the launch)
## WebGPU resource census

| Scene | Size | Engine | GPU bytes | Buffers | Textures | Passes | Draws | Bundles executed | Upload bytes in frame |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| static10k | 1920x1080 | zorza | 103.8 MiB | 19 | 17 | 2 | 479 | 87 | 3.7 KiB |
| static10k | 2560x1664 | zorza | 178.9 MiB | 19 | 17 | 2 | 448 | 81 | 3.7 KiB |
| particles | 1920x1080 | zorza | 92.9 MiB | 25 | 16 | 4 | 25 | 2 | 3.7 KiB |
| particles | 2560x1664 | zorza | 187.5 MiB | 25 | 16 | 4 | 25 | 2 | 3.7 KiB |
| glass:count=1 | 1920x1080 | zorza | 82.1 MiB | 19 | 15 | 3 | 6 | 1 | 3.7 KiB |
| glass:count=1 | 2560x1664 | zorza | 168.3 MiB | 19 | 15 | 3 | 6 | 1 | 3.7 KiB |

Cold loads use a local server with no network shaping or HTTP cache.

## load @ 1920x1080

| Engine | Assets | Samples | First frame ms | × | Module ms | Fetched ms | Parsed ms | Uploaded ms | First submit ms | Peak JS heap (sampled) | Heap after load |
|---|---|---:|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 36.6 MiB | 1 | 432 | – | 57 | 299 | 300 | 388 | 391 | 89.1 MiB | 2.8 MiB |

## load @ 2560x1664

| Engine | Assets | Samples | First frame ms | × | Module ms | Fetched ms | Parsed ms | Uploaded ms | First submit ms | Peak JS heap (sampled) | Heap after load |
|---|---|---:|---|---|---|---|---|---|---|---|---|
| zorza **DIRTY** | 36.6 MiB | 1 | 462 | – | 72 | 319 | 319 | 411 | 413 | 85.7 MiB | 2.8 MiB |

## Screenshots

- static10k|1920x1080|zorza: `bench/.shots/release-050-final-smoke/static10k-1920x1080-zorza.png` (mean luma 71.09, lit 59.5 %)
- static10k|2560x1664|zorza: `bench/.shots/release-050-final-smoke/static10k-2560x1664-zorza.png` (mean luma 71.14, lit 59.9 %)
- particles|1920x1080|zorza: `bench/.shots/release-050-final-smoke/particles-1920x1080-zorza.png` (mean luma 18.18, lit 22.9 %)
- particles|2560x1664|zorza: `bench/.shots/release-050-final-smoke/particles-2560x1664-zorza.png` (mean luma 20.16, lit 26.3 %)
- glass:count=1|1920x1080|zorza: `bench/.shots/release-050-final-smoke/glass_count_1-1920x1080-zorza.png` (mean luma 95.35, lit 100.0 %)
- glass:count=1|2560x1664|zorza: `bench/.shots/release-050-final-smoke/glass_count_1-2560x1664-zorza.png` (mean luma 103.37, lit 100.0 %)
- load|1920x1080|zorza: `bench/.shots/release-050-final-smoke/load-1920x1080-zorza-rep0.png` (mean luma 17.05, lit 13.3 %)
- load|2560x1664|zorza: `bench/.shots/release-050-final-smoke/load-2560x1664-zorza-rep0.png` (mean luma 18.69, lit 15.3 %)

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/raw/release-050-final-smoke/`.

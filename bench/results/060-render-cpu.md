# 0.6.0 render CPU on WebGPU: standings, the static10k regression, and open items

Engine CPU per frame for Zorza.js against three.js, Babylon.js and PlayCanvas, and against the pinned v0.5.2 baseline, on the Linux GPU host.

## Setup

- Host: the milestone 1 Linux host ([060-m1-baseline-h3.md](060-m1-baseline-h3.md)): AMD Ryzen 9 9900X, AMD Radeon R9700 on RADV, Chrome 158.0.8127.107, a private Xvfb per launch.
- Commits:
  - standings: dev `2de6bbd` (heap-1) for static10k, instances100k, skinned200 and lights500, and dev `2892637` for sway;
  - the regression work: dev `34d8be3` (heap-4).
- v0.5.2 is the `v052` row (`--zorza-tree`).
- Bench settings: 1920×1080, `--strict`, capped (60 Hz) and uncapped launches, 3 repetitions unless noted.
- Engine CPU is sync plus render time per frame, as the bench defines it. "Without API" subtracts the time spent synchronously in `getCurrentTexture` and `queue.submit`.
- Ratios are paired: competitor ÷ Zorza.js per repetition, then the median. Above 1 means Zorza.js is faster.
- `zorza:taa=1` is the Zorza row with `PostSettings.taa` on.
- Capped p99 frame intervals are 16.67 ms for every row: every engine holds 60 Hz in every scene measured.

## Standings, WebGPU

Engine CPU in ms (capped / uncapped). The ratio column is the fastest competitor's capped ratio.

| Scene | Zorza.js | v0.5.2 | three.js | Babylon.js | PlayCanvas | Fastest competitor |
|---|---|---|---|---|---|---|
| static10k | 0.109 / 0.040 | 0.108 / 0.033 | 1.777 / 1.268 | 3.187 / 2.759 | 1.043 / 0.439 | PlayCanvas, 9.6× |
| instances100k | 1.601 / 1.555 | 1.556 / 1.522 | 2.396 / 2.391 | 2.425 / 2.411 | 2.743 / 2.768 | three.js, 1.50× |
| skinned200 | 0.494 / 0.357 | 0.501 / 0.344 | 3.069 / 2.907 | 3.913 / 3.654 | 2.472 / 2.485 | PlayCanvas, 5.0× |
| lights500 | 0.338 / 0.203 | 0.312 / 0.275 | 0.684 / 0.451 | 0.814 / 0.463 | 1.147 / 0.848 | three.js, 2.0× |
| sway | 0.165 / 0.318 | – | 1.064 / 0.625 | 2.633 / 2.058 | – | three.js, 6.5× |
| sway:shadows=0 | 0.121 / 0.066 | – | 0.440 / 0.193 | 0.604 / 0.333 | – | three.js, 3.6× |

- Zorza.js has the lowest engine CPU on every scene measured, capped and uncapped.
- sway's uncapped CPU is mostly waiting in the WebGPU API: 0.054 ms of its 0.318 ms is outside `getCurrentTexture` and `queue.submit`.
- Not measured:
  - `shadows`, `post` and `particles100k`: their batches were stopped for the 0.6.0 freeze;
  - WebGL 2: the host's Xvfb only offers ANGLE on llvmpipe, which the bench refuses as a software renderer;
  - the Apple M5: the Mac's GPU slots were busy for longer than the 15-minute limit.

### Temporal antialiasing

Engine CPU with `post.taa` on, against off on the same commit:

| Scene | Capped | Uncapped |
|---|---|---|
| static10k | 0.109 → 0.158 ms | 0.040 → 0.051 ms |
| instances100k | 1.601 → 1.622 ms | 1.555 → 1.611 ms |
| sway:shadows=0 | 0.121 → 0.164 ms | 0.066 → 0.101 ms |

TAA on also sends every frame the HDR way (no direct-to-canvas path), so these rows include that change.

On `sway`, the `zorza:taa=1` row fails the bench's render proof: frame 180, rendered again after the windows, differs from the first render (correlation 0.998, MAD about 3). A temporal resolve depends on the frames before it, so re-rendering one frame out of order cannot match. The proof needs a history reset (`engine.cut()`) before the re-render for TAA rows, a harness change not made here.

## static10k: the 0.6 uncapped regression and its fix

With 3 repetitions, static10k uncapped engine CPU read 0.040 ms on dev against 0.033 ms for v0.5.2, about 20% more. Capped engine CPU, the metric the performance gate reads, tied (0.109 against 0.108 ms).

### Cause

A bisect over the 0.6 frame-path commits measured static10k uncapped, 4 paired repetitions per commit. Engine CPU without API time:

| Commit | µs |
|---|---|
| `2883726` | 33.2 |
| `8ed94ed` | 41.5 |
| `5ccb397` | 33.4 |

- `8ed94ed` draws opaque static chunks nearest first, which saves about 15% of the GPU frame on RDNA 4. To do it, it re-sorted all 676 chunks of the scene by distance every frame, then culled them in that order.
- Culling in distance order costs more than the sort itself: neighbouring entries are no longer neighbours on the ground, so the plane tests' branches stop predicting.
- `5ccb397`, the direct-to-canvas path, removed about 7 µs elsewhere and hid most of the cost.

### Fix

Patch `cpu-1`, on dev `7e6f0ab`:

- The cull runs in index order again, as in v0.5.2.
- Only the chunks that passed are ordered near-first. The chunks the last frame drew keep its order, the newly visible ones follow, and an insertion sort by this frame's distances finishes.
- Under a moving camera the list is nearly sorted, so the work is linear in the visible count (about 43 in static10k).
- Each camera view keeps its own order.
- The GPU still receives the chunks exactly nearest first, every frame.

6 paired repetitions on dev `34d8be3`:

| | Dev | With the fix | v0.5.2 |
|---|---|---|---|
| static10k uncapped CPU | 40.2 µs | 33.0 µs | 33.0 µs |
| without API | 33.1 µs | 26.6 µs | 25.7 µs |
| GPU busy | 0.197 ms | 0.198 ms | 0.336 ms |
| uncapped frame | 0.124 ms | 0.117 ms | 0.126 ms |
| capped CPU | 113 µs | 107 µs | 112 µs |

Paired, the fix is 0.836 of dev on uncapped CPU. GPU time is unchanged, so `8ed94ed`'s GPU saving holds. Viewer shots are identical to dev (0 px), as the order of what is drawn is the same.

## Open item: lights500, capped

- The capped engine CPU medians read Zorza.js 0.338 ms against v0.5.2 0.312 ms (+8%). Paired per repetition, the median ratio is 1.018, with Zorza.js lower in 1 of 3.
- Uncapped, Zorza.js is faster than v0.5.2: 0.203 against 0.275 ms, lower in 3 of 3.
- lights500 is not among the gated scenes, so no A/A margin is calibrated for it. Two repetitions of an A/A control (v0.5.2 against itself) read 0.344 and 0.354 ms, 3% apart.
- The bisect over `7b9ada6`, `3bad746`, `7aab43e` and dev was stopped for the freeze after one repetition.
- Both candidate commits change GPU work, not per-frame JS: `7b9ada6` (the wave-uniform flat light walk) and `3bad746` (frame-set specialisation).
- Next step: the same bisect with 6 repetitions, then a CPU profile of the frame if a step shows.

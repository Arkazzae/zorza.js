# Conservative occupancy bricks for the base cloud workload

The experiment pins both WebGPU renderer trees to the revision in `revision` and applies `trial.patch` to the candidate. The workload is the existing medium-tier 52³ R8 cloud, opaque terrain and building, unchanged camera, depth stop and 40-sample lattice at 1920 × 1080 and 2560 × 1664. The matched comparator is the existing slice stack at the existing RGB/density/silhouette tolerance. Timed runs report the 24-frame GPU busy median for the full frame. Per-pass traces record the first valid sampled frame in each launch. The hardware is h3, Ryzen 9 9900X, Radeon AI Pro R9700 (RDNA 4, RADV), Linux 6.8.0-142-generic and Chrome 158.0.8127.107.

The measured revision, a revision that is no longer in this branch's history, had complete tree `84e7ffc9f558cabffaa442e858de88303bd1b690`. Its clean-history equivalent is `07e7f046e690b33d7061aa61c2e3838aaf5e73c2`, complete tree `d95bd176f733b16786986f2030450d7232074d92`. Both have identical `src` (`3408d650e19173fcf29254ff297df81c0f87897d`), `shaders` (`309c457d2f6eb588c2502d9611e59ef9a19bfcc2`), `bench/harness` (`bc8ef910cfa866d2a278af6d0d588773c5a6510d`) and `examples/lifecycle` (`8f134241ef0982a09fbcbf804f5b5a9a8da22457`) trees. The generic volume page, field, timing, extensions, load and runner sources, browser launcher and build sources, and the density test are also byte-identical. The browser data below retains the original measured revision.

## Sparsity before implementation

`profile.mjs` uses the real density generator. It samples every second pixel along both axes of the half-resolution orthographic viewport, applies the analytical opaque-building mask and evaluates the existing jittered 40-sample lattice. A sample is classified as certainly zero when all eight trilinear neighbors are zero. Brick counts include every texel in the brick and a one-texel halo on each edge. This is a conservative CPU estimate of the GPU fixture because it substitutes analytical depth clipping for rasterized depth. The nonzero support touches all six faces, so a global occupied AABB leaves the cloud bounds unchanged.

| Size | Profiled rays | Samples | Certainly zero | Covered by empty 4³ bricks | Empty 8³ | Empty 13³ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 | 84,456 | 3,378,240 | 14.30% | 2.54% | 0.59% | 0.00% |
| 2560 × 1664 | 181,760 | 7,270,400 | 10.34% | 1.56% | 0.33% | 0.00% |

26,631 of 140,608 raw voxels are zero (18.94%). The conservative grid has 56 empty bricks out of 2,197 at 4³, seven out of 343 at 8³ and zero out of 64 at 13³. Four-texel bricks already leave a narrow savings budget at both viewport sizes. The percentages above describe the benchmark's orthographic rays. The trial's eligibility and traversal have no camera-axis restriction.

## Scratch implementation and constraints

The 4³ candidate packs one occupancy header and one 32-bit flag per brick. Each occupied/empty lookup includes the trilinear halo. Traversal in box coordinates computes the first brick face in the ray direction, then verifies that the final proposed skipped sample lands in the same brick. Intermediate samples remain in that box because the original sample positions are monotonic along each axis. A failed check advances one sample. The march never shifts the jitter, changes the step count, shortens the original geometric entry or exit, changes opacity cutoff, or changes the depth compositor and temporal history. The same geometry handles rotated or translated boxes, perspective and orthographic rays. Scrolled detail cannot create density where the base R8 sample is zero.

The candidate builds the buffer only for an initialized, initially emissive grid that fits the WebGPU buffer binding and device limits. A solid scan and live paths use a shared 16-byte disabled buffer per volume scene. This scratch implementation only accelerates the already-existing emissive integral on WebGPU. The general transport path keeps its original integration. It imposes no extra binding or resource allocation on a scene with no volume. The cloud buffer is 8,792 mapped bytes, including its 4-byte header. Initial flag preparation includes allocation and the CPU density scan. Each brick stops scanning on its first nonzero texel. At worst a 4³ brick inspects up to 216 texels with the halo, with edge loops clipped to the grid. The candidate uses the existing resource ledger to count mapped bytes as GPU buffer memory.

The first successful whole or validated padded region density write clears the occupancy header once with a 4-byte queue upload. Further writes use the original density path and do not scan, rebuild, or upload occupancy. Invalid bounds stay disabled for that scene. This policy keeps partial, strided and live-grid behavior safe and deliberately tests no dynamic acceleration. `study-fixture.patch` supplies the isolated tests of rotated/scrolled detail, temporal history, initial partial and full-write invalidation, subsequent partial/full upload timings, and exact stock output.

## Dynamic writes and disabled rendering

The scratch browser fixture checked the odd 9 × 7 × 11 grid with a nonzero edge texel, orthographic rendering, a rotated and translated box viewed in perspective, animated detail offsets, and three verified TAA history frames. All eight corresponding RGBA hashes were exact. The no-volume control matched 483,112 buffer bytes and 1,290,241 target bytes. The initialized study grid held 76 additional GPU buffer bytes in the trial, retained until scene destruction even after the occupancy header was invalidated. Both builds passed the three existing volume density tests. Both browser fixtures reported zero GPU errors and late compiles.

| CPU enqueue window | Operations | R8 bytes each engine, total | Extra trial header bytes, total | Baseline / trial CPU ms |
| --- | ---: | ---: | ---: | ---: |
| First padded partial | 1 | 18 | 4 | below tick / 0.1 |
| Further padded partial writes | 128 | 2,304 | 0 | 0.2 / 0.3 |
| Full writes after a partial invalidated occupancy | 128 | 88,704 | 0 | 0.2 / 0.2 |
| First full write to a separately initialized field | 1 | 693 | 4 | below tick / below tick |
| Further full writes after the first full write | 128 | 88,704 | 0 | 0.2 / 0.3 |

These are single synthetic CPU batches at approximately 0.1 ms clock resolution. The measurement ends when the WebGPU calls return and does not time GPU execution of the writes. The header counts come from the scratch queue probe and preserve the R8 byte counters reported by the existing density API. All further writes added zero occupancy bytes. The first-pass experiment did not seed TAA creation before switching the public flag in the same JavaScript task. A rerun preloads TAA during scene creation and checks the actual history count. The successful results use that fixture.

## Cloud GPU result

| Size | Baseline / trial whole frame, ms | Trial minus baseline in the two pairs, ms | Matched eight slices, ms | Backdrop baseline / trial, ms |
| --- | ---: | ---: | ---: | ---: |
| 1920 × 1080 | 0.25157 / 0.35187 | +0.09962, +0.10098 | 0.23802 | 0.11896 / 0.11934 |
| 2560 × 1664 | 0.52630 / 0.72270 | +0.19754, +0.19526 | 0.50736 | 0.25594 / 0.25564 |

The first pair ran baseline then trial. The second started with the trial. Each pair used separate fresh browser profiles and one shared lock acquisition. Each number in the native column is the median of two 24-frame launch medians. Slices and each backdrop lane have one 24-frame launch per size. The trial regressed both orderings, by 39.9% at 1080p and 37.3% at 1664p using the native medians.

| Size | Forward A | Volume march | Composite | Forward B | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 | 0.05662 / 0.05678 | 0.09882 / 0.19802 | 0.03338 / 0.03302 | 0.02746 / 0.02724 | 0.03512 / 0.03518 |
| 2560 × 1664 | 0.13888 / 0.13976 | 0.18848 / 0.38680 | 0.06706 / 0.06942 | 0.05616 / 0.06040 | 0.06772 / 0.06764 |

Pass cells show baseline / trial milliseconds, taking the median of the single trace per launch. The march increased by roughly 0.10 and 0.20 ms. The occupancy lookups and brick traversal outweighed the limited skipped samples in this cloud. Both disabled backdrops retained exact RGB, target bytes and pass sequences. The native volume outputs also matched decoded RGB, target bytes, all three RMSE measures and pass sequences. No timed or quality launch reported GPU errors or late compiles.

| Size | Native RGB / density / silhouette RMSE, both variants | Matched slice RGB / density / silhouette RMSE |
| --- | ---: | ---: |
| 1920 × 1080 | 0.55712 / 0.39969 / 0.67358 | 0.57925 / 0.73673 / 0.68238 |
| 2560 × 1664 | 0.60576 / 0.72667 / 6.43024 | 0.62213 / 0.75564 / 2.47006 |

Eight slices passed the existing tolerance against both arms at both sizes. All samples were taken with the same scene, density field, depth clipping and quality settings. Native steady-state static cloud density and occupancy uploads were both zero bytes per frame.

## Setup cost and decision

In the four timed native trial launches, the initialized cloud scan and flag preparation took 0.8–1.0 ms in cold Chrome profiles. The scanner read 22,872 density texels per launch and produced 2,198 32-bit words. Its transient CPU flag array and resident GPU buffer were 8,792 bytes each. A browser CPU timer around buffer creation, mapped copy and unmap rounded to zero at approximately 0.1 ms resolution in each launch. That is a bound on the measured CPU submission phase and excludes separate GPU setup time. The memory ledger counted the 8,792 GPU buffer bytes. No additional target bytes were allocated at either resolution.

The experiment rejects this occupancy implementation for M11. It leaves the native renderer unchanged and provides no M5 timing verdict. Both sizes already lose to the matched slice stack before adding these lookups.

## Raw evidence and reproduction

The isolated h3 workspace is `<benchmark-workspace>`. `results/` holds all original browser replies, PNGs, Node logs and the CPU sparsity profile. `h3.json` retains 22 checked browser launches, per-pass traces, the 24-frame windows, image hashes, preparation measurements, both dynamic-write probes and the CPU sparsity profile. The native decoded image comparisons were checked under the h3 bench lock. The study also keeps the earlier history-disabled probe in `results/history-off/`.

| File | SHA-256 |
| --- | --- |
| `h3.json` | `116586ee6e1e98ed6f062c3956d4ffcb24a9f5da2ded042df16ecec67da29d7b` |
| `trial.patch` | `03f4fce74f8abb1eca3198a9dfc533e37e6641d337d264cd80200a13d747bc2f` |
| `study-fixture.patch` | `38a2bca43eb3544aa4098fb51d2380e0a55ff0543d4e5bb33c4fec1e3f7c0d1c` |
| `profile.mjs` | `f1cf436685f97041170e9d66f6c6a44b528fc5b09def444a983f2e9742f0e283` |

For reproduction use two isolated checkouts of the clean equivalent. Apply the trial patch only to the candidate and the fixture patch to both checkouts. Use the existing volume page for the cloud and the isolated fixture for rendering and upload checks. The archived h3 scripts `run.sh`, `pair.sh` and `check.sh` take the checkout names and launch parameters used here. Every build, density test, sparsity profile, browser group and final validation ran on h3 through `flock --close ~/zorza-bench/bench.lock`. Temporary profiles, workspaces and caches were on `/srv/storage`.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-m11-brick-skip/`, including `h3.json`, both patches and `profile.mjs`.

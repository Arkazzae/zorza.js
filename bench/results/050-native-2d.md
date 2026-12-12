# 0.5.0 native 2D qualification

The engine benchmarks ran on the release Mac on December 3, 2026. Apple M5, macOS 27.0, Node 26.13.0 and headless Chrome 158.0.8127.36. The Chrome renderer used the hardware Metal adapter. The benchmarks ran in sequence after the S7 and 3D physics correctness checks released the Mac. The engine revision was a revision that is no longer in this branch's history. These measurements describe this host and these fixtures.

## Physics against Rapier 2D 0.21.0

Both configurations passed the same five quality gates in Node and Chrome. Rapier used four solver iterations, 60 Hz contact frequency for the twelve-crate stack, and a 0.1 m length scale for the 1 cm wall fixture. The stack and CCD exceed the 5 mm error bound with Rapier's default settings. Zorza used its default cap of 32 sweeps, with early exit when impulses converge. Timed runs disable sleep in both engines to keep comparing active work. The separate quality check verifies sleep in the stack. [Command and settings](../physics2d/README.md)

Step times are medians of seven per-run means in milliseconds. Each run warms 180 ticks and times 384 ticks. The ratio is paired by repetition. Ratios above 1 indicate a shorter Zorza step.

| Fixture | Node Zorza | Node Rapier | Node Rapier / Zorza | Chrome Zorza | Chrome Rapier | Chrome Rapier / Zorza |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 12-crate stack | 0.00867 | 0.01340 | 1.55 | 0.00833 | 0.01484 | 1.74 |
| Dense 64-crate pile | 0.10974 | 0.03330 | 0.30 | 0.12109 | 0.03568 | 0.29 |
| 192 sparse sensors | 0.01037 | 0.02554 | 2.43 | 0.01068 | 0.02396 | 2.30 |
| 192 sensors sharing an X interval | 0.00751 | 0.02517 | 3.37 | 0.00781 | 0.02448 | 3.17 |
| 12 thin-wall CCD lanes | 0.00528 | 0.03999 | 7.54 | 0.00677 | 0.04349 | 6.42 |

The dense pile remains open for optimization. A Zorza step took 3.30× as long in Node and 3.39× as long in Chrome by the median step times. Peak overlap after settling was 1.57 mm for Zorza and 4.73 mm for Rapier. The stack slept within the quality window in both engines. The sensors recorded zero event mismatches. Peak CCD wall-distance error was 0.025 mm for Zorza and 4.38 mm for Rapier.

The Node stack ratio ranged from 0.84 to 1.70. Chrome stack ratios ranged from 1.15 to 1.89. The dense pile ratios stayed below 0.36 in every paired run.

### Dense pile profile

The Node CPU profile sampled 26 independent runs of the dense fixture after the same 180-tick warmup. The contact solve accounted for 84% of samples attributed to physics code, and contact detection accounted for 10%. A separately instrumented run hit the 32-sweep cap in all 9,984 sampled pile ticks. It processed an average of 65.3 contact manifolds per tick. The twelve-crate stack averaged 8.0 sweeps, with 1,950 of 9,984 ticks reaching the cap.

The solver exits early after two sweeps in which every impulse correction stays within the velocity tolerance. A correction above the tolerance anywhere in the pile keeps the whole contact set active for another sweep, up to the cap. The profile points to the repeated impulse solve as the main target for reducing pile step time.

### Accelerated convergence in dense supports

The warm-start diagnostic reused cached impulse features for 49,369 of 49,669 contact points in the warmed 64-crate pile. Broad-phase order had 11,338 downward jumps of at least 5 cm among 24,702 neighboring contact pairs. The pile averaged 7.34 dynamic contact islands per tick. Sorting by depth removed those jumps while using the entire sweep budget and increasing overlap at several lower limits. Independent island stopping reduced contact visits from 802,752 to 736,512 in the same 384 ticks.

The candidate, at a revision that is no longer in this branch's history, uses projected over-relaxation with weight 1.6 for normal impulses when a dynamic contact island has at least eight active, two-point supports aligned with gravity and with zero restitution. It preserves warm-start matching and manifold order. The 32-sweep cap, friction solve and convergence tolerance stay the same. In the warmed pile, the solver used 1,564 sweeps over 384 ticks, an average of 4.07, with 17 ticks at the cap. The base used 12,288 sweeps and reached the cap at every tick.

The active pile peaked at 0.50 mm overlap with the default cap, and 2.65 mm at a cap of 10. Screening at six gravity directions and scales, with and without sleep, kept every crate inside the floor bounds and peaked at 1.67 mm overlap. The rotated pile test restores a live snapshot and checks the continuation alongside the source world.

Tests verify that remote supports do not change the impulses of an independent small contact, whether the remote bodies stand alone or form a tower, and that restitution is preserved on the independent contact. The regression detects the global support-count variant.

The repeated gate used the same Apple M5, Node 26.13.0, Chrome 158.0.8127.36, fixture, Rapier 2D 0.21.0 and iteration caps for both engine revisions. Sleep was disabled during timing. Each row has nine paired step-time samples per runtime. A/A shows accepted validation pairs out of five. Times are medians in milliseconds, written as Zorza / Rapier.

| Engine revision and run | Node ms | Node A/A | Node verdict | Chrome ms | Chrome A/A | Chrome verdict |
| --- | ---: | ---: | --- | ---: | ---: | --- |
| `2f74b43` baseline | 0.11974 / 0.03694 | 5/5 | Loss | 0.12995 / 0.03932 | 5/5 | Loss |
| Candidate run 1 | 0.03475 / 0.04092 | 4/5 | Incomplete | 0.03724 / 0.04375 | 4/5 | Incomplete |
| Candidate run 2 | 0.04323 / 0.05692 | 2/5 | Incomplete | 0.03073 / 0.03568 | 5/5 | Win |
| Candidate run 3 | 0.03158 / 0.03584 | 5/5 | Tie | 0.03151 / 0.03698 | 5/5 | Win |
| Candidate run 4 | 0.05295 / 0.06556 | 5/5 | Tie | 0.04870 / 0.05859 | 5/5 | Tie |

Runs 2 and 3 gave Zorza the shorter Chrome step in all nine pairs, with median paired ratios of 1.16 in both runs. The Node median favored Zorza in each run, with two qualified ties and two incomplete controls. Timed overlap was 0.50 mm for the candidate and 4.83 mm for Rapier. All five original fixtures passed the shared quality checks in Node and Chrome on the candidate.

The 900-tick dense horizontal-gravity replay matched in both runtimes. Its digest was `1418821823`. Both runtimes restored snapshots at ticks 300 and 600 and kept the resumed world identical on every following tick. Peak penetration during that continuation was 0.50 mm.

### Other 2D workloads

The two consecutive runs used the same five fixtures and seven repetitions per engine at `2f74b43` and at a revision that is no longer in this branch's history. The table shows Zorza step times in milliseconds, using the median of the seven means. Quality values are the worse of Node and Chrome for each revision. Both engines passed the common limits in both runs. These rows report measured medians.

| Fixture | Quality, previous → candidate | Node ms | Chrome ms |
| --- | --- | ---: | ---: |
| 12-crate stack | Peak overlap 1.241 → 0.343 mm, sleep failures 0 → 0 | 0.01149 → 0.00766 | 0.01224 → 0.01224 |
| 192 sparse sensors | Sensor mismatches 0 → 0 | 0.01324 → 0.01211 | 0.01198 → 0.01406 |
| 192 sensors sharing an X interval | Sensor mismatches 0 → 0 | 0.01006 → 0.00910 | 0.00859 → 0.00990 |
| 12 thin-wall CCD lanes | Peak wall-distance error 0.025 → 0.025 mm | 0.00779 → 0.00705 | 0.00833 → 0.00833 |

The observed Chrome median increased on both sensor scenes. The measured Node median decreased on both. Both sensor fixtures recorded zero event mismatches in both runtimes.

## Renderer against Canvas2D

All five fixtures matched pixel for pixel in every launch. The atlas fixtures used one Zorza draw at both batch sizes. The timings are medians of five independent Chrome launches per mode. CPU paint includes the work in the browser API call. The WebGPU pass column comes from a separate timestamp launch, with the pass median reported in milliseconds. Capped p99 frame intervals were 16.8 ms across the table. [Fixture and measurement details](../render2d/README.md)

| Fixture | Canvas2D CPU ms | Zorza CPU ms | Zorza region CPU ms | Zorza A/A maximum ms | Zorza GPU pass ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 448 × 252 surface | 0.058 | 0.201 | — | 0.081 | 0.066 |
| 896 × 504 surface | 0.115 | 1.083 | — | 0.679 | 0.066 |
| 896 × 504 surface with a moving patch | 0.042 | 1.026 | 0.158 | 0.636 | 0.066 |
| 1,000 animated atlas sprites | 0.775 | 0.342 | — | 0.297 | 0.066 |
| 10,000 animated atlas sprites | 2.083 | 1.869 | — | 0.582 | 0.262 |

Canvas2D used less CPU time for the pixel-surface fixtures. The 1,000-sprite fixture used less CPU time in Zorza. The 10,000-sprite difference is smaller than the maximum variation between identical Zorza launches. For the patch, `writeTextureRegion` cut submitted texture data over the 72 measured frames from 86,704,128 to 239,616 bytes. The separately measured median render pass stayed at 0.066 ms with either upload path.

## Packaged Demo pilot

The `codex/demo-zorza-2d` pilot uses the compiled `zorzajs@0.5.0-dev` package. Three paired Chrome launches of the 448 × 252 volcano fixture reached tick 96 and state hash `4039481430`. The board pixels matched in all six launches. A separate pair also matched the minimap hash `3895194223`. The test advances a fixed tick on each frame and measures the volcano board and minimap. The local Stellarr voice simulator tested the application shell and shared room separately.

| Metric | Canvas2D ms | WebGPU ms |
| --- | ---: | ---: |
| Simulation, mean per frame | 5.399 | 5.389 |
| Pixel generation, mean per frame | 1.408 | 1.400 |
| Paint, mean per frame | 0.013 | 0.164 |
| Minimap update, mean when refreshed | 0.017 | 0.050 |
| First draw after fixture creation | 32.9 | 43.3 |
| PNG capture | 11.4 | 10.7 |
| Capped frame interval, p99 | 16.8 | 16.8 |

A WebGPU host and a Canvas2D guest in the local Stellarr host had the same paused tick and state hash after the guest's edit. Standalone app fixtures also checked all seven inspection views, a different-sized save, PNG export and fallback on device loss. Canvas2D stays the activity default. The pilot opts into WebGPU via its local package build.

## Release checks

The 900-tick physics replay and the continuations from snapshots agreed in Node and Chrome. The final stream digest was `3350023366`, with 183 events and 201 CCD hits. The 3D materials viewer matched the pre-2D `e45b3ca` frame pixel for pixel at 640 × 360. Zorza passed 1,150 tests, with 3 skipped, and all 19 tarball checks. Architecture and TypeScript checks passed. Demo passed 368 tests and its TypeScript checks.

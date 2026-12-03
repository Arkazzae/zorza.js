# 0.5.0 native 2D qualification

The engine benchmarks ran on the release Mac on December 3, 2026. Apple M5, macOS 27.0, Node 26.13.0 and headless Chrome 158.0.8127.36. The Chrome renderer used the hardware Metal adapter. The benchmarks ran in sequence after the S7 and 3D physics correctness checks released the Mac. The engine revision was `d2637fe`. These measurements describe this host and these fixtures.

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

## Packaged Pyre pilot

The `codex/pyre-zorza-2d` pilot uses the compiled `zorzajs@0.5.0-dev` package. Three paired Chrome launches of the 448 × 252 volcano fixture reached tick 96 and state hash `4039481430`. The board pixels matched in all six launches. A separate pair also matched the minimap hash `3895194223`. The test advances a fixed tick on each frame and measures the volcano board and minimap. The local Stellarr voice simulator tested the application shell and shared room separately.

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

The 900-tick physics replay and the continuations from snapshots agreed in Node and Chrome. The final stream digest was `3350023366`, with 183 events and 201 CCD hits. The 3D materials viewer matched the pre-2D `e45b3ca` frame pixel for pixel at 640 × 360. Zorza passed 1,150 tests, with 3 skipped, and all 19 tarball checks. Architecture and TypeScript checks passed. Pyre passed 368 tests and its TypeScript checks.

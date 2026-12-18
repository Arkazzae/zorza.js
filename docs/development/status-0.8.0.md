# 0.8.0 implementation and checks

[Release notes](release-notes-0.8.0.md) · [Migration from 0.7.2](../guides/migrating-to-0.8.0.md) · [Release plan](plan-0.8.0.md) · [Previous checks](status-0.7.2.md)

**18 December 2026.** The package version changed to `0.8.0` at `710e84ff`. Each result below names its revision. The short comparison started on `903dd494`, the same engine source as `710e84ff`. The GI and light measurements below cover the subsequent changes to the engine. The follow-up at `d268a831` includes the scene lifecycle, light grid, material and animation fixes. The only subsequent changes to engine code are in the 3D joint solver at `da5cf6f0`. The version change affects the package metadata and the error links in production.

The primary Linux x64 host ran Node 26.13.0 and Chrome 158.0.8127.107 on a Ryzen 9 9900X and a Radeon AI Pro R9700 with RADV. Chrome ran on Xvfb with Vulkan. WebGL 2 used ANGLE. Phone browsers and Safari remain untested.

## Source and installation

| Check | Revision | Result |
| --- | --- | --- |
| Full Node suite with the skinned Fox pack | `da5cf6f0` | 554 files, 4,112 tests. 4,106 passed, 6 skipped, 0 failed. |
| Scene lifetime with `--expose-gc` | `da5cf6f0` | All six skipped cases passed. They cover TAA, released views and scene-owned views on both backends. |
| TypeScript and architecture | `da5cf6f0` | Both project configurations and cluster LOD passed. The import check found 0 violations, 2 recorded exceptions and 0 pending lazy modules. |
| Package | `da5cf6f0` | 57/57 checks passed. TypeScript 5.7.2, 5.9.3, 6.0.3 and 7.0.2 consumed the package with bundler and NodeNext resolution. |
| Standalone ZIP | `da5cf6f0` | The extracted demo, public exports, CPU physics and TypeScript declarations passed. |
| Installed `loadGlb` in Chrome | `a48937e1` | Vite build and dev each sent one worker build. The esbuild page loaded the same mesh on the main thread and reported the worker module failure once. |
| API migration | `8ab960a3` | Every name in the [0.7.2 inventory](../../test/docs/migrating-to-0.8.0.names.tsv) has a migration entry across the 13 modules. |
| Offline shader validation | `d268a831` | Naga 28.0.0 validated 26 WGSL modules. glslang 15.1.0 compiled and linked 28 GLSL ES programs. |
| Physics replays | `da5cf6f0` | Node matched the committed hashes of 17 scenes. Chrome 158 and Firefox 161.0.1 each matched all 539 Node digests. |
| First picture | `80e1a526` | All 46 cold loads of 23 pages across the two backends showed a picture after the first canvas submission. |
| DOM labels | `d268a831` | All six [placement checks](../../examples/labels-check/main.ts) passed on each backend. |

### Scene objects and animation

At `1fc21369`, [view lists](../../test/anim/model-anim.test.ts) advance a clip once per frame across two cameras. [Physics followers](../../test/scene/instance.test.ts) use the body pose from the game update before their children move. Removing a parent releases its child model's player in the same frame. All three tests failed on `127fa643`. The focused run passed 59 tests after the fix. Removing each of [20 checks](../../test/scene/instance-mutate.sh) made the corresponding test fail.

Nine alternating pairs in minified Node code compared 10,000 full pose writes against `setTransform` in 0.7.2. With three interleaved meshes the object API took 73.77 ns per write against 45.31 ns. The median paired increase was 28.50 ns. With one mesh the `addMany` block took 19.04 ns against 46.32 ns. The test measured writing and marking the changes on a fake WebGPU device. It compared all eight components after each repetition and excluded rendering and verification from the timer.

At `d268a831`, changing the local positions of 10,000 children cost 24.49 ns per child against 24.35 ns in 0.7.2. The median paired increase was 0.13 ns. A second test moved the parents and resolved all 10,000 children. With one child per parent the cost rose from 32.59 to 43.45 ns per child. Eight of nine pairs exceeded the target of 10 ns extra per child. With ten or 100 children per parent the paired increases were 0.97 and 0.18 ns. Each comparison used nine alternating pairs. These tests exclude rendering.

At `da5cf6f0` all 64 physics mutations and 20 scene mutations triggered failures in the corresponding tests. Separate [regression tests](../../test/physics/controller-contact.test.ts) cover pending ticks after a contact listener throws and delivery of `contactEnd` when a listener removes a character. The playback tests also cover cancellation of a reversal at a held endpoint. It must leave the clip still and send no duplicate end event.

Five [label regressions](../../test/ui/labels.test.ts) passed after `1f186f75`. A texture-only frame drops labels of removed objects. A camera shared by a canvas and a texture uses the canvas projection for labels. When WebGL 2 clamps the drawing buffer, the conversion to CSS pixels uses the actual buffer size.

At `992de180`, writing two distant single poses in a block of 10,000 submitted 64 bytes of transforms. The separate draw order still used 40,000 bytes. Recording the last bulk pose lets the shadow pass detect an object returning to its earlier position. These checks used a fake WebGPU device.

### Joint limits and step time

At `da5cf6f0`, [hinges and cones](../../src/physics/joints.ts) reuse their limit angles across velocity passes while the poses stay fixed. Each loop refreshes the angles on its first pass. The [rotation test](../../test/physics/joints.test.ts) caught stale angles in each of three controls, one for each contact mode. The solver reuses three existing scratch values per joint. The snapshot layout stays the same.

In the 440-body ragdoll scene, all 5,400 step hashes across six seeds matched `d268a831`. Snapshots taken every 100 steps matched byte for byte in all 54 comparisons. The [median peak anchor gap](plan-0.8.0.md#8-ragdoll-anchors-with-cone-limits) remains 6.061 mm. The target is 2.275 mm.

In a first timing run, three processes each ran three alternating pairs with seed 1. Mean step time fell in all nine pairs. The median paired reduction was 17.8% for the mean and 17.5% for the 95th percentile. The 20-link chain improved in only five pairs.

A second run used fresh processes for nine alternating pairs across six seeds. All nine ragdoll pairs kept the same checks and final hashes. Mean step time fell in every pair. The median paired reduction was 15.2% for the mean and 14.9% for the 95th percentile. The 20-link chain improved in six pairs with a median reduction of 0.8%. These timings cover the physics step alone.

All five 2D scenes at `d268a831` matched 0.7.2 over 720 steps each. The comparison covered poses and counts of sensor entries, exits and dropped events. With sleep disabled, the dense pile took 36.45 µs per step against 43.31 µs in 0.7.2. The 95th percentile fell from 164.14 to 107.17 µs. These are medians of nine runs, each measuring the mean and 95th percentile over steps 181 through 564.

### Loading

The encoder pool drains its last replies and cleans up workers if startup fails partway through. The GLB probe now terminates a worker that fails to answer even when the response body is still open. In 2D, tiled and nine-slice panels preserve opacity. Sprite blocks keep the requested position, rotation and scale when the game edits one member. The WebGL renderer also clears per-mode variant tables on shutdown.

At `c506e544`, nine pairs compared 10,000 sprite writes with 0.7.2 in minified Node code on a fake WebGL 2 context. The median fell from 28.01 to 25.00 ns per write with one texture and from 28.04 to 24.67 ns with two textures. The largest difference between the two controls was 0.39 ns. The test excludes drawing.

## GPU coverage

The Radeon ran the full [GPU manifest](../../tools/gpu-pass-cases.ts) at `8ab960a3`, `c506e544` and `d268a831`. Each run requested 300 frames per combination. All three revisions passed 172 of the 176 combinations across 99 cases, with the same four failures. The reports recorded no GPU errors. All 24 runs reporting late compilations at `d268a831` recorded zero.

| Backend | Passed | Total | Failed |
| --- | ---: | ---: | --- |
| WebGPU | 82 | 84 | Native ASTC and ETC2 |
| WebGL 2 | 80 | 82 | Native ASTC and ETC2 |
| Automatic selection | 10 | 10 | None |

At `da5cf6f0` the Radeon repeated the platformer room and streamed door tests for 300 frames on each backend. Both passed 15/15 room checks and 6/6 streaming checks.

The adapter lacks native ASTC and ETC2 support in both backends. BC and the fallback cases passed in both.

A second Linux host ran a subset at `8ab960a3` on a GeForce RTX 3060 with driver 580.82.09 and Chromium 156.0.8078.149. WebGL 2 passed 11 of 13 runs and WebGPU passed 12 of 14. Only native ASTC and ETC2 failed. The subset covered 2D rendering and data, materials, clearcoat, views, resizing, labels, TAA, texture formats and GI workers. It also checked the WebGPU startup probe.

In headless Chromium on the RTX, the [independent WebGPU check](../../examples/webgpu-readback-check/main.ts) copied the expected pixel from GPU memory but read a transparent pixel from the canvas. Running Chromium on Xvfb with the NVIDIA Vulkan driver restored the canvas readback. The WebGPU 2D page then passed all 14 checks, including the three that had failed in headless mode.

An earlier run at `903dd494` found four more failures on the check pages. At `4f2b7d7a`, all six runs of `views-check`, `taa-check` and `canvas-size-check` passed on WebGPU and WebGL 2. The count comparisons preload the same background effects before counting pipelines. The resize check reads 20 centre pixels before presentation and watches for canvas size writes between draws. Both backends passed all 31 resize checks at pixel ratios 1 and 2.

In a negative control the page wrote the same width back to the canvas after every draw. Both backends caught all 20 clears. At `d0ead077`, the manifest gained two runs for DOM label placement. Both passed.

The Apple M5 check covered only `8ab960a3`. Chrome 159.0.8154.108 ran the four missing cases using the same build and texture inputs as the Radeon. At 300 frames per case, native ASTC and ETC2 passed on WebGPU and WebGL 2 with no fallback and zero GPU errors. Together the two devices covered all 176 combinations at that revision.

The manifest also reports pending diagnostics. These include known TAA trails, probes still queued during GI updates and the old screen-space reflection checks for an API removed in 0.7.0. The automatic audio run skipped three checks.

### Glass texture coordinates

The [glass test](../../examples/stretch-glass-check/main.ts) moves the primary UV between black and white while the secondary UV samples white. Before `5754bb96`, WebGL 2 used the primary UV for both transmission and thickness. It passed 32 of 34 checks. With each map using its own selected UV, both backends passed all 34. The centre red channel stayed at 239 for transmission and 54 for thickness on both.

### Double-sided normal maps

The [same page](../../examples/stretch-glass-check/main.ts) now checks both faces of a panel lit from the side. With identical UV0 and UV1 coordinates, moving the normal map between them should preserve the lighting. At `ed3059de`, both backends passed 36 of 37 checks. On the back face the red channel averaged 108 across the central 5 × 5 pixels with UV1 and 233 with UV0.

At `6832b66b`, both shaders reverse the tangent frame for the back face after reconstructing it from the UV gradients. UV1 then gave 233 with the original coordinates and 108 with U mirrored, matching the two UV0 controls. Both backends passed all 37 checks. They passed them again at `d268a831` alongside 13/13 view checks and 6/6 label checks per backend.

### Browser checks

The [2D image page](../../examples/2d-image-check/main.ts) passed its texture assertions but omitted the backend in its result. Firefox rejected it in CI. At `8f206789` the page reports the backend selected by the engine. Chrome and Firefox then each passed all 16 checks on WebGPU and WebGL 2. At `159fce3b` all eight WebGPU smoke cases passed in Firefox on Linux with Mesa.

## Download size

Vite 8.4.0 with Rolldown 1.3.4 at `da5cf6f0`. The table gives minified bytes and the sum of each file compressed at Brotli quality 9, with chunk hashes and the version in the error link zeroed.

| Workload | WebGPU minified | WebGPU Brotli | WebGL 2 minified | WebGL 2 Brotli |
| --- | ---: | ---: | ---: | ---: |
| 3D start | 331,749 | 110,869 | 205,420 | 74,074 |
| 2D start | 52,745 | 20,759 | 51,237 | 19,772 |
| First frame of `sprite-2d` | 53,192 | 20,918 | 51,680 | 19,928 |

The [approved 2D increase](plan-0.8.0.md#18-a-clearer-api-without-old-names) affects just the WebGL 2 start and the first frame of `sprite-2d`. Each grew by 3,362 minified bytes. The compressed sizes grew by 824 and 830 bytes respectively. The sprite page still takes two import rounds on WebGL 2 and three on WebGPU.

esbuild 0.28.2 loaded 32 files for 3D on WebGPU and 34 on WebGL 2. In 2D it loaded 11 and 8. The 3D counts meet the package limits. Both exceed the ten-file goal.

## Reference images

The [reference suite](../../bench/quality/README.md) ran in two clean checkouts, 0.7.2 at `14809a5f` and the integrated renderer at `80e1a526`. Both used the same assets, Chrome build and hardware. Each build packed 51 models and drew all of them on both backends. The comparison used the 0.7.2 Linux run as its control.

| Backend | Equal RGB hashes | Pixels with any channel change | Largest change out of 255 | Changed verdicts |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 32/51 | 47 | 2 | 0 |
| WebGL 2 | 34/51 | 41 | 1 | 0 |

The [exact comparison](../../bench/quality/qualify-080.ts) reported differences. At most seven pixels changed in any 1280 × 960 image. Seven WebGPU pixels differed by two levels. All other changed pixels differed by at most one level per channel. The suite allows up to two levels between consecutive captures of a stable frame. [Per-model hashes and pixel counts](../../bench/results/080-reference-rgb.csv)

On each backend, 47 models agreed with the two references. The references disagreed on `DispersionTest`, `EnvironmentOrientation` and `EnvironmentSpecular`. Zorza differed on [`PotOfCoalsAnimationPointer`](plan-0.8.0.md#6-the-last-reference-model-that-differs). The same four verdicts appear in the control.

### Replaying the calibration

All 102 Zorza RGB hashes at `d268a831` matched `80e1a526`, `127fa643` and `c506e544` on the same backend. The [calibration replay](../../bench/quality/recalibrate.md) scored the stored measurements at `d268a831` twice with the same tile rules. It kept the historical limits for comparison and separately calculated limits from the differences between three.js and Babylon.js on 12 calibration models in that run.

| Calibration | Mean limit | Local limit | WebGPU agreements | WebGL 2 agreements |
| --- | ---: | ---: | ---: | ---: |
| Historical | 6.1946 | 18.4753 | 47/51 | 47/51 |
| Same run | 6.1644 | 18.4515 | 47/51 | 46/51 |

Only `EnvironmentAndLights` on WebGL 2 changed verdict, from agreement to difference. Outside the two tiles where the references disagreed, the mean error against Babylon.js was 6.1660, between the two limits. The mean error against three.js was 1.80. On WebGPU the corresponding errors were 5.99 and 1.43, below both limits.

## Short checks

The [short comparison](plan-0.8.0.md#11-checks-carried-from-072) uses each checkout’s own engine adapter. With the isolation removed in a test checkout, the 0.7.2 page failed to load a module available only in the candidate. With isolation, both pages drew the test scene.

### Rendering and cold starts

The table shows median ratios of paired times at 1920 × 1080. A ratio above 1 means the candidate took longer. For rendering, the CPU measurement covers synchronising the scene and drawing it. Cold starts measure the time to the first frame in a fresh launch. The spread is the largest absolute departure from 1 between the two 0.7.2 controls. A row warrants investigation when every pair is slower and its median exceeds 1 plus that spread.

| Workload | Backend | Revision | Pairs | Time ratio | Control spread | Slower pairs |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `static10k` | WebGPU | `903dd494` | 3 | 0.962 | 21.2% | 1 |
| `static10k` | WebGL 2 | `903dd494` | 3 | 1.029 | 7.6% | 3 |
| `skinned200` | WebGPU | `903dd494` | 3 | 0.982 | 9.5% | 1 |
| `skinned200` | WebGL 2 | `903dd494` | 3 | 1.063 | 11.3% | 2 |
| `lights500` | WebGL 2 | `903dd494` | 3 | 0.997 | 0.7% | 1 |
| `lights500` | WebGPU | `903dd494` | 3 | 1.247 | 5.6% | 3 |
| `lights500` | WebGPU | `903dd494` | 9 | 1.283 | 10.7% | 9 |
| `lights500` | WebGPU | `8ab960a3` | 9 | 1.070 | 9.7% | 7 |
| Cold start | WebGPU | `903dd494` | 3 | 0.852 | 3.0% | 0 |
| Cold start | WebGL 2 | `903dd494` | 3 | 0.985 | 1.9% | 1 |

The median cold starts were 441 ms against 518 ms on WebGPU and 430 ms against 434 ms on WebGL 2. These short runs support no speed claim.

All nine WebGPU pairs confirmed the higher CPU cost of `lights500`. The [adapter](../../bench/adapters/zorza.ts) moves 500 point lights each frame. In the first pair, synchronisation took 51.0 µs against 4.1 µs. The development build checked light names on every array read. At `8ab960a3` the [name diagnostic](../../src/scene/light-object.ts) runs only when a list lookup misses. The scene, adapter and workload stayed the same. In the new run, seven of the nine pairs still took longer. The median difference of 7.0% fell inside the 9.7% control spread.

At `c506e544` lights share depth boundaries in dense [cluster grids](../../src/render/cluster-grid.ts). The isolated build took 71.94 µs against 95.90 µs before this change for 500 lights, faster in all nine pairs. The largest control deviation was 5.51%. The cell and light lists matched byte for byte over 300 frames, including orthographic projection and overflow. The whole-frame comparison against 0.7.2 flagged 20 of 27 launches for interference. A repeat left eight clean groups. The median time ratio was 0.976 on the CPU and 1.049 for the whole frame. The corresponding control spreads were 11.92% and 9.37%. Both differences fit inside that variation.

### Texture encoding

The [ETC2 and EAC comparison](../../bench/texture/astc-time.ts) used the same inputs and five alternating pairs per profile. All seven outputs matched byte for byte. Each figure is the median CPU time divided by the time for the listed BC encoder on the same input. All rows stayed below 3×.

| Profile | Control format | 0.7.2 | `903dd494` |
| --- | --- | ---: | ---: |
| `leaf256` | BC7 | 2.25 | 2.25 |
| `boombox512` | BC7 | 2.41 | 2.42 |
| `fur512` | BC7 | 2.31 | 2.31 |
| `bbnormal512` | BC5 | 1.67 | 1.66 |
| `furnormal512` | BC5 | 2.86 | 2.84 |
| `leaf128` | BC7 | 2.60 | 2.61 |
| `bump64` | BC5 | 1.66 | 1.65 |

### Memory and lighting

At `903dd494`, three fresh launches of `skinned200` on each backend ran five windows of 300 frames. After garbage collection the median growth from the end of window one to the end of window five was 198.9 kB on WebGPU and 131.5 kB on WebGL 2. Both exceeded the [inspection threshold](../../tools/bench/heap-windows.ts).

Snapshots after frames 300 and 1,500 showed the largest increases in V8 instruction streams, byte arrays and deoptimization data retained by compiled code. Backing storage stayed at 5,312,285 bytes on WebGPU and 5,150,700 bytes on WebGL 2 throughout the diagnostic runs. These captures did not identify a growing engine collection.

The [702-probe GI room](../../bench/gi/pre-tracer.ts) matched `7adbd62d` bit for bit through five changes. At 192 rays per probe the first bake must take at most 1.05× the control time and the warm bake at most 1.00×. The first run exceeded the warm limit. The revised traversal restores the world ray only when it needs another node. The solver skips per-ray mesh lookups for rotations when no mesh is rotated.

| Revision | Quiet pairs | First bake | Warm bake | 90th percentile control variation, first / warm |
| --- | ---: | ---: | ---: | ---: |
| `903dd494` | 26 | 1.0200 | 1.0047 | 8.50% / 5.14% |
| `e653a55e` | 27 | 0.9899 | 0.9710 | 8.83% / 6.16% |

At `e653a55e`, all 13 GPU runs for GI and the combined scene passed at 300 frames. The [moving portal check](../../test/render/capture-confluence.ts) at `903dd494` passed all 238 frames across seven controls and two backends. Visual inspection around the cut showed the portal and its reflection changing from orange to blue together at frame zero. Hiding the portal removed both images.

## Frame allocations

The [stepper](../../test/core/stepper-alloc-probe.ts), [2D effect setters](../../test/2d/effect-setters-alloc-probe.ts) and [GI](../../test/gi/frame-alloc-probe.ts) now use the same [exact heap check](../../test/allocations/exact-heap.ts) as the packed 2D shapes. It checks a single sample after warmup and uses an escaping object to verify that the profiler can see allocations.

At `521b93a6` the five stepper loops, two effect backends and four GI loops (traversal, queries, updates with uploads and worker dispatch) each reported zero sampled bytes under three V8 configurations. The probes ran with default inlining, a bytecode limit of 100 and a cumulative inlining limit of zero. Adding an escaping object to each loop made all 33 combinations fail as expected. The traversal and query controls ran at `6d04b530` and the others at `521b93a6`.

At `2a225757` the [input probe](../../test/input/alloc-probe.ts) warms the full loop for two more batches before measuring. With inlining disabled, V8 compiled `secondTouch` in the third measurement window. A runner that completed only four windows could miss the two consecutive clean windows it needed. With four windows available, the revised test passed on Node 26.13.0 and 26.15.0. It still caught an escaping object every 16 frames under all three inlining configurations.

The [allocation plan](plan-0.8.0.md#14-allocations-the-tests-do-not-see) also calls for this method on every other frame path. Some tests, including [2D piles](../../test/physics2d/alloc.test.ts) and [ambient lighting](../../test/render/ambient-alloc-probe.ts), still use heap growth limits. These results establish zero sampled bytes only for the measured loops.

At `c506e544` a minified WebGL 2 [frame loop](../../examples/gl-frame-alloc/scene.ts) wrote 1,000 positions and rendered on a fake context. The same profiler counted zero bytes over 1,000 frames after warm-up and 3,560 bytes in the positive control. With default inlining the global observer still measured 62 B/frame when the loop computed moving light values in place.

Mixing five array and vector inputs in `LiveVector.copy` initially cost 96 sampled bytes per 1,000 frames. At `d6bd2e56`, ordinary arrays take a separate path. The expanded [copy probe](../../test/scene/live-vector-alloc-probe.ts) then recorded zero sampled bytes under all three inlining configurations. Each positive control recorded allocations.

## What remains experimental

The [release notes](release-notes-0.8.0.md#known-limits) cover the remaining temporal trails, ASTC encoding cost, dense 2D piles and reference differences. The [inertia sweep](plan-0.8.0.md#sphere-diagnostic) also shows where extreme mass distributions lose precision. The development build warns at principal-moment ratios above 10¹².

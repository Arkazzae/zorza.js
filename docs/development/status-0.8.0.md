# 0.8.0 implementation and checks

[Release notes](release-notes-0.8.0.md) · [Migration from 0.7.2](../guides/migrating-to-0.8.0.md) · [Release plan](plan-0.8.0.md) · [Previous checks](status-0.7.2.md)

**18 December 2026.** The package version changed to `0.8.0` at `710e84ff`. Each result below names its revision. The short comparison started on `903dd494`, the same engine source as `710e84ff`. The GI and light measurements below cover the subsequent changes to the engine. The follow-up at `d268a831` includes the scene lifecycle, light grid, material and animation fixes. The 3D joint change landed at `da5cf6f0`. The next review covered scene ownership, animation, lighting, loaders, input, audio, physics and the 2D renderer through `eb9711ad`. At `929a448c`, dense blocks of sprites can rotate on the GPU and texture batches reuse their slots across pose changes. The version change affects the package metadata and the error links in production.

The primary Linux x64 host ran Node 26.13.0 and Chrome 158.0.8127.107 on a Ryzen 9 9900X and a Radeon AI Pro R9700 with RADV. Chrome ran on Xvfb with Vulkan. WebGL 2 used ANGLE. Phone browsers and Safari remain untested.

## Source and installation

| Check | Revision | Result |
| --- | --- | --- |
| Full Node suite with the skinned Fox pack | `d580677c` | 566 files, 4,277 tests. 4,271 passed, 6 skipped, 0 failed. |
| Scene lifetime with `--expose-gc` | `b98bc322` | All six skipped cases passed. They cover TAA, released views and scene-owned views on both backends. |
| TypeScript and architecture | `d580677c` | Both project configurations and cluster LOD passed. The import check found 0 violations, 2 recorded exceptions and 0 pending lazy modules. |
| Package | `d580677c` | 57/57 checks passed, including five guide examples compiled against the installed declarations. TypeScript 5.7.2, 5.9.3, 6.0.3 and 7.0.2 consumed the package with bundler and NodeNext resolution. |
| Standalone ZIP | `b98bc322` | The extracted demo, public exports, CPU physics and TypeScript declarations passed. |
| Installed `loadGlb` in Chrome | `b98bc322` | Vite build and dev each sent one worker build. The esbuild page loaded the same mesh on the main thread and reported the worker module failure once. |
| API migration | `8ab960a3` | Every name in the [0.7.2 inventory](../../test/docs/migrating-to-0.8.0.names.tsv) has a migration entry across the 13 modules. |
| Offline shader validation | `eb9711ad` | Naga 28.0.0 validated 26 WGSL modules. glslang 15.1.0 compiled and linked 31 GLSL ES programs. |
| Physics replays | `eb9711ad` | Node matched the committed hashes of 17 scenes. Chrome 158 and Firefox 161.0.1 each matched all 539 Node digests. |
| First picture | `80e1a526` | All 46 cold loads of 23 pages across the two backends showed a picture after the first canvas submission. |
| DOM labels | `eb9711ad` | All six [placement checks](../../examples/labels-check/main.ts) passed on each backend. |

The combined revision `d580677c` has the same Git tree as the tested `5bf57870`. Only commit titles and parent IDs changed. The installation tests ran on `a9021e3b`, now `b98bc322`. Its package sources match the combined revision. The additional files in the merge cover documentation, measurements and a regression test.

### Scene objects and animation

At `1fc21369`, [view lists](../../test/anim/model-anim.test.ts) advance a clip once per frame across two cameras. [Physics followers](../../test/scene/instance.test.ts) use the body pose from the game update before their children move. Removing a parent releases its child model's player in the same frame. All three tests failed on `127fa643`. The focused run passed 59 tests after the fix. Removing each of [20 checks](../../test/scene/instance-mutate.sh) made the corresponding test fail.

Nine alternating pairs in minified Node code compared 10,000 full pose writes against `setTransform` in 0.7.2. With three interleaved meshes the object API took 73.77 ns per write against 45.31 ns. The median paired increase was 28.50 ns. With one mesh the `addMany` block took 19.04 ns against 46.32 ns. The test measured writing and marking the changes on a fake WebGPU device. It compared all eight components after each repetition and excluded rendering and verification from the timer.

At `d268a831`, changing the local positions of 10,000 children cost 24.49 ns per child against 24.35 ns in 0.7.2. The median paired increase was 0.13 ns. A second test moved the parents and resolved all 10,000 children. With one child per parent the cost rose from 32.59 to 43.45 ns per child. Eight of nine pairs exceeded the target of 10 ns extra per child. With ten or 100 children per parent the paired increases were 0.97 and 0.18 ns. Each comparison used nine alternating pairs. These tests exclude rendering.

At `eb9711ad` all 64 physics mutations and 20 scene mutations triggered failures in the corresponding tests. Separate [regression tests](../../test/physics/controller-contact.test.ts) cover pending ticks after a contact listener throws and delivery of `contactEnd` when a listener removes a character. The playback tests also cover cancellation of a reversal at a held endpoint. It must leave the clip still and send no duplicate end event.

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

## Directional sky lighting

At `e44b7662`, the [diffuse GI producer](../reference/api/gi.md) accepts six linear RGB triplets as an alternative to a constant sky. The [sky checks](../../test/gi/sky.test.ts) cover the six directions, invalid updates and cached rays. The [worker checks](../../test/gi/workers.test.ts) verify that workers receive the same validated values even when a getter changes between reads. All 247 GI and irradiance checks passed on that revision.

The [3D verification record](cluster-gi-0.8.0.md) covers the cluster hierarchy, streaming, lighting proxies and room checks. The [release plan](plan-0.8.0.md#21-cluster-lod-and-diffuse-gi) requires these features and their integration in 0.8.0.

## 2D comparisons with PixiJS

The [paired test](../../tools/bench/pixi-pairs.ts) at `ff7e118b` runs the renderer from `eb9711ad` against PixiJS 8.22.0. Both libraries use minified production code. Nine fresh Chrome launches per backend alternate the starting backend. In each launch, 12 warm-up pairs precede 24 measured pairs. Each sample alternates two poses of 270 sprites, or edits the last digit of one of 100 bitmap labels. Both poses must match in every RGB pixel before timing.

The table reports the median of nine paired ratios of CPU time, PixiJS divided by Zorza. A ratio above 1 favours Zorza. A win requires at least eight of nine launches in the same direction and a median ratio that meets the margin. Otherwise the result is a tie. The [decision rule](../../tools/bench/gate.ts) uses the spread of ratios as a noise estimate. These timings cover updating the scene and submitting draws. They exclude the GPU wait and presentation and cannot predict frame rate.

| Backend | Workload | 8 updates per sample | 32 updates per sample |
| --- | --- | ---: | ---: |
| WebGL 2 | 16 textures | 1.00, tie | 1.00, tie |
| WebGL 2 | 17 textures | 1.50, Zorza | 1.00, tie |
| WebGL 2 | One changed digit | 12.00, Zorza | 20.00, Zorza |
| WebGPU | 16 textures | 1.33, tie | 1.18, Zorza |
| WebGPU | 17 textures | 1.67, Zorza | 1.44, Zorza |
| WebGPU | One changed digit | 13.00, Zorza | 13.00, Zorza |

The longer samples reduce clock quantisation. Two verdicts depend on the sample length. For 17 textures on WebGL 2 and 16 textures on WebGPU, one sample length favoured Zorza and the other gave a tie. Both lengths favoured Zorza for the label edit and for 17 textures on WebGPU.

On this WebGL 2 device, 17 textures take one scene draw and a presentation draw in Zorza. PixiJS takes one draw. On WebGPU both libraries make 17 draws for this order of textures. The [16-texture limit](../reference/api/2d.md#texture-batches) also applies to WebGL 2 on devices with fewer than 32 fragment texture units.

To reproduce the table, install the [benchmark dependencies](../../bench/fetch-vendors.sh) and run these commands from the repository root. Keep the two result directories separate. Omitting `--production` runs Zorza's development build against the minified PixiJS distribution.

```sh
node tools/bench/pixi-pairs.ts run --root . --pixi bench/.vendor --production --paints 8 --out .shots/pixi-8
node tools/bench/pixi-pairs.ts run --root . --pixi bench/.vendor --production --paints 32 --out .shots/pixi-32
```

### Large sprite sets and pointer events

Two additional local experiments at `eb9711ad` used minified code. They are separate from the paired test above. The first moved 10,000 visible sprites on two textures. All positions and rotations changed at every update. The two rotation patterns shared the same 32 phases. The first repeated 32 directions. The second gave each sprite a distinct angle by adding a small offset based on its index. Three poses matched a CPU reference in every RGB pixel.

Each number below is the median across nine launches of the median CPU time in milliseconds per update and draw submission. Each launch measured 48 samples of four updates after 16 warm-up samples. Compare `addSprite` with `Sprite` for individual objects and `addMany2D` with `ParticleContainer` for blocks.

| Backend | Angles per frame | addSprite | Sprite | addMany2D | ParticleContainer |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGL 2 | 32 | 0.625 | 1.150 | 0.125 | 0.125 |
| WebGL 2 | 10,000 | 0.625 | 1.125 | 0.350 | 0.125 |
| WebGPU | 32 | 0.750 | 1.325 | 0.225 | 0.225 |
| WebGPU | 10,000 | 0.763 | 1.325 | 0.450 | 0.225 |

Individual sprites used less CPU time in each of the nine launches for both workloads on both backends. Blocks can reuse the sine and cosine of an identical rotation. When all 10,000 angles differed, `ParticleContainer` took 0.225 ms less per update on each backend.

The second experiment dispatched 1,025 synthetic pointer moves on a stationary scene with 16 textures. Both engines produced the same targets and callback sequence. The medians for Zorza and PixiJS were 1.66 and 8.83 µs per event on WebGL 2 and 1.71 and 8.88 µs on WebGPU. These numbers include DOM dispatch and listener calls. They exclude physical device latency and rendering.

### CPU controls against PixiJS 8.23.0

At `054c9c46` the [sprite and text comparison](../../bench/render2d/pixi-compare/README.md) and [10,000-sprite comparison](../../bench/render2d/pixi-blocks/README.md) used the same engine as `eb9711ad`. Both libraries ran minified on the Radeon. Each of three runs launched 72 browsers. All 216 reports passed their image and work checks. The first run used distinct angles, the second used 32 repeating directions, and the third used 32 updates per sample for the small scenes.

Each workload has nine groups of four fresh browsers per backend. The [control procedure](../../tools/bench/pixi-controls.ts) measures the variation between copies of Zorza in A and B. It checks that margin using C and D. Only A supplies the nine PixiJS/Zorza comparisons. A win requires at least eight faster launches and a median ratio of at least one plus the margin. When either control check fails, the result stays open.

Each cell gives the median ratio, the control margin and the CPU decision. Times cover updating and submitting draws. A ratio above 1 favours Zorza.

| Workload | WebGL 2 | WebGPU |
| --- | --- | --- |
| 16 textures | 1.00, 14.3%, tie | 1.18, unvalidated, open |
| 17 textures | 1.00, 8.3%, tie | 1.25, 11.1%, win |
| One changed digit | 15.75, 50.0%, win | 12.50, 50.0%, win |
| Individual sprites, 32 directions | 1.84, 5.0%, win | 1.77, 5.0%, win |
| Individual sprites, 10,000 angles | 1.84, 5.0%, win | 1.71, 6.25%, win |
| Blocks, 32 directions | 1.00, 20.0%, tie | 1.00, 5.6%, tie |
| Blocks, 10,000 angles | 0.36, 7.7%, loss | 0.50, 50.0%, loss |

The CPU comparisons gave seven wins, four ties, two losses and one open result. At 16 textures on WebGPU, all nine paired ratios favoured Zorza. The first five D/C measurements had a median of 0.9375, below the calibrated lower bound of 0.9444. For blocks with 10,000 distinct angles, the median CPU cost per update remained 225 µs higher than PixiJS on each backend.

In the earlier 8-update sensitivity check at `28af6e31`, four of the six small cases favoured Zorza against 8.23.0. With 32 updates, three favoured Zorza and three tied. A clean repeat of the longer run at `3e9d0654` gave the same three leads. Other processes briefly used 24.9 CPU threads during the first series. These earlier runs used the spread estimate without independent controls.

[Section 20](plan-0.8.0.md#20-2d-rendering-against-pixijs) remains open. It also covers rendering costs, frame intervals, memory and the missing group, background and geometry operations.

### Sprite uploads and rotation

In the [270-sprite scene](../../bench/render2d/pixi-compare/fixture.ts), each movement at `054c9c46` sent 1,080 bytes of unchanged texture slots. With the change in `19ac8c07`, the total buffer writes per update fell from 16,200 to 15,120 bytes on WebGL 2 and from 16,216 to 15,136 on WebGPU. The draws and texture uploads stayed the same for 16 and 17 textures. The [regression test](../../test/2d/batch-textures.test.ts) checks that the renderer refreshes the slots as a sprite leaves and re-enters the view.

The [block renderer](../../src/2d/many.ts) at `929a448c` can send positions and angles to the GPU when all sprites in a dense block change together. For two blocks of 5,000 sprites, the pose stream uses 120,256 bytes per update, down from 560,000 bytes for the full quads. These counts exclude camera uniforms. Sparse edits, culling and views that need more precision retain the CPU path. The [image check](../../examples/2d-check/main.ts) compares both paths on the same backend.

On Node 26.15.0, one CI run at `6e657ce2` charged 2,376 bytes to `changed()` while V8 code and bytecode grew by 1,545 bytes. The [allocation probe](../../test/2d/packed-blocks-alloc-probe.ts) at `347daca3` uses 2,000 frames per warm-up window. The measured window still requires zero bytes across 1,000 frames. Node 26.13.0 and 26.15.0 passed all three inlining configurations on the Linux host. Adding one escaping object per block update produced 80,000 bytes in 2,000 samples on each version with inlining disabled. The original failure did not reproduce on that host.

### CPU checks after the block change

All seven workloads ran again on both backends at `929a448c` against PixiJS 8.23.0. The three runs used 216 fresh Chrome launches. The [small scenes](../../bench/render2d/pixi-compare/README.md#how-the-controls-decide) used 32 updates per sample. The [10,000-sprite scenes](../../bench/render2d/pixi-blocks/README.md) used four. Each cell gives the median ratio of PixiJS time to Zorza time, the validated margin and the result for CPU update and draw submission.

| Workload | WebGL 2 | WebGPU |
| --- | --- | --- |
| 16 textures | 1.00, 5.0%, tie | 1.19, 12.5%, win |
| 17 textures | 1.00, 16.7%, tie | 1.25, 12.5%, win |
| One changed digit | 16.00, 50.0%, win | 12.67, 5.0%, win |
| Individual sprites, 32 directions | 1.84, 5.0%, win | 1.77, 5.0%, win |
| Individual sprites, 10,000 angles | 1.84, 5.0%, win | 1.77, 5.0%, win |
| Blocks, 32 directions | 1.67, 5.0%, win | 2.25, 5.0%, win |
| Blocks, 10,000 angles | 1.67, 5.0%, win | 2.25, 5.0%, win |

The CPU checks gave 12 wins and 2 ties. At 10,000 distinct angles, the block path took 75 µs against 125 µs on WebGL 2 and 100 µs against 225 µs on WebGPU. These are medians of the nine deciding launches. The counts above concern CPU time only.

### GPU checks for blocks with distinct angles

The [independent GPU controls](../../bench/render2d/pixi-blocks/README.md#gpu-controls-for-moving-blocks) at `747b9d51` compared `addMany2D` with `ParticleContainer` in 90 browser launches. Both control margins were 5%. The measurements preceded a [precision fix](../../test/2d/packed-blocks.test.ts) for a change in pixel density without a change in world bounds. The tests kept pixel density fixed and submitted all 10,000 poses on each frame.

| Metric | Zorza | PixiJS 8.23.0 | Median paired ratio | Pairs favouring Zorza |
| --- | ---: | ---: | ---: | ---: |
| WebGL 2 elapsed time | 47.90 µs | 65.48 µs | 1.367 | 9/9 |
| WebGPU time in passes | 13.64 µs | 14.42 µs | 1.068 | 8/9 |

Each pair compares the medians of two independent 48-frame windows. The median of the paired ratios can differ from the ratio of the two medians shown. On WebGL 2, Zorza used two scene draws and a presentation draw against two draws for PixiJS. On WebGPU both used two draws. These results cover blocks with distinct angles. Repeating angles and the smaller scenes need separate GPU decisions.

### Direct sRGB on WebGL 2

At `514f296e`, two series of 90 fresh Chrome launches compared 10,000 rotating sprites at distinct angles with PixiJS 8.23.0. WebGL 2 drew straight to a single-sample sRGB canvas. This removed the presentation draw. Each row uses nine pairs and its own [independent controls](../../bench/render2d/pixi-blocks/README.md#gpu-controls-for-moving-blocks).

| GPU workload | Zorza | PixiJS | Paired ratio | Margin | Pairs favouring Zorza | Result |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| WebGL 2 individual sprites | 38.14 µs | 53.14 µs | 1.392 | 5.0% | 9/9 | Win |
| WebGL 2 blocks | 26.40 µs | 65.34 µs | 2.484 | 5.0% | 9/9 | Win |
| WebGPU individual sprites | 18.80 µs | 17.92 µs | 0.963 | 15.8% | 1/9 | Tie |
| WebGPU blocks | 13.54 µs | 13.88 µs | 1.044 | 5.0% | 8/9 | Tie |

The WebGPU block ratio fell below 1.05 in this repeat. Count it as a tie even though the earlier series passed. WebGPU measures time inside passes and WebGL 2 measures elapsed GPU time. Neither measures displayed frame rate. These trials preceded the [transparent canvas option](../reference/api/2d.md#render-targets-and-capture). The combined renderer needs its own qualification.

### Scrolling an atlas region

The [scrolling test](../../bench/render2d/tiling/README.md) at `2e6e51d8` compared one `addTiledSprite` with PixiJS 8.23.0's `TilingSprite`. A 32 × 32 region filled a 1920 × 1080 canvas. Each of 72 fresh browser launches checked six offsets against the expected pattern, `tile()` and PixiJS. All 1,512 checks passed.

| CPU update and submission | Zorza | PixiJS | Paired ratio | Margin | Pairs favouring Zorza | Result |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| WebGPU | 6.25 µs | 12.50 µs | 1.50 | 33.3% | 9/9 | Win |
| WebGL 2 | 3.13 µs | 6.25 µs | 2.00 | 5.0% | 7/9 | Tie |

Each sample covered 32 updates. The ratio is the median of nine paired ratios. The two equal times on WebGL 2 left the win count below eight. WebGPU wrote 48 bytes per update in Zorza and 352 in PixiJS. Both issued one draw. On WebGL 2 Zorza still had a presentation draw in this revision. These results are separate from the seven CPU workloads above. GPU timing and the direct sRGB path need separate checks.

## GPU coverage

The combined renderer at `d580677c` passed 31/31 combinations on the Radeon at 300 frames each. The [cluster and lighting checks](../../examples/cluster-gi-check/README.md) passed 23/23 on each backend, including streamed geometry with stretch and mirroring. Water passed 53/53 per backend. This subset covers the latest changes. The full manifest results below apply to earlier revisions.

At `929a448c`, all 53 combinations in the 2D and related subset passed with two workers at 300 frames each. The reports recorded no GPU errors. The block image check passed all 17 assertions on each backend.

The Radeon ran the full [GPU manifest](../../tools/gpu-pass-cases.ts) at `8ab960a3`, `c506e544`, `d268a831` and `f42dee35`. Each run requested 300 frames per combination. All four revisions passed 172 of the 176 combinations across 99 cases, with the same four failures. The reports recorded no GPU errors. All 24 runs reporting late compilations at `d268a831` recorded zero.

| Backend | Passed | Total | Failed |
| --- | ---: | ---: | --- |
| WebGPU | 82 | 84 | Native ASTC and ETC2 |
| WebGL 2 | 80 | 82 | Native ASTC and ETC2 |
| Automatic selection | 10 | 10 | None |

At `eb9711ad` the Radeon ran all 176 combinations in two batches. Of the first 53, which covered 2D and related scenes, 52 passed. With four concurrent workers, the [first visible frame of a scene with a vertex hook](../../examples/hook-first-frame/main.ts) took 16.7 ms including GPU readback, just over the 16.67 ms threshold. The image matched a warmed repeat and no pipeline compiled during the frame. Nine isolated launches on the same revision all passed, with a median of 9.7 ms and a range of 8.9–11.2 ms.

The only failures among the other 123 combinations were the four unsupported native texture cases. The original two batches therefore passed 171/176, with zero GPU errors. The isolated retests above keep the original timing failure in the count.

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

At `bed9a866`, the [sRGB check](../../examples/2d-check/srgb.ts) passed as part of 30/30 assertions on WebGL 2 in Chrome on the Radeon, Chrome with SwiftShader and Firefox with Mesa. At a pixel ratio of 1.5, every third pixel centre lies exactly between two texels. Flipping the vertical axis for capture can change which neighbour a driver selects.

The test compares every byte of the original images for matching orientations across both paths. It also checks the canvas against raw WebGL bytes. For comparisons across orientations, the test checks all unambiguous colours and every alpha value, then moves the camera by one eighth of a CSS pixel and checks every byte. The Radeon run requires a direct sRGB canvas.

## Download size

Vite 8.4.0 with Rolldown 1.3.4 at `d580677c`. The table gives minified bytes and the sum of each file compressed at Brotli quality 9, with chunk hashes and the version in the error link zeroed.

| Workload | WebGPU minified | WebGPU Brotli | WebGL 2 minified | WebGL 2 Brotli |
| --- | ---: | ---: | ---: | ---: |
| 3D start | 332,607 | 111,134 | 203,894 | 74,160 |
| 2D start | 52,902 | 20,958 | 50,988 | 19,767 |
| First frame of `sprite-2d` | 53,349 | 21,113 | 51,431 | 19,918 |

The [approved 2D increase](plan-0.8.0.md#18-a-clearer-api-without-old-names) affects just the WebGL 2 start and the first frame of `sprite-2d`. Both now come in 249 minified bytes under their limits. With Brotli, the start is 5 bytes below its limit and the first frame is 10 bytes below its limit. The sprite page still takes two import rounds on WebGL 2 and three on WebGPU.

esbuild 0.28.2 loaded 32 files for 3D on WebGPU and 34 on WebGL 2. In 2D it loaded 11 and 7. The 3D counts meet the package limits. Both exceed the ten-file goal.

## Reference images

The [reference suite](../../bench/quality/README.md) ran in two clean checkouts, 0.7.2 at `14809a5f` and the integrated renderer at `80e1a526`. Both used the same assets, Chrome build and hardware. Each build packed 51 models and drew all of them on both backends. The comparison used the 0.7.2 Linux run as its control.

| Backend | Equal RGB hashes | Pixels with any channel change | Largest change out of 255 | Changed verdicts |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 32/51 | 47 | 2 | 0 |
| WebGL 2 | 34/51 | 41 | 1 | 0 |

The [exact comparison](../../bench/quality/qualify-080.ts) reported differences. At most seven pixels changed in any 1280 × 960 image. Seven WebGPU pixels differed by two levels. All other changed pixels differed by at most one level per channel. The suite allows up to two levels between consecutive captures of a stable frame. [Per-model hashes and pixel counts](../../bench/results/080-reference-rgb.csv)

On each backend, 47 models agreed with the two references. The references disagreed on `DispersionTest`, `EnvironmentOrientation` and `EnvironmentSpecular`. Zorza differed on [`PotOfCoalsAnimationPointer`](plan-0.8.0.md#6-the-last-reference-model-that-differs). The same four verdicts appear in the control.

The combined renderer at `d580677c` reproduced all 102 RGB hashes from `eb9711ad` and the candidate column of the CSV. This run covered the ordinary rendering path with the new cluster and lighting features disabled. The exact check against 0.7.2 still failed on the same 36 images. Neither backend changed any historical verdict. The [cluster and lighting record](cluster-gi-0.8.0.md) covers scenes using the new features.

### Replaying the calibration

All 102 Zorza RGB hashes at `eb9711ad` matched `80e1a526`, `127fa643`, `c506e544` and `d268a831` on the same backend. The historical and fresh verdict counts below also held at `eb9711ad` and `d580677c`. The [calibration replay](../../bench/quality/recalibrate.md) scored the stored measurements at `d268a831` twice with the same tile rules. It kept the historical limits for comparison and separately calculated limits from the differences between three.js and Babylon.js on 12 calibration models in that run.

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

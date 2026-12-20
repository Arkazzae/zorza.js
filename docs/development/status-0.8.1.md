# Zorza.js 0.8.1 implementation and checks

This page records development measurements. The [draft release notes](release-notes-0.8.1.md) describe the public changes. The [previous results](status-0.8.0.md) belong to earlier revisions.

On `5b1ef441`, [all three small scenes](#gpu-confirmation-on-5b1ef441) won against PixiJS 8.23.0 on both backends for GPU time and in the full CPU repeat. The first CPU series had one unvalidated control. These results cover the three scenes on one Linux host.

## Sprite batches and bitmap labels

The [small scenes](../../bench/render2d/pixi-compare/README.md) move 270 sprites across 16 or 17 textures, or change one digit among 800 glyphs. Each comparison uses a production build of Zorza and PixiJS 8.23.0. The comparison checks the rendered pixels of both positions and repeats them in the same browser.

The [paired controls](../../tools/bench/pixi-controls.ts) measure Zorza against itself and check the noise margin in a second series. A win needs at least eight of nine pairs and a median ratio at least one plus the validated margin. The minimum margin is 5%. Each ratio divides PixiJS time by Zorza time within one pair.

### GPU times

Each [GPU run](../../tools/bench/pixi-gpu.ts) opened Chrome 159.0.8154.112 90 times on the Linux host with a Radeon AI PRO R9700. The table gives median times in microseconds. WebGPU measures busy time in the pass. WebGL 2 measures elapsed GPU time. Compare engines within the same row.

| Scene | Backend | Zorza | PixiJS | Median ratio | Pairs won | Revision |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 16 textures | WebGPU | 9.00 | 10.00 | 1.113 | 9/9 | `6a2c0bcf` |
| 16 textures | WebGL 2 | 9.64 | 11.04 | 1.145 | 9/9 | `6a2c0bcf` |
| 17 textures | WebGPU | 8.90 | 9.66 | 1.093 | 9/9 | `30e36f3c` |
| 17 textures | WebGL 2 | 9.40 | 11.12 | 1.183 | 9/9 | `30e36f3c` |
| One digit | WebGPU | 9.34 | 10.32 | 1.100 | 9/9 | `0fff8166` |
| One digit | WebGL 2 | 10.66 | 11.66 | 1.098 | 9/9 | `0fff8166` |

All six comparisons passed with a 5% margin. The three revisions used the same 2D renderer. The runs preceded the WebGPU retry fix in `6952e0f4`.

At `2c870c0d`, before the glyph optimisation, 16 textures also won all nine pairs on each backend. Zorza and PixiJS took 9.10 and 10.04 µs on WebGPU and 9.54 and 10.88 µs on WebGL 2.

With 17 textures, both engines made 17 draws on WebGPU and one on WebGL 2. For WebGL 2, the moving batch updated a two-component uniform with eight bytes. The buffer counter stays at zero. The [movement checks](../../tools/bench/pixi-gpu.ts) require 9,936 pixels to change and reject a stationary replay.

The digit edit wrote 16 bytes of buffer data on WebGL 2 and 72 on WebGPU. The corresponding PixiJS writes were 86,400 and 86,528 bytes. Both engines made one draw. The comparison checked the same 19 changed pixels.

### CPU times

The [submission benchmark](../../tools/bench/pixi-pairs.ts) at `6a2c0bcf` covered 32 updates per sample over 72 launches. The ratios use the time for updates and draw submission. The last two columns report the margin and decision from this run.

| Scene | Backend | Median ratio | Pairs won | Margin | Result |
| --- | --- | ---: | ---: | ---: | --- |
| 16 textures | WebGPU | 1.125 | 9/9 | 12.5% | Win |
| 16 textures | WebGL 2 | 1.200 | 7/9 | 20% | Tie |
| 17 textures | WebGPU | 1.278 | 9/9 | 12.5% | Win |
| 17 textures | WebGL 2 | 1.167 | 9/9 | 20% | Tie |
| One digit | WebGPU | 13.000 | 9/9 | 25% | Win |
| One digit | WebGL 2 | 20.667 | 9/9 | 100% | Win |

On WebGL 2 the 16-texture scene fell one pair short. With 17 textures Zorza took less time in all nine pairs, but the median ratio fell below 1.20.

The separate [isolated clock diagnostic](../../bench/render2d/pixi-compare/README.md#isolated-clock-diagnostic) repeated all 72 launches on `6a2c0bcf`. On WebGL 2 the 16-texture case remained a tie at 1.110 with a 19.7% margin. The 17-texture case won at 1.168 with an 8.7% margin. The other four cases still won. The table keeps the original decisions.

### Repeat on one revision

At `232ac098`, the [pick index](../../src/2d/pick-index.ts) checks a sprite's new bounds without writing them to a scratch array. The [WebGL 2 batch](../../src/2d/scene-features.ts) checks the two axes separately against the same view bounds. Each moved axis still has to survive addition and subtraction in single precision.

The CPU repeat used the original clock and 32 updates per sample. The 72 launches produced the following results. Times are medians in microseconds per update and submission.

| Scene | Backend | Zorza | PixiJS | Median ratio | Pairs won | Margin | Result |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 16 textures | WebGPU | 25.00 | 31.25 | 1.167 | 9/9 | 6.25% | Win |
| 16 textures | WebGL 2 | 17.19 | 18.75 | 1.167 | 7/9 | 20% | Tie |
| 17 textures | WebGPU | 25.00 | 31.25 | 1.250 | 9/9 | 12.5% | Win |
| 17 textures | WebGL 2 | 18.75 | 21.88 | 1.167 | 9/9 | 10% | Win |
| One digit | WebGPU | 9.38 | 117.19 | 12.333 | 9/9 | 50% | Win |
| One digit | WebGL 2 | 4.69 | 93.75 | 20.000 | 9/9 | 100% | Win |

With 17 textures on WebGL 2, the median ratio stayed at 1.167. The measured margin fell from 20% to 10%, which explains the change in verdict. With 16 textures, both the number of faster pairs and the median ratio still fell short.

The GPU repeat on the same revision used 90 browser launches per scene. All six comparisons won nine of nine pairs with a 5% margin. Times are medians in microseconds.

| Scene | Backend | Zorza | PixiJS | Median ratio |
| --- | --- | ---: | ---: | ---: |
| 16 textures | WebGPU | 9.12 | 9.96 | 1.094 |
| 16 textures | WebGL 2 | 9.52 | 11.04 | 1.158 |
| 17 textures | WebGPU | 8.92 | 9.78 | 1.096 |
| 17 textures | WebGL 2 | 9.48 | 11.12 | 1.171 |
| One digit | WebGPU | 9.28 | 10.26 | 1.106 |
| One digit | WebGL 2 | 10.60 | 11.64 | 1.102 |

These tests cover three small scenes. [Section 20](plan-0.8.0.md#20-2d-rendering-against-pixijs) also calls for measurements of first use, frame intervals, larger scenes, groups, targets and effects. A faster GPU pass alone does not establish a higher frame rate.

### CPU after skipping zero rotations

At `5b1ef441`, [standalone sprites](../../src/2d/sprite-objects.ts) with a zero angle skip the sine and cosine calls. The sine retains the sign of negative zero. The same change reuses the item's lifetime check before writing a pose. The shaders and the GPU commands are unchanged.

Each series used 72 browser launches, the ordinary clock, production builds and 32 updates per sample. The first series left one case undecided. Its WebGPU 17-texture A/A replay had a median ratio of 1.0625 over the first five controls, outside the 5.88% margin. The runner correctly withheld a verdict despite nine faster pairs. The repeat used all six cases.

| Scene | Backend | First ratio | First margin | Repeat ratio | Repeat margin |
| --- | --- | ---: | ---: | ---: | ---: |
| 16 textures | WebGPU | 1.200 | 12.5% | 1.286 | 14.29% |
| 16 textures | WebGL 2 | 1.200 | 5% | 1.200 | 20% |
| 17 textures | WebGPU | Undecided | Unvalidated | 1.250 | 11.11% |
| 17 textures | WebGL 2 | 1.200 | 16.67% | 1.400 | 5% |
| One digit | WebGPU | 12.333 | 50% | 12.333 | 16.67% |
| One digit | WebGL 2 | 19.333 | 100% | 15.750 | 100% |

All six CPU comparisons won nine of nine pairs in the repeat. The WebGL 2 result with 16 textures was on the 20% boundary. Its median submission time was 15.625 µs for Zorza and 18.750 µs for PixiJS.

A single GPU launch per library, scene and backend on `5b1ef441` checked image changes and draw calls. Both engines changed exactly 9,936 pixels when the sprites moved and 19 when the digit changed. The full GPU comparisons above belong to `232ac098`.

The separate [10,000-sprite check](../../tools/bench/pixi-blocks.ts) alternated the two revisions over nine pairs of launches per backend with unique angles. For `addSprite`, median submission time went from 750 to 737.5 µs on WebGPU and from 600 to 612.5 µs on WebGL 2. The median after/before ratios within pairs were 0.983 and 1.000. The `addMany2D` medians stayed at 100 and 75 µs. This check compares engine revisions without A/A calibration.

### GPU confirmation on 5b1ef441

The final GPU comparison used the same code as both CPU series above. Each scene ran in 90 fresh browser sessions. All six comparisons won nine of nine pairs with a 5% validated margin. Times are medians in microseconds.

| Scene | Backend | Zorza | PixiJS | Median ratio |
| --- | --- | ---: | ---: | ---: |
| 16 textures | WebGPU | 9.04 | 9.94 | 1.103 |
| 16 textures | WebGL 2 | 9.50 | 11.00 | 1.156 |
| 17 textures | WebGPU | 8.84 | 9.68 | 1.090 |
| 17 textures | WebGL 2 | 9.48 | 11.10 | 1.173 |
| One digit | WebGPU | 9.32 | 10.28 | 1.107 |
| One digit | WebGL 2 | 10.62 | 11.68 | 1.100 |

The package passed all 57 checks. After Brotli compression, the WebGL 2 start used 19,769 of 19,772 bytes. The first sprite frame used 19,917 of 19,928 bytes in two rounds. No ceiling changed.

## Moving groups and editable paths

The next tests use the same h3 host and PixiJS 8.23.0. All rows below passed the independent controls. Each time is the median of nine launches in microseconds. The reported ratio is the median of the nine paired ratios. The margin comes from the control runs.

| Workload | Backend | Metric | Zorza | PixiJS | Ratio | Margin | Wins | Commit |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Translate 10,000 sprites | WebGL 2 | GPU elapsed | 33.76 | 53.52 | 1.583 | 5% | 9/9 | `742c0e1b` |
| Translate 10,000 sprites | WebGPU | GPU pass busy | 13.12 | 16.06 | 1.219 | 5% | 9/9 | `9664c051` |
| Edit path | WebGL 2 | CPU submission | 37.73 | 49.22 | 1.308 | 6.05% | 9/9 | `9eb40b89` |
| Edit path | WebGPU | CPU submission | 47.58 | 57.81 | 1.205 | 9.29% | 9/9 | `9eb40b89` |
| Edit path | WebGL 2 | GPU elapsed | 9.64 | 14.32 | 1.485 | 5% | 9/9 | `e64e5389` |
| Edit path | WebGPU | GPU pass busy | 8.08 | 9.52 | 1.181 | 5% | 9/9 | `e64e5389` |

The [group](../../bench/render2d/render-group/README.md) translates a single parent. Rotation and scaling need separate measurements. The [path edit](../../bench/render2d/vector-paths/README.md) changes a control point and rebuilds the geometry. The CPU window contains 32 updates. The GPU tests time the draw separately. The raw images must match through edit and undo.

The path builder can triangulate a single solid contour as a fan when the triangles keep their orientation in both double and single precision. More complex paths keep the general fill algorithm. A smaller edit now checks indices against its own vertices before writing into the reserved mesh.

### Rope mesh on 5b862dfd

The [mesh runner](../../tools/bench/pixi-tiling.ts) moved a textured ribbon with `--mesh rope --controls`. Each backend used 45 browser launches on h3. Both independent controls validated the 5% margin. Times are medians in microseconds on the GPU. The ratio is the median of nine paired ratios.

| Backend | Zorza | PixiJS | PixiJS / Zorza | Faster Zorza pairs | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| WebGL 2 elapsed | 14.92 | 24.88 | 1.664 | 9/9 | Win |
| WebGPU pass busy | 15.28 | 14.88 | 0.974 | 0/9 | Tie |

PixiJS was faster in each WebGPU pair. The median difference fell inside the margin. The grid now sends positions and UVs together when both change. Updating just one range still writes only that range.

### Moving group filters on e8437fea

The [filter controls](../../bench/render2d/pixi-filters/README.md#gpu-controls) ran on h3 with Chrome 159, a Radeon AI PRO R9700 and PixiJS 8.23.0. Each row used 45 browser launches. Both A/A checks validated the 5% margin in every row. Replaying all 180 reports reproduced the four decisions. Times are medians in microseconds. The ratio is the median of the nine paired ratios.

| Filter | Backend | Zorza | PixiJS | PixiJS / Zorza | Faster Zorza pairs | Result |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Displacement | WebGL 2 elapsed | 12.76 | 17.72 | 1.389 | 9/9 | Win |
| Displacement | WebGPU pass busy | 14.48 | 19.92 | 1.375 | 9/9 | Win |
| Color matrix | WebGL 2 elapsed | 13.14 | 18.04 | 1.375 | 9/9 | Win |
| Color matrix | WebGPU pass busy | 14.36 | 20.06 | 1.396 | 9/9 | Win |

The 60 rectangles move together by three pixels. Both engines issue two draws. Zorza [reuses the source image](../../bench/render2d/pixi-filters/README.md#moving-the-filter-input) and shifts the lookup before presenting the result. It still uploads 3,360 bytes on WebGL 2 and 3,400 bytes on WebGPU. These GPU times exclude the CPU checks on geometry and RG8 uploads.

Each launch checked exact RGBA against the CPU reference and PixiJS before timing. A [separate probe](../../test/2d/filter-translation-probe.ts) on `130c53fb` compared both the straight texture and the canvas with forced redraws. All 33 checks passed on each backend, including overlapping translucent shapes and a matrix with positive alpha bias. Independent sprite motion, fractional offsets and chains use the full draw path.

### Earlier displacement on 40dda1c7

The [filter controls](../../bench/render2d/pixi-filters/README.md#gpu-controls) measured `--filter offset` with 45 launches per backend. Both controls validated the 5% margin. Replaying all 90 reports reproduced both decisions. The replay verifies the runner hash, so use the original runner at `tools/bench/pixi-filters.ts` on this revision for these reports.

| Backend | Zorza (µs) | PixiJS (µs) | PixiJS / Zorza | Faster Zorza pairs | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| WebGL 2 elapsed | 22.00 | 17.58 | 0.799 | 0/9 | Loss |
| WebGPU pass busy | 20.66 | 19.92 | 0.964 | 0/9 | Tie |

PixiJS was faster in every pair. Only WebGL 2 crossed the margin. Both backends still draw the final image separately to preserve partially transparent colors.

### Single-launch comparisons

The [filter runner](../../bench/render2d/pixi-filters/README.md) measured individual effects and their sequence on `332555dc`. The [tiling runner](../../bench/render2d/tiling/README.md) measured grids, projected quads and backgrounds on `62c1e6dc`. Each cell below is the median of 48 GPU samples in microseconds. These runs give no paired verdict.

| Scene | Zorza WebGL 2 | PixiJS WebGL 2 | Zorza WebGPU | PixiJS WebGPU |
| --- | ---: | ---: | ---: | ---: |
| Blur | 28.92 | 32.22 | 25.54 | 30.04 |
| Color matrix | 21.82 | 17.88 | 20.06 | 19.96 |
| Displacement | 21.86 | 17.62 | 20.68 | 19.56 |
| Blur → matrix → displacement | 45.10 | 45.56 | 43.40 | 44.40 |
| Grid | 27.68 | 37.56 | 21.76 | 21.32 |
| Projected quad | 24.32 | 34.28 | 19.76 | 19.46 |
| Tiled background | 33.24 | 38.72 | 24.80 | 24.64 |

The WebGPU filter chain reuses the two surfaces of the layer. The 512 × 256 test saved 524,288 bytes. Combining the last filter with presentation changed partially transparent pixels, so the renderer keeps the intermediate rounding step.

Reusing unchanged vector geometry on WebGL 2 took 9.56 and 9.44 µs in an earlier diagnostic. The atlas regression covers non-power-of-two regions near the far edge of a 65,536-unit panel.

## Stationary portal history

The [portal probe](../../examples/flight-trail-check/main.ts) compared `06fd72e1` with `15aba8f4`. After a shutter left the panel, the sum of absolute RGB errors over eight frames fell by 71.6% on WebGPU and 64.2% on WebGL 2. Turning off a light reduced the same error by 4.1% and 5.9% respectively. The reference uses the same sampling phase without the shutter or light.

The [moving panel check](../../examples/flight-trail-check/panel.ts) compares a fixed panel and an instance with their source. The correction starts after two jitter cycles at native resolution. Fine stripes still show some residual history. These are image checks. The cost of the new history samples has not been measured.

## Per-frame allocations

The [heap profiler](../../test/allocations/exact-heap.ts) counts allocated bytes in 1,000 frames after warm-up. It measures each loop with default, limited and disabled inlining. A separate positive control must detect objects that escape the loop. These results apply to the measured paths on Node 26.13.0.

| Workload | What changed | Result |
| --- | --- | --- |
| [Scale](../../test/scene/stretch-alloc-probe.ts) | Fractional scale writes use scratch storage. | At `698fbee1`, all nine samples recorded zero bytes. Without inlining, the public setter previously allocated 2,148,480 bytes in 1,000 frames. |
| [Ambient light](../../test/render/ambient-alloc-probe.ts) | The numeric update tells its caller when to report an invalid light. | At `2f39822b`, changing a light after other scenes supplied invalid records fell from 688,000 to zero sampled bytes. |
| [2D physics](../../test/physics2d/alloc-probe.ts) | The contact solver writes points in place and the rotation step reuses its numeric storage. | At `9bb3e2c7`, all 12 samples recorded zero bytes. The six scenes kept identical state across 5,400 steps. |
| [WebGL 2 batch motion](../../test/2d/batch-shift-alloc-probe.ts) | The displacement check keeps fractional coordinates in the loop. | With limited inlining the sample fell from 544,000 bytes to zero. All three modes recorded zero bytes. |

## Scene edits and cameras

In the [disjoint edit check](../../test/scene/instance.test.ts), changing two transforms at each end of a block of 1,024 formerly sent 32,768 bytes of transforms. At `b8e47895` the two writes totalled 128 bytes. Nearby edits can still share a write.

The [two-camera test](../../test/render/views.test.ts) swaps the order of the view masks. On both renderers, two edits add 64 bytes to the first camera's uploads. The frame reports both edits once and counts visibility for both views. The next unchanged frame reports zero moved instances.

## Ragdoll accuracy

The [six-seed diagnostic](../../bench/physics/README.md#six-seed-ragdoll-diagnostic) ran on `1ec1d2e3`. Each seed ran 900 steps with 440 dynamic bodies. No part passed completely through the floor at any step. The peak anchor gap matched the [0.8.0 result](status-0.8.0.md#joint-limits-and-step-time).

The optional `--check` compares the results with the historical targets from `1af31a27`. Four of those targets remain open. The table shows medians across the six seeds.

| Metric | Measured | Target at most | Result |
| --- | ---: | ---: | --- |
| Peak anchor gap (mm) | 6.06138 | 2.275 | Open |
| Deepest final overlap (mm) | 0.101916 | 0.0499 | Open |
| Deepest overlap sampled every tenth step from 610 to 900 (mm) | 0.267165 | 0.1054 | Open |
| Final swing excess (rad) | 0.00017682 | 0.000177 | Pass |
| Final twist excess (rad) | 0.00017159 | 0.000171 | Open |

The floor check uses the worst seed. The regular physics suite keeps its separate criteria for `chain20` and `ragdolls`. This diagnostic does not change the solver.

## Further checks

The [known limits of 0.8.0](release-notes-0.8.0.md#known-limits) still need individual checks. In particular, reusing rotation storage leaves the behaviour of dense piles unchanged. The [Cluster LOD and GI measurements](cluster-gi-0.8.0.md) describe which parts of streaming and lighting have been measured.

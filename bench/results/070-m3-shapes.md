# 2D shapes and blend modes

The [shape fixture](../../examples/2d-shape-check/main.ts) ran against the candidate at `5cd5feb` on hardware WebGPU and WebGL 2, using Chrome 158.0.8127.36 on Apple M5. Each backend passed 21 capture probes. They cover alpha–add–alpha painter order, weighted multiply, emission and standard-target clamping, cap geometry, hairlines, shape layers, visibility, and a box outline from the unmodified physics2d debug buffer. Both launches drew nine batches, dropped one overflow shape, and uploaded 1,260 instance bytes on the first frame. The warmed identical draw uploaded zero bytes. [WebGPU report](070-m3-shapes/webgpu.json) · [WebGL 2 report](070-m3-shapes/webgl2.json)

The disabled stock fixture matched `v0.6.0` byte for byte on each backend. It used seven draw calls, and target memory was 0 bytes on WebGPU and 921,600 bytes on WebGL 2. Both reported zero texture writes and late compiles in the captured frame. [0.6.0 baseline](070-baseline.md)

## Rebuilt shape workloads

The native [workload](../../bench/render2d/workloads/shapes.ts) reuses one coordinate array. Each timed frame alternates horizontal position, regenerates the coordinates, clears the batch, and submits either 2,000 segments through `pushSegments` or 111,888 arrows through `pushArrows`. The latter covers the 444 × 252 air cells in the 448 × 252 viewport. The public sandbox also uses `pushArrows` over a reusable array. Its earlier WebGPU exercise drew 80,381 arrows and produced a capture with zero reported GPU errors. [Public sandbox check](070-2d-feature-diagnostics/packed-flow-sandbox-h3-webgpu.json)

All four lanes time coordinate generation and their draw calls together. The retained pool creates its handles before timing and updates those handles with `setLine`. Its flow arrow uses one shaft and two head segments to approximate the native filled triangular head, so the pool updates 335,664 lines per frame. PixiJS clears one `Graphics` object, adds the paths, fills them and renders. Canvas2D fills a single path for the disjoint debug segments, and one path per row for the overlapping flow arrows to bound tessellation. This measures rebuilding on each API. The browser CPU times cover work through submission. Flow edge coverage can differ between APIs, so that workload checks the occupied interior and both empty margins on every row. The three GPU lanes also match each other's complete output hash. Canvas2D has its own output hash for flow. All arrows are horizontal and overlap their neighbours, so the flow digest verifies this dense field and can hide differences in isolated heads. The standalone shape capture probes an isolated scalar arrowhead on both backends, and the fractional diagonal Node test matches packed records byte for byte with the scalar arrow. The four debug lanes match the complete RGBA hash. [Shape capture](../../examples/2d-shape-check/main.ts) · [Packed and scalar unit check](../../test/2d/shapes.test.ts) · [Workload source](../../bench/render2d/workloads/shapes.ts)

| 2,000 segments, CPU mean ms | Packed native | 0.6.0 retained | PixiJS Graphics | Canvas2D |
| --- | ---: | ---: | ---: | ---: |
| h3 WebGPU | 0.136 | 0.189 | 0.806 | 0.138 |
| h3 WebGL 2 | 0.219 | 0.256 | 1.235 | 0.143 |
| Apple M5 WebGL 2, battery diagnostic | 0.047 | 0.168 | 0.453 | 0.217 |

The h3 results used engine and harness revision `23f36b0ac2ac96092170870c3d1838bb5898f0ee`, Radeon AI PRO R9700 with RADV, and Chrome 158.0.8127.107. The M5 diagnostic used engine `70f7256067a6b480c3c07ec3c19eec780f6a7712`, harness `b689b06c9c776c261994110c041ef0f029fffdfb` and Chrome 158.0.8127.36. The h3 WebGPU delta versus Canvas2D was smaller than the spread of the native controls, and the WebGL 2 fixture lost to Canvas2D. Packed and retained debug draws submitted 96,000 and 112,000 instance bytes, respectively. [h3 WebGPU](070-2d-feature-diagnostics/shapes-debug-webgpu.json) · [h3 WebGL 2](070-2d-feature-diagnostics/shapes-debug-webgl2.json) · [M5 WebGL 2](070-2d-feature-diagnostics/shapes-debug-mac-webgl2.json)

## Full flow diagnostic on h3

The packed flow comparison ran on a Ryzen 9 9900X with a hardware Radeon AI PRO R9700, Linux 6.8.0-142-generic and Chrome 158.0.8127.107. The engine and clean benchmark harness used `befff6ae9fac7a7154048a04b5edc2a79464b47a`. The retained baseline was `v0.6.0` at `ec9611e1ec3318190520be7695f78928c723dbff` and the immediate comparator was PixiJS 8.22.0.

Each backend group gives four fresh native launches and one launch per comparator, with 24 warm-up and 72 timed frames per launch. All native samples reported 111,888 arrows, 5,370,624 instance upload bytes, zero late compiles and zero GPU errors. The retained baseline reported 18,797,184 instance upload bytes.

| Full flow, CPU mean ms | Packed native range | 0.6.0 retained | PixiJS Graphics | Canvas2D |
| --- | ---: | ---: | ---: | ---: |
| h3 WebGPU | 1.386–2.315 | 16.486 | 100.404 | 245.207 |
| h3 WebGL 2 | 1.369–2.175 | 18.982 | 102.153 | 243.865 |

All seven launches per backend passed the image probes. The native, retained and PixiJS output hashes matched across both backends. The runs used diagnostic mode on h3 and have no validated A/A margin. The official M5 queue still determines the shape timing gate. [WebGPU runs](070-m3-shapes/flow-h3-webgpu.json) · [WebGL 2 runs](070-m3-shapes/flow-h3-webgl2.json)

## Allocation checks

At `befff6ae9fac7a7154048a04b5edc2a79464b47a`, all six focused [Node tests](../../test/2d/shapes.test.ts) passed on h3 with Node 26.13.0. The debug test rebuilt 2,000 packed segments and one scalar arrow per frame for 600 frames and saw 5.840 bytes per frame of heap growth before collection, below its existing 8-byte tolerance. The packed flow test warmed 1,000 frames, then sampled 600 rebuilds of the entire 111,888-arrow field, including objects collected by the garbage collector. It attributed 0 sampled bytes to the rebuild and 1,115,736 bytes to its deliberate allocation control. The sampled path covers filling the reusable coordinate array and submitting the packed records to the shape batch. Browser engine and driver allocations during drawing are outside that probe.

The older scalar-flow control attributed roughly 3.231 GB to 600 rebuilds, about 48 bytes per arrow. That run motivated the packed path. Packed and scalar GPU fixtures shared their exact flow hash and uploaded 5,370,624 instance bytes. [Scalar control and prior packed result](070-2d-feature-diagnostics.md#packed-flow-allocation)

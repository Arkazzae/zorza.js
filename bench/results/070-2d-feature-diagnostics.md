# 2D feature workload diagnostics

The feature runner produced one repetition per lane. Each native A/A margin and release verdict requires more clean launches. The shape and chunk samples ran on h3's RDNA 4 hardware with Chrome 158.0.8127.107. The bloom samples ran on an Apple M5 on battery with Chrome 158.0.8127.36.

| 896 × 504 half-settled board | Chunked RG8 CPU ms | Full RG8 CPU ms | Canvas2D CPU ms | Chunked / full texture bytes |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 0.524 | 0.561 | 0.431 | 458,752 / 903,168 |
| WebGL 2 | 0.413 | 0.431 | 0.269 | 458,752 / 903,168 |

Every pixel matched the CPU reference. In the 2,000-segment WebGPU specimen, pixels also matched across the shape batch, retained 0.6.0 lines, PixiJS Graphics and the Canvas2D path. Their mean CPU frame costs were 0.136, 0.189, 0.806 and 0.138 ms, respectively. [Board WebGPU](070-2d-feature-diagnostics/chunks-webgpu.json) · [Board WebGL 2](070-2d-feature-diagnostics/chunks-webgl2.json) · [Packed segments](070-2d-feature-diagnostics/shapes-debug-webgpu.json)

| Emission board | Zorza / PixiJS gain | Zorza / PixiJS added target bytes | Zorza / PixiJS GPU ms |
| --- | ---: | ---: | ---: |
| 448 × 252, WebGPU | 11.439 / 11.465 | 1,202,656 / 1,806,336 | 0.262 / 0.262 |
| 896 × 504, WebGL 2 | 7.345 / 7.345 | 3,005,632 / 7,225,344 | 1.032 / 1.126 |

PixiJS 8.22.0 used AdvancedBloomFilter from pixi-filters 6.1.5. Gain is the increase in mean display luma in the band surrounding the glowing board. [448 WebGPU](070-2d-feature-diagnostics/bloom448-mac-webgpu.json) · [896 WebGL 2](070-2d-feature-diagnostics/bloom896-mac-webgl2.json)

| Apple M5, WebGL 2 | Native CPU mean / p99 ms | Comparator CPU mean / p99 ms | Pixels |
| --- | ---: | ---: | --- |
| 2,000 debug segments | 0.047 / 0.20 | Retained 0.168 / 0.50, PixiJS 0.453 / 0.70, Canvas2D 0.217 / 0.40 | Exact across all lanes |
| 10,000 alpha sprites | 0.304 / 0.60 | Zorza 0.6.0 0.343 / 0.70 | Exact across all lanes |
| 10,000 mixed-blend sprites | 1.749 / 2.70 | Alpha substitutions 1.796 / 2.30 | Exact across native launches |

The alpha-substitution comparator uses three alpha layers in place of blend modes and has its own output signature. These single battery profiles leave the mixed-blend p99 gate unresolved. [Segments](070-2d-feature-diagnostics/shapes-debug-mac-webgl2.json) · [Alpha sprites](070-2d-feature-diagnostics/blend-alpha10000-mac-webgl2.json) · [Mixed blends](070-2d-feature-diagnostics/blend-mixed10000-mac-webgl2.json)

The 111,888-arrow flow board completed all six WebGL 2 lanes on the Apple M5. Native CPU mean was 1.879 ms against 10.933 ms for retained lines, 59.128 ms for PixiJS Graphics, and 131.756 ms for Canvas2D. All lanes passed the occupied-span and empty-margin checks. Canvas2D antialiases the arrow boundaries differently, and the other lanes share the exact RGB hash. This battery diagnostic uses one launch per lane. [Flow arrows](070-2d-feature-diagnostics/shapes-flow-mac-webgl2.json)

The h3 1,000-sprite diagnostics also completed. Native and the comparator had the same observed p99 in each A pair, 0.30 ms for alpha on WebGPU and 0.20 ms for mixed blends on WebGL 2. Debug segment output matched exactly on WebGL 2 as well. [Alpha 1,000](070-2d-feature-diagnostics/blend-alpha1000-webgpu.json) · [Mixed 1,000](070-2d-feature-diagnostics/blend-mixed1000-webgl2.json) · [Debug segments WebGL 2](070-2d-feature-diagnostics/shapes-debug-webgl2.json)

## Release fixture audit

One hardware diagnostic group per lane on h3 verified animated atlas regions, full-flow coverage, per-frame tile upload bytes and bloom timestamp coverage. The 1,000-sprite alpha output matched 0.6.0 exactly with one draw in each launch. The 10,000-sprite mixed and alpha substitution paths passed independent linear-colour probes. Full-flow controls checked all interior pixels and both margins on every row.

| Surface and backend | Chunked / full upload bytes | Chunked / full / Canvas2D CPU mean ms |
| --- | ---: | ---: |
| Half-settled WebGPU | 458,752 / 903,168 | 0.546 / 0.599 / 0.393 |
| Moving patch WebGPU | 4,096 / 903,168 | 0.103 / 0.347 / 0.014 |
| Moving patch WebGL 2 | 4,096 / 903,168 | 0.067 / 0.076 / 0.018 |

All surface lanes matched the CPU image. Upload byte checks start after initialization. The moving patch rows are diagnostic by design.

| Bloom fixture | Zorza / PixiJS display luma gain | Draw GPU ms | Enabled minus disabled GPU ms | Added target bytes |
| --- | ---: | ---: | ---: | ---: |
| 448 × 252 WebGPU | 11.502 / 11.509 | 0.0422 / 0.0417 | 0.0355 / 0.0314 | 1,202,656 / 1,806,336 |
| 896 × 504 WebGL 2 | 7.333 / 7.341 | 0.0573 / 0.0847 | 0.0374 / 0.0704 | 3,005,632 / 7,225,344 |

Both on/off timer windows returned 24 hardware samples for each launch. The 448 WebGPU case drew at similar cost, and the 896 WebGL 2 case observed a lower native cost. Neither supplies a release verdict. [Controls, output hashes and timestamp samples](070-2d-feature-diagnostics/audit-h3.json)

### Packed flow allocation

V8 sampling attributed roughly 3.231 GB to 600 scalar-API rebuilds of the 111,888-arrow field, about 48 bytes per arrow. Most of it was collected before a final heap snapshot. The packed-arrow path reported zero sampled bytes over the same rebuild count after 1,000 warm-up frames. The test included objects collected mid-run and detected 1,151,216 sampled bytes at its deliberate allocation control. The original packed debug test stayed within its pre-collection heap threshold at 5.840 bytes per frame.

The h3 WebGL 2 packed flow kept the exact scalar RGB hash and uploaded the same 5,370,624 instance bytes. Native CPU mean was 1.976 ms versus 2.031 ms for the earlier scalar diagnostic. The public sandbox drew 80,381 arrows through the packed API and produced its PNG with zero WebGPU errors. [Packed benchmark](070-2d-feature-diagnostics/packed-flow-h3-webgl2.json) · [Sandbox browser check](070-2d-feature-diagnostics/packed-flow-sandbox-h3-webgpu.json)

### Chunked surface phase profile

The separate profiling window locates the CPU cost of the same four-colour half-settled board. Three interleaved h3 launches per engine build measured a trial that joined equal tile-row runs across adjacent rows. One WebGPU page upload replaced 16 horizontal runs per dirty half-frame, transferring the same 458,752 bytes. The separately timed CPU frame includes cell updates, marking, flush and submission, and drawing.

| Half-settled board | Cells ms, stock / trial | Marking ms | Flush and submission ms | Drawing ms | CPU frame ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU | 0.358 / 0.372 | 0.011 / 0.014 | 0.211 / 0.212 | 0.044 / 0.042 | 0.636 / 0.642 |
| WebGL 2 | 0.342 / 0.344 | 0.013 / 0.011 | 0.047 / 0.039 | 0.032 / 0.028 | 0.464 / 0.467 |

Fewer submissions did not improve the median frame cost in these pairs. Cell updates remained the largest CPU phase, and the WebGPU flush cost stayed similar with the same payload. The renderer retains horizontal runs. Both paths preserved the exact CPU-reference RGB output and 4,096-byte sparse uploads. The moving-patch CPU costs changed from 0.096 to 0.088 ms in one WebGPU group and from 0.054 to 0.063 ms in one WebGL 2 group. The ungated Canvas2D lanes remained faster for the small patch.

The public world fixture now edits a rectangle across both page axes before comparing a fractional-view capture with a full texture. Stock and trial passed all 5,000 output pixels on both hardware backends, with 576 bytes for the edited seams, 114,688 for the board and 65,536 for the terrain crater. The sandbox exercise captured its world after drawing 80,381 flow arrows on both backends. [Frames, phase samples and public fixture checks](070-2d-feature-diagnostics/m9-phases-h3.json)

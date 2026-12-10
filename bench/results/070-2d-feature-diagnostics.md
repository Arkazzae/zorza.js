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

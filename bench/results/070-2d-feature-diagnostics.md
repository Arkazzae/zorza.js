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

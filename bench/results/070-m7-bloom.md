# 2D bloom, float color and SDR

The [bloom capture fixture](../../examples/2d-bloom-check/main.ts) ran at `854f4f3` on h3 with Chrome 158.0.8127.107 and a 224 × 112 backing surface. Hardware WebGPU and WebGL 2 HDR matched each other at all sampled glow probes. The forced WebGL 2 SDR path glowed around the emissive palette sprite and shape and left the plain sprite's surrounding pixels black.

| Diagnostic measurement | WebGPU HDR | WebGL 2 HDR | WebGL 2 SDR |
| --- | ---: | ---: | ---: |
| Passes with bloom off | 1 | 2 | 2 |
| Passes with four bloom levels | 9 | 9 | 9 |
| Passes with radius zero | 6 | 6 | 6 |
| Target bytes with bloom off | 200,704 | 301,056 | 301,056 |
| Target bytes with bloom on | 468,048 | 468,048 | 434,728 |
| Plain sprite halo, peak display channel | 94 | 94 | 0 |
| Palette emission halo, peak display channel | 154 | 154 | 76 |
| Shape emission halo, peak display channel | 87 | 87 | 49 |
| Latest render pass span (ms) | 0.03836 | 0.03788 | 0.03920 |

Each lane returned the exact base image and target-byte count after turning strength back off. The rendered target and direct frame capture matched pixel for pixel in each lane. The fixture retained its explicit target and capture storage in both modes. The timestamps are samples from those correctness launches. [WebGPU report](070-m7-bloom/webgpu.json) · [WebGL 2 HDR report](070-m7-bloom/webgl2.json) · [WebGL 2 SDR report](070-m7-bloom/sdr.json)

[HDR frame](070-m7-bloom/webgpu.png) · [SDR frame](070-m7-bloom/sdr.png)

## Matched-luma gate

The [release plan](../../docs/development/plan-0.7.0.md) requires a GPU timing win at both 448 × 252 and 896 × 504, with added target bytes no higher than PixiJS. The fixture uses PixiJS 8.22.0 with `AdvancedBloomFilter` from pixi-filters 6.1.5. It calibrates mean display-luma gain in the band around the emitting board. The timing gate uses the enabled draw, including scene rendering and the final output pass. Each launch collects 24 enabled and 24 disabled GPU timestamps. The difference of their medians estimates the added GPU cost. The target-byte check measures the net Zorza increase over its disabled state and the PixiJS filter's pooled color allocations. [Fixture protocol](../render2d/README.md)

The earlier h3 comparison at `3df9f027` covered 448 × 252 WebGPU and 896 × 504 WebGL 2. At 448, the chosen Zorza and PixiJS launches measured 0.04220 and 0.04168 ms for the enabled draw. The four Zorza controls ranged from 0.04220 to 0.04844 ms. At 896, the enabled WebGL 2 draw measured 0.05728 and 0.08468 ms. The two battery-powered M5 diagnostics used older source revisions and showed considerable variation among native controls. The 896 WebGL 2 controls alone ranged from 0.554916 to 2.362541 ms. [Earlier h3 and M5 measurements](070-2d-feature-diagnostics.md)

The candidate check uses engine and harness revision `8f914a51f77bb14e68c4c17c1e2ec6c761c6b50b` on h3 (AMD Radeon AI PRO R9700, Linux 6.8.0-142-generic, Chrome 158.0.8127.107, Vulkan under Xvfb). There is one diagnostic group per backend and size, with four fresh native launches and one fresh PixiJS launch. WebGPU combines timestamp intervals from the whole draw, with one recorded enabled pass trace per launch. The traces show nine passes in Zorza including `2d frame` and `2d bloom resolve`, and eight passes in PixiJS. WebGL 2 uses one elapsed query around the whole draw through `EXT_disjoint_timer_query_webgl2`. The table shows the paired A and PixiJS launches.

| Emission board | Luma gain, Zorza / PixiJS | Enabled draw (ms) | Enabled minus disabled (ms) | Added target bytes | Native enabled controls (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| [448 × 252 WebGPU](070-m7-bloom/h3-8f914a51/bloom448-webgpu-r1.json) | 11.502 / 11.509 | 0.04184 / 0.04136 | 0.03380 / 0.03356 | 1,202,656 / 1,806,336 | 0.04176–0.04200 |
| [896 × 504 WebGPU](070-m7-bloom/h3-8f914a51/bloom896-webgpu-r1.json) | 7.365 / 7.364 | 0.05784 / 0.07296 | 0.04896 / 0.06264 | 4,811,968 / 7,225,344 | 0.05784–0.05896 |
| [448 × 252 WebGL 2 HDR](070-m7-bloom/h3-8f914a51/bloom448-webgl2-r1.json) | 11.448 / 11.463 | 0.04128 / 0.05128 | 0.02852 / 0.04240 | 751,072 / 1,806,336 | 0.04112–0.04128 |
| [896 × 504 WebGL 2 HDR](070-m7-bloom/h3-8f914a51/bloom896-webgl2-r1.json) | 7.333 / 7.341 | 0.05696 / 0.08324 | 0.03704 / 0.06884 | 3,005,632 / 7,225,344 | 0.05672–0.05696 |

At 448 × 252 on WebGPU, PixiJS was 0.00048 ms faster in the enabled draw. The earlier h3 run observed a 0.00052 ms advantage in the same fixture. Zorza's current enabled median is 0.00036 ms below the earlier Zorza launch. Zorza used 20.7% less GPU time at 896 × 504 on WebGPU and 19.5% and 31.6% less on the smaller and larger WebGL 2 boards. Zorza used fewer target bytes in all four comparisons. The results support keeping the current renderer. The release timing gate still requires the official M5 queue with nine paired groups and validated independent A/A controls.

The Zorza byte counts follow from the full-size HDR scene and four half-resolution and smaller RGBA16F levels. The WebGL 2 delta credits the full-size RGBA8 scene target already present with bloom disabled. PixiJS pooled allocations total four full-size RGBA8 textures in the fixture. The counts measure logical texture bytes.

## Candidate capture parity

The same h3 source revision passed the 224 × 112 capture fixture on WebGPU HDR, WebGL 2 HDR and forced WebGL 2 SDR. All three restored the exact disabled pixels and target bytes and returned an exact match between direct capture and the rendered target. With bloom enabled, HDR screenshots differed by at most one unit per display channel across backends. Both HDR paths had plain, palette and shape halo peaks of 94, 154 and 87. Forced SDR produced 0, 76 and 49 in those probes. All three had nine enabled passes, six at radius zero, zero late compiles and zero GPU errors. [WebGPU report](070-m7-bloom/h3-8f914a51/parity-webgpu.json) · [WebGL 2 HDR report](070-m7-bloom/h3-8f914a51/parity-webgl2.json) · [WebGL 2 SDR report](070-m7-bloom/h3-8f914a51/parity-sdr.json)

[WebGPU HDR frame](070-m7-bloom/h3-8f914a51/parity-webgpu.png) · [WebGL 2 HDR frame](070-m7-bloom/h3-8f914a51/parity-webgl2.png) · [WebGL 2 SDR frame](070-m7-bloom/h3-8f914a51/parity-sdr.png)

## Follow-up at `c6348fbb`

Three h3 groups completed with PixiJS 8.22.0 and RDNA 4 hardware. Each group contains one launch per native control (A–D) and one PixiJS launch. The table gives the enabled draw in milliseconds at matched luminance.

| Backend and size | Zorza A | Native controls, min–max | PixiJS |
| --- | ---: | ---: | ---: |
| [WebGPU 448 × 252](070-m7-bloom/h3-c6348fbb/bloom448-webgpu-r1.json) | 0.04200 | 0.04164–0.04832 | 0.04136 |
| [WebGPU 896 × 504](070-m7-bloom/h3-c6348fbb/bloom896-webgpu-r1.json) | 0.05780 | 0.05780–0.06092 | 0.07236 |
| [WebGL 2 448 × 252](070-m7-bloom/h3-c6348fbb/bloom448-webgl2-r1.json) | 0.04112 | 0.04072–0.04112 | 0.05152 |

At 448 × 252 on WebGPU the 0.64 µs difference is smaller than the 6.68 µs range of the native controls. All three comparisons require more repetitions for a verdict. Separate WebGL 2 draw traces completed for both renderers at both sizes. [448 × 252 traces](070-m7-bloom/h3-c6348fbb/webgl2-draw-448/) · [896 × 504 traces](070-m7-bloom/h3-c6348fbb/webgl2-draw-896/)

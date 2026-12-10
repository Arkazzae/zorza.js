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

Each lane returned the exact base image and target-byte count after turning strength back off. The rendered target and direct frame capture matched pixel for pixel in each lane. The fixture retained its explicit target and capture storage in both modes. The above timestamps are samples from those correctness launches. The matched-luma PixiJS comparison at two resolutions still needs paired timing. [WebGPU report](070-m7-bloom/webgpu.json) · [WebGL 2 HDR report](070-m7-bloom/webgl2.json) · [WebGL 2 SDR report](070-m7-bloom/sdr.json)

[HDR frame](070-m7-bloom/webgpu.png) · [SDR frame](070-m7-bloom/sdr.png)

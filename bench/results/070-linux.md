# Linux development checks for 0.7.0

## Renderer baseline

At `v0.6.0` (`ec9611e`), the strict runner completed 50 clean browser launches of `static10k` at 1920 × 1080 on h3. It used Chrome 158.0.8127.107, a Ryzen 9 9900X and a Radeon AI Pro R9700 (RADV, Vulkan). Each of the four WebGPU engines and the empty reference ran five times capped and five times uncapped. The runner accepted every launch on the first attempt. The compressed report contains the samples, machine telemetry, bundle versions and settings. [Benchmark report](070-linux/static10k.json.gz)

| WebGPU engine | Capped engine CPU median (ms) | Uncapped GPU busy median (ms) | Capped frame interval p99 (ms) |
| --- | ---: | ---: | ---: |
| Zorza 0.6.0 | 0.125 | 0.21 | 16.7 |
| three.js | 1.848 | 0.24 | 16.7 |
| Babylon.js | 3.035 | 0.19 | 16.7 |
| PlayCanvas | 0.966 | 0.19 | 16.7 |

These figures cover one Linux baseline scene. The full release manifest and candidate comparisons run separately. [Release protocol](../render.md#collecting-the-macos-release-data)

## Candidate browser fixtures

Each row ran twice on the same host, with Chrome forced to WebGPU or WebGL 2 and ANGLE configured for Vulkan.

| Revision | Fixture | WebGPU | WebGL 2 |
| --- | --- | --- | --- |
| `187f81c` | 2D camera and anchors | [14 passed](070-linux/m8-webgpu.json) | [14 passed](070-linux/m8-webgl2.json) |
| `dadfbad` | 2D targets, capture and loss during readback | [10 passed](070-linux/2d-target-check-webgpu.json) | [10 passed](070-linux/2d-target-check-webgl2.json) |
| `dadfbad` | 3D safe-area crop and centred reference | [4 passed](070-linux/safe-area-check-webgpu.json) | [4 passed](070-linux/safe-area-check-webgl2.json) |
| `3bdc8f8` | Data formats and colour maps in the opaque embed | [18 passed](070-linux/2d-data-check-webgpu.json) | [18 passed](070-linux/2d-data-check-webgl2.json) |
| `3bdc8f8` | Shapes, blend modes and emission in the opaque embed | [21 passed](070-linux/2d-shape-check-webgpu.json) | [21 passed](070-linux/2d-shape-check-webgl2.json) |
| `9466fa4` | Volume emission, opaque depth and strided density writes | [Low](070-linux/volume-webgpu-low.json) · [Medium](070-linux/volume-webgpu-medium.json) | [Low](070-linux/volume-webgl2-low.json) · [Medium](070-linux/volume-webgl2-medium.json) |
| `9466fa4` | Paged sandbox and artillery terrain | [5,000 seam pixels matched](070-linux/worlds-webgpu.json) | [5,000 seam pixels matched](070-linux/worlds-webgl2.json) |
| `d9fdfc6` | Sprite hooks in the opaque embed | [8 passed](070-linux/hooks-webgpu.json) | [8 passed](070-linux/hooks-webgl2.json) |

Firefox 161.0.1 also ran the forced WebGL 2 pages at `3bdc8f8` under Xvfb. It used the llvmpipe software renderer. All 18 colour-map probes, nine render-target probes and 21 shape probes passed. [Colour maps](070-linux/firefox-m5/1.json) · [Render targets](070-linux/firefox-m5/2.json) · [Shapes](070-linux/firefox-m5/3.json)

## Firefox WebGL 2 volume coverage

Firefox 161.0.1 on h3 forced WebGL 2 at `c45ed05`. The browser ran in a private Xvfb display with Mesa software rendering requested, and reported `llvmpipe, or similar`. WebDriver BiDi read the volume fixture after its final checks. These are functional software-renderer results.

| Fixture | Result |
| --- | --- |
| `backend=webgl2&shadow=1&glass=1&fade=1&locals=1` | 28/28. Emission, opaque depth, cascaded shafts, clear and rough glass, attenuation of blended meshes and particles, and flat versus clustered lights passed. [Report](070-linux/firefox-volume/hdr-extensions.json) |
| `backend=webgl2&sdr=1&churn=1` | 14/14. Masking `EXT_color_buffer_float` exercised SDR emission and depth, the four-tier capability matrix, and cleanup of scene-owned GPU resources. [Report](070-linux/firefox-volume/sdr-capabilities.json) |

Both runs reported zero engine GPU errors or late compiles. Firefox emitted browser warnings about texture initialization on first use. Linux hardware and Safari volume coverage are recorded separately. [Linux volume matrix](070-m11-volumes.md) · [Safari](070-safari.md)

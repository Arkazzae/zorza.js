# Installed 2D sprite hooks

The contour case samples an 896 × 504 `r32float` field with integer texel coordinates and classifies each value into one of two opaque colours. Zorza's public sprite hook, PixiJS 8.22.0's custom mesh and CPU contouring with Canvas2D use the same twelve inputs. The audit checks every RGBA byte on every input after timing.

The CPU window measures each update and paint together over 72 frames after 24 warm-up frames. Canvas2D includes the contour loop and `putImageData`. The two GPU paths include the processor-side update and whole draw submission in that CPU window. The separate GPU window captures 24 paint samples. WebGPU timestamps cover render pass intervals and report an example trace. WebGL 2 uses an elapsed query around paint. The texture update is invoked before the timed draw. PixiJS may upload from its resource during render, so these intervals describe the actual rendering path and should not be used as standalone upload timings. The optional sRGB Pixi lane in the earlier investigation gives a separate presentation-cost comparison. [Feature protocol](../render2d/README.md) · [Earlier timing and WebGL 2 phase traces](070-2d-features.md#split-webgl-2-contour-timings-on-linux)

The first-use CPU sample includes the first input upload and paint after initialization. The first-frame interval separately includes waiting for the first animation callback. Their warmed reference samples are CPU p99 and animation interval p99, respectively. The callback measurement ends before a display-presentation timestamp is available.

The consumer installs `zorzajs-0.7.0-dev.tgz` built at `4010dfafa8d91af9f26b54b03d45c2cc368d5953`, SHA-256 `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`. The browser fixtures use an import map to resolve `zorzajs/2d` into that consumer's installed package. The package source and the audit base `b1b98caab8bb68461e59aca5ed3b3759f37872e5` have identical `src` and `shaders` trees (`57d4100aa0083e0daeb6869af6049c6e2efb9067` and `309c457d2f6eb588c2502d9611e59ef9a19bfcc2`). The PixiJS module SHA-256 is `66257bc46776898bf8c54daaed402ed8f9ac109379c47b2dfa8aa048544d2953`.

## Timing and pixel results

The audit ran on h3 with a Ryzen 9 9900X, Radeon AI PRO R9700 (RDNA 4), Linux 6.8.0-142-generic and Chrome 158.0.8127.107 on Vulkan under Xvfb. All WebGPU lanes matched the CPU image byte for byte for all twelve inputs. The GPU trace recorded one pass per lane. The native contour finished with zero late compiles and zero GPU errors.

| 896 × 504 lane | Mean update and paint (ms) | GPU paint median (ms) | First update and paint / warmed CPU p99 (ms) | First frame / warmed frame p99 (ms) |
| --- | ---: | ---: | ---: | ---: |
| [WebGPU Zorza](070-m6-sprite-hooks/h3-4010dfaf/webgpu-engine.json) | 0.719 | 0.00888 | 1.40 / 1.00 | 1.60 / 16.80 |
| [WebGPU PixiJS](070-m6-sprite-hooks/h3-4010dfaf/webgpu-pixi.json) | 0.725 | 0.00888 | 4.90 / 1.10 | 5.00 / 16.80 |
| [Canvas2D, WebGPU comparison](070-m6-sprite-hooks/h3-4010dfaf/webgpu-canvas2d.json) | 0.537 | — | 2.40 / 1.70 | 2.90 / 16.70 |
| [WebGL 2 Zorza](070-m6-sprite-hooks/h3-4010dfaf/webgl2-engine.json) | 0.179 | 0.01772 | 1.50 / 0.30 | 10.40 / 16.80 |
| [WebGL 2 PixiJS direct](070-m6-sprite-hooks/h3-4010dfaf/webgl2-pixi.json) | 0.626 | 0.03100 | 5.00 / 1.00 | 5.20 / 16.80 |
| [Canvas2D, WebGL 2 comparison](070-m6-sprite-hooks/h3-4010dfaf/webgl2-canvas2d.json) | 0.481 | — | 2.50 / 0.80 | 3.00 / 16.80 |
| [WebGL 2 PixiJS matched sRGB](070-m6-sprite-hooks/h3-4010dfaf/webgl2-pixi-srgb.json) | 0.660 | 0.03728 | 6.90 / 1.00 | 7.00 / 16.80 |

All WebGL 2 lanes also matched the CPU image byte for byte for all twelve inputs. On a pre-uploaded field, the median contour query measured 0.01116 ms for Zorza, 0.01332 ms for direct PixiJS and 0.02244 ms for PixiJS rendering to the matching sRGB target. The following presentation interval measured 0.00928 ms for Zorza and 0.02264 ms for matched sRGB PixiJS. Direct PixiJS drew directly to the canvas. These queries track contour and presentation in a separate window with no texture changes. They reproduce the shape of the earlier split measurements. The table's paint results include work scheduled within each renderer's paint, including any deferred upload.

The WebGPU GPU comparison tied, and its CPU mean exceeded Canvas2D's. WebGL 2 won both comparisons in this diagnostic. The first Zorza update and paint exceeded warmed CPU p99 on both backends, with zero late compiles and zero GPU errors. The first callback landed within the warmed callback p99. The release gate remains open and uses the official M5 paired measurements.

## Package correctness and disabled path

The public hook fixture passed eight checks on each backend, covering identity, extra palette sampling, integer data, animation parameters, derivatives in canvas and offscreen output, texture lifetime, rejection of unregistered hooks, and zero GPU errors and late compiles. [WebGPU](070-m6-sprite-hooks/h3-4010dfaf/webgpu-hooks.json) · [WebGL 2](070-m6-sprite-hooks/h3-4010dfaf/webgl2-hooks.json)

The omitted and empty hook lists each created two stock pipelines or linked programs per backend. Registering an unused identity hook created a third at initialization. All three builds of the stock scene matched by capture SHA-256 `e0ac4b6660acd4a2fe2a6059aa2b9ff2ee54c2ce537a8e724e52a56b0e7d6400`. Rendering and capturing created no further pipelines or linked programs. Two focused Node tests passed alongside the scoped type check. [WebGPU disabled check](070-m6-sprite-hooks/h3-4010dfaf/webgpu-disabled.json) · [WebGL 2 disabled check](070-m6-sprite-hooks/h3-4010dfaf/webgl2-disabled.json)

To replay the browser diagnostics, install the pinned tarball in a consumer and compile the two fixture directories, `examples/lifecycle` and `bench/harness`. Use the consumer's installed `node_modules/zorzajs/dist/src/2d/index.js` in an import map for `zorzajs/2d` and load that specifier from the fixture modules. Serve the pinned `pixi.min.mjs` next to the contour page. Run `bench/render2d/sprite-hook/index.html` at 896 × 504 with `backend=webgpu` or `backend=webgl2`, `audit=1` and `timings=engine`, `timings=pixi` or `timings=canvas2d`. For the frozen WebGL 2 intervals, add `gl-phases=1` to the GPU lanes and run the extra `timings=pixi-srgb` lane. Run `examples/2d-hook-check/index.html` once per backend with just the backend and once with the additional parameter `disabled=1`.

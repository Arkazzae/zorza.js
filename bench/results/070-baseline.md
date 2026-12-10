# 0.7.0 milestone 1 baseline on Apple M5

The renderer checkout is the release tag `v0.6.0` at `ec9611e1ec3318190520be7695f78928c723dbff`. The development branch started at `5e0e247856ab43a0b24809faabcfa856542188c8`. The machine ran headless Chrome 158.0.8127.36 on Apple M5. WebGPU reported Apple's hardware adapter.

The Mac was running on battery. The strict 3D preflight built all six competitor backend bundles for `static10k` then exited before the first timed cell. During its quiet check other processes used 1.09 CPU cores and the GPU was 14% busy. The 3D manifest, validated A/A margins and nine paired comparisons still require a quiet release machine on AC power. The KTX-Software 4.4.2 encoder for the cold fixture was verified separately. [Strict preflight record](070-baseline/mac-3d-preflight.txt) · [Power record](070-baseline/mac-power.txt) · [Release manifest](../render.md#collecting-the-macos-release-data)

The retry on AC power also stopped before a strict 3D pair. When its quiet wait expired, other processes used 0.77 CPU cores and idle GPU use was 16%. The first 2D atlas cell stayed dirty through three fresh launches. The last used 1.04 foreign cores and reported 20% idle GPU use, over the suite limits of 0.5 cores and 10%. [3D AC preflight](070-baseline/mac-3d-ac-preflight.txt) · [2D AC preflight](070-baseline/mac-2d-ac-preflight.txt)

## Stock fixtures and packaged Pyre

The 640 × 360 2D fixture showed seven draw calls, zero GPU errors and zero late compiles in both runs. Its RGB hashes matched byte for byte. It submitted no texture writes in steady state. The WebGL 2 color target used 921,600 bytes. WebGPU drew directly to the canvas. The reports include a single frame's renderer CPU time. The stock example leaves timestamp queries disabled. [WebGPU report](070-baseline/2d-webgpu.json) · [WebGL 2 report](070-baseline/2d-webgl2.json) · [Frame](070-baseline/2d-webgpu.png)

The 640 × 360 physics2d playground passed its replay and snapshot continuation with digest `2616328434`, 182 events and 143 CCD hits on both backends. Its screenshot shows the live playground. The frames took different numbers of physics steps because the playground advances against the browser clock. The report's `timing` values describe the bundled solver workload, separate from the playground render. [WebGPU report](070-baseline/physics2d-webgpu.json) · [WebGL 2 report](070-baseline/physics2d-webgl2.json) · [WebGPU frame](070-baseline/physics2d-webgpu.png) · [WebGL 2 frame](070-baseline/physics2d-webgl2.png)

Pyre was built from StellarrActivities revision `5a78c3ae770a831eb35e968fb5a93581744ab22e` with its frozen lockfile. Its packaged renderer uses npm `zorzajs@0.6.0`. The fixture ran the same 448 × 252 volcano and painted matter in 24 warm-up frames and 72 measured frames, stepping the simulation once each frame. It captured after frame 96 using Pyre's three-times-upscaled Canvas2D composition and PNG encode. Both on-screen RGB hashes matched. [WebGPU report](070-baseline/pyre-webgpu.json) · [WebGL 2 report](070-baseline/pyre-webgl2.json) · [Frame](070-baseline/pyre-webgpu.png)

| Diagnostic measurement | WebGPU | WebGL 2 |
| --- | ---: | ---: |
| Simulation CPU mean (ms) | 11.596 | 11.006 |
| Raster and paint CPU mean (ms) | 3.889 | 3.497 |
| Color pass GPU mean (ms) | 0.095 | Unavailable |
| Texture uploads in 72 frames (bytes) | 32,514,048 | 32,514,048 |
| Render target memory (bytes) | 0 | 451,584 |
| Capped frame interval p99 (ms) | 33.4 | 33.5 |
| PNG capture (ms) | 11.6 | 7.5 |

These figures come from one fresh launch per backend during the Mac battery session. They are diagnostic measurements.

## 2D cross-engine diagnostics

All five prepared workloads matched decoded RGB across Canvas2D, Zorza and PixiJS 8.22.0. The comparison ran with a fresh profile per launch, on WebGPU and WebGL 2, using the same fixed screenshot frame. Each group ran one repetition on battery, so every paired verdict is incomplete. [Raw launch data](070-baseline/render2d-diagnostic.json)

| Animated atlas CPU mean (ms) | Zorza | PixiJS |
| --- | ---: | ---: |
| 1,000 sprites, WebGPU | 0.386 | 0.810 |
| 1,000 sprites, WebGL 2 | 0.137 | 0.213 |
| 10,000 sprites, WebGPU | 1.137 | 2.979 |
| 10,000 sprites, WebGL 2 | 3.022 | 1.242 |

Separate launches profiled the prepared full-surface gap. Canvas2D's `putImageData` includes its draw. The Zorza columns separate synchronous upload and subsequent render submission. The profile does not include colouring, GPU execution or presentation.

| Prepared surface and Zorza backend | Canvas2D paint (ms) | Zorza upload (ms) | Zorza submit (ms) |
| --- | ---: | ---: | ---: |
| 448 × 252, WebGPU | 0.038 | 0.396 | 0.127 |
| 896 × 504, WebGPU | 0.194 | 0.940 | 0.100 |
| 448 × 252, WebGL 2 | 0.075 | 0.081 | 0.063 |
| 896 × 504, WebGL 2 | 0.052 | 0.063 | 0.023 |

The extra synchronous CPU cost in these WebGPU launches occurred mainly inside texture writes. The measured WebGL 2 split leaves less difference to attribute. A quiet repeat is needed to establish an A/A margin for each workload. [Raw upload profiles and GPU pass times](070-baseline/render2d-diagnostic.json)

## Reproduction

Build the two stock fixtures from a clean `v0.6.0` checkout with `node tools/build.ts`. Use the current `tools/shot.ts` with the checkout's `dist` as `--root`. Select `examples/2d/index.html` with `fixture=1&hold=8` or `examples/physics2d/index.html` with `replay=1&bench=1`. Both captures use `--mode opaque --size 640x360 --frames 2` and an explicit `backend=webgpu` or `backend=webgl2` URL parameter.

In an isolated copy of the exact Pyre revision, run `pnpm install --frozen-lockfile` and `pnpm run build` inside `pyre`. Copy the three [Pyre fixture files](../render2d/pyre-fixture/) into its `dist` and use that directory as `--root` for `tools/shot.ts --page baseline.html --mode plain --size 448x252 --frames 2` with the chosen backend. The fixture selects and observes the requested renderer using an import mapping and leaves the packaged application sources as built.

For A/A and engine comparisons, use the [2D benchmark commands](../render2d/README.md) with the release checkout as `--engine-root`.

The legacy opaque-origin runner also reproduced the exact `surface448` hash on both hardware backends. Its native output matches the loopback runner used to host PixiJS, with RGB SHA-256 `7ca39f4242c8529f3934005e7d93ecf9fb21004e33f05ef319625eee3302a696`. [Opaque-origin diagnostic](070-baseline/render2d-opaque-diagnostic.json)

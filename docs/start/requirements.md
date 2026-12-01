# Requirements

What a player's browser needs, what a developer's machine needs, where the engine has been tested, and what is planned but not built. Read it before you promise a game to a platform.

## Browser

WebGPU is required. The renderer is a WebGPU renderer; there is no fallback backend today (a WebGL 2 tier is planned, below).

To find out before starting, `checkSupport()` (or `isWebGPUAvailable()`) makes the adapter request `createEngine` makes and reports one of these; `createEngine` throws an `EngineError` with the same reason and advice when it gets no adapter, and also when the canvas has no `webgpu` context:

| Status | What the player's browser lacks | What to do |
| --- | --- | --- |
| `insecure-context` | A secure context: browsers offer WebGPU only to pages served over `https://` or from `localhost` (`navigator.gpu` is missing on other pages). | Serve the game over `https://`; use `localhost` while developing. |
| `no-webgpu` | `navigator.gpu`: the browser is too old, has WebGPU switched off, or does not support it on that system yet. | Use a current browser with WebGPU switched on. |
| `no-adapter` | An adapter: hardware acceleration is off, the GPU or its driver is blocklisted, or the machine (a headless or virtual one) has no usable GPU. | Turn hardware acceleration on in the browser settings and update the GPU driver. Plain headless Chrome on Linux lands here or on `fallback-adapter`; for automated tests see [GPU testing](../development/gpu-testing.md). |
| `fallback-adapter` | A hardware adapter: only a software one is offered. The engine starts on it (`engine.caps.isFallbackAdapter`), far slower than on a GPU. | As for `no-adapter`, or tell the player the game will be slow. |

A game can call `checkSupport()` first and show its own page with `message` instead of the canvas ([API reference](../reference/api-reference.md#engine)).

Besides WebGPU the engine uses these browser features:

| Feature | Used for |
| --- | --- |
| `DecompressionStream('deflate-raw')` | Inflating pack sections. |
| `fetch` with a streamed body | `fetchPackStream` and `openPackStream` (a response without a body falls back to reading it whole). |
| `createImageBitmap` | Decoding the encoded images in a pack (PNG, JPEG, WebP). |
| Web Audio API | The [audio module](../guides/audio.md), which is optional and independent of the renderer. |
| Pointer, keyboard, gamepad and pointer-lock events | The [input module](../guides/input.md), also optional and independent. |

The [physics module](../guides/physics.md) uses no browser feature: it is plain TypeScript, with no WebAssembly, and runs under Node too.

Optional device features are requested whenever the adapter offers them and are never required: BC, ASTC and ETC2 texture compression, `timestamp-query`, `rg11b10ufloat-renderable` and `float32-filterable`. They are reported in `engine.caps`. Without `timestamp-query`, GPU timings in [stats](../reference/stats.md) are 0 and dynamic resolution watches missed display refreshes instead. Without `rg11b10ufloat-renderable`, the scene colour uses `rgba16float`. The device is created with the adapter's own limits for buffer size, storage-buffer binding size, 2D texture dimension, texture array layers and uniform-buffer binding size; bind-group layouts stay inside the default limits, so they never depend on that.

The canvas is opaque. A transparent canvas is planned (below).

## Where it has been tested

| Release | Tested in | Measured |
| --- | --- | --- |
| 0.1.0 | Chrome on Apple silicon | Yes. |
| 0.2.0 | Chrome 148 and Chrome for Testing 158 on Linux, with an NVIDIA GPU | Yes on that machine. Not measured on Apple silicon again; the architecture document marks the figures that rest on that. |
| 0.3.0 | Chrome 148 and Chrome for Testing 158 on Linux, with an NVIDIA GPU | Yes on that machine. Not measured on Apple silicon since 0.1.0. |
| 0.3.1 | The engine code of 0.3.0; only the package metadata and the docs changed | Not measured again. |

No other browser or operating system has been tested. The example pages are the test pages: run them in a browser you care about before relying on it ([quick start](quick-start.md)).

The tools that drive a browser (`tools/shot.ts` and `tools/bench.ts`) start Chrome through the DevTools protocol. On macOS plain headless Chrome renders on the real GPU. On Linux it has no WebGPU adapter, or only a software one, so the tools need a window inside a headless gamescope session; see [GPU testing](../development/gpu-testing.md).

## Developer machine

| Need | Detail |
| --- | --- |
| Node.js 24 or newer | `package.json` says `"node": ">=24"`. Node runs the `.ts` sources and tools directly. The contribution workflow runs on Node 26. The package a game installs is browser code, so this is about the tools and working on the engine. |
| Nothing else to install | No runtime or build-time packages and no WebAssembly. A TypeScript compiler is optional, for `node tools/typecheck.ts`, and is needed only to build the npm package (`node tools/build-package.ts`), which the publish workflow does with a compiler it installs for that run. |
| `ffmpeg` and `ffprobe` | Only for the audio tools in `tools/audio/`. |
| For a game that installs the package | `npm install zorzajs`. From 0.4.0 the npm package is JavaScript with declarations: any bundler, no TypeScript settings, and TypeScript 6.0 or newer for the types of the renderer. The npm releases before 0.4.0 and an install from a git tag are the sources: TypeScript 6.0 or newer with `allowImportingTsExtensions` and a bundler that compiles TypeScript in `node_modules`, such as Vite. An install from a git tag with npm 12 also needs `allow-git=root`. See [Installing](installing.md). |
| A glTF binary (GLB) | Only for packing; see the [pack guide](../guides/assets-and-packs.md). |

## Planned, not built

None of these is in 0.3.1. Most are written down in [ARCHITECTURE.md](../../ARCHITECTURE.md); the rows without a section have no design written down yet. Do not design a game around them yet.

| Feature | Status |
| --- | --- |
| Refractive glass (`KHR_materials_transmission`, `_volume`, `_ior`) | Planned. Its groundwork is built: the main pass can be split so that the colour of everything opaque is captured before blended items draw. The glass itself is not: the packer ignores these extensions with a warning, and such a material draws as plain PBR; a file that lists one of them as required is refused. [§20](../../ARCHITECTURE.md#20-custom-shaders-srcrender-shaders). |
| A second UV set (some textures on `TEXCOORD_1`) | Planned. [§8](../../ARCHITECTURE.md#8-assets). |
| Material animation (texture transforms moved by `KHR_animation_pointer`) | Planned. [§8](../../ARCHITECTURE.md#8-assets). |
| Hemisphere ambient light and a custom environment | Planned, no design written down yet. |
| The analytic sky, height fog and a moving sun | Planned (exponential squared distance fog is built: [Fog](../guides/fog.md)). [§17](../../ARCHITECTURE.md#17-atmosphere-sky-fog-and-a-moving-sun-srcrender). |
| Custom shaders and materials | Planned as a ladder of five rungs, from hook functions to raw WebGPU access; no rung is built. Only its groundwork is: the material feature word and the split main pass. [§20](../../ARCHITECTURE.md#20-custom-shaders-srcrender-shaders). |
| A reduced WebGL 2 compatibility tier for browsers without WebGPU | Planned: the same game code and packs, the core image (PBR, instancing, skinning, shadows, bloom), no compute shaders and no performance promises. Not scheduled. [§1](../../ARCHITECTURE.md#1-ground-rules), [§20](../../ARCHITECTURE.md#20-custom-shaders-srcrender-shaders). |
| A transparent canvas, for a scene composited over page content | Planned beside the compatibility tier, not scheduled. [§1](../../ARCHITECTURE.md#1-ground-rules). |
| Liquids | Planned, no design written down yet. |
| Particles: volume emitters, mesh particles, ribbons, a compute variant with world collisions, the `unlit` hook | Planned (billboard particles are built: [Particles](../guides/particles.md)). [§18](../../ARCHITECTURE.md#18-particles-srcfx-shadersparticleswgslts). |
| Vertex deformation | Planned. [§19](../../ARCHITECTURE.md#19-vertex-deformation-srcrender-shaders). |
| Levels of detail | Planned, no design written down yet. |
| Texture compression | Planned, no design written down yet. The BC, ASTC and ETC2 device features are requested and reported, but pack images (PNG, JPEG, WebP) are uploaded uncompressed. |
| Engine-drawn text and interface | Planned and optional. Games build their interface in HTML over the canvas; anchors pin elements to the scene. [§16](../../ARCHITECTURE.md#16-text-and-user-interface-srctext-srcui). |
| Networking and multiplayer | Not part of the engine's specification. |

## Restrictive embeds

Games are often embedded in a sandboxed frame with an opaque origin: no storage, workers only from `blob:` URLs, range requests that may be ignored, a strict content security policy. The engine runs anywhere WebGPU does, and its loading path is built for such frames: whole-file fetches, streaming, no `eval`, no custom request headers. The rules, and how to test them with `node tools/serve.ts --mode opaque`, are in the [embeds guide](../guides/restrictive-embeds.md). A sandbox may also lack pointer lock, the clipboard or wake lock; treat those as optional.

## Design targets

The engine is designed against these budgets for a small, mostly static scene ([ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules)). They are goals the benchmark suite checks, not guarantees for your content.

| Budget | High tier | Low tier |
| --- | ---: | ---: |
| Reference device | Apple M5 laptop, 2560x1664 | integrated GPU from about 2019, 1080p |
| GPU time per frame | 8 ms or less | 14 ms or less |
| JavaScript time per frame | 2 ms or less | 3 ms or less |
| Draw calls, main pass | 120 or fewer | 120 or fewer |
| Triangles in view | 600 000 or fewer | 300 000 or fewer |
| Texture memory | 256 MB or less | 96 MB or less |
| Download before the first playable frame | 20 MB or less | 12 MB or less |
| JavaScript allocations per frame in steady state | 0 | 0 |

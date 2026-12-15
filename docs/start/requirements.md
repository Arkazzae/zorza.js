# Requirements

What the player's browser needs, what your dev machine needs, where Zorza has been tested, and the budgets it aims for.

## Browser

> [!IMPORTANT]
> WebGPU requires a secure context (`https://` or `localhost`). Over plain HTTP, `navigator.gpu` is hidden and `checkSupport()` returns `insecure-context`.

Call `checkSupport()` (or `isWebGPUAvailable()`) before `createEngine()` if you want to know whether WebGPU will start. With the default `backend: 'auto'`, a browser without it starts on WebGL 2 instead. When `createEngine()` can't get a context on any backend it may use (or on the one you forced), it throws an `EngineError` with the matching reason and fix.

| Status | What's missing | What to do |
| --- | --- | --- |
| `ok` | Nothing; hardware WebGPU adapter available. | Start the engine. |
| `fallback-adapter` | Hardware adapter (`engine.caps.isFallbackAdapter === true`). The engine starts on software rendering, much slower. | Warn the player or suggest turning on hardware acceleration. |
| `insecure-context` | Secure context (`navigator.gpu` is hidden over plain HTTP). | Serve over `https://`, or use `localhost` during development. |
| `no-webgpu` | `navigator.gpu` (older browser, WebGPU disabled, or unsupported OS build). | Ask the player to update their browser or enable WebGPU. |
| `no-adapter` | Usable GPU adapter (hardware acceleration off, blocklisted driver, or headless Linux without Vulkan display). | Turn on hardware acceleration and update GPU drivers. For Linux testing, see [GPU testing](../development/gpu-testing.md). |

The 2D renderer (`zorzajs/2d`) can also run on WebGL 2, which does not need a secure context. With the default `backend: 'auto'`, it uses WebGL 2 when WebGPU can't start, and `checkBackendSupport()` predicts which backend it will pick. See [Backends](../reference/api/2d.md#backends). The 3D engine also defaults to `backend: 'auto'`: WebGPU where it starts, else its WebGL 2 renderer, which rejects the few features it does not draw yet when the scene loads. See [Backends](../reference/api/engine-and-scene.md#backends).

A 2D engine reports its supported pixel formats in `engine.textureFormats`. The four data formats use nearest sampling on WebGPU and WebGL 2. When bloom is requested, WebGL 2 uses an HDR target if `EXT_color_buffer_float` is available and otherwise uses an SDR emission path. Read `engine.bloomMode` to choose artwork or settings for that path. The data and shape fixtures also ran on Firefox's software WebGL 2 renderer. [2D API](../reference/api/2d.md) · [HDR and SDR fixture](../../bench/results/070-m7-bloom.md) · [Browser coverage](../../bench/results/070-linux.md)

On the same branch, 3D density grids must fit the backend's 3D texture dimension limit. Read `scene.volumeCaps` for the active scene before relying on HDR compositing, shadow maps or glass transport. A scene with glass transport also needs an HDR target, exact glass and enough texture samplers. A game that ships density in a pack needs a reader from this branch. [Density volumes](../reference/api/engine-and-scene.md#volumetric-media) · [Pack format](../reference/pack-format.md)

On Apple M5, the volume checks passed at low, medium, high and ultra quality on WebGPU and WebGL 2. With `EXT_color_buffer_float` disabled, WebGL 2 still drew the volume and clipped it against opaque depth at every tier. The scene reported SDR compositing and disabled glass transport and transparent-surface fading. The M5 tier and capability checks are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-baseline/mac-volume-tiers-044f4df.json`.

Beyond WebGPU, Zorza uses a handful of standard browser APIs:

| Feature | Used by |
| --- | --- |
| `DecompressionStream('deflate-raw')` | Inflating compressed `.bin` pack sections |
| `fetch` streaming (`response.body`) | `fetchPackStream` and `openPackStream` (falls back to `arrayBuffer()`) |
| `createImageBitmap` | Decoding PNG, JPEG, WebP, and canvas textures |
| Web Audio API | `zorzajs/audio` (optional, standalone) |
| Pointer, keyboard, gamepad, pointer lock | `zorzajs/input` (optional, standalone) |

`zorzajs/core`, `zorzajs/physics`, `zorzajs/physics2d`, `zorzajs/geometry`, and `zorzajs/asset` don't touch the DOM and run under Node too.

### Optional WebGPU features

The engine requests optional adapter features when available and exposes them on `engine.caps`, but never requires them. `timestamp-query` enables GPU timings in `engine.stats` and GPU-time dynamic resolution (without it, GPU timings report `0` and dynamic resolution watches missed display refreshes). `rg11b10ufloat-renderable` lets the HDR scene target use 32 bits per pixel instead of `rgba16float`. `float32-filterable` and BC/ASTC/ETC2 texture compression are also requested and reported; a pack's variants in a family the device samples load compressed (`engine.caps.bc`, `.astc`, `.etc2`, which WebGL 2 reports from its compressed texture extensions too).

Device creation asks for the adapter's real buffer and texture size limits, while bind-group layouts stay inside WebGPU's default limits.

## Restrictive embeds

Zorza is built to run inside opaque-origin sandboxed iframes (no storage, strict CSP, `blob:` workers without WebGPU, `Range` ignored outside media) and spawns no workers of its own. See [Restrictive embeds](../guides/restrictive-embeds.md) and test with `node tools/serve.ts --mode opaque`.

## Developer machine

| Tool | Requirement |
| --- | --- |
| Node.js | **24+** (`"node": ">=24"`) for repo tools and tests |
| Development dependencies | Run `npm ci` for tests, type-checking, architecture checks, and package builds |
| `ffmpeg` and `ffprobe` (optional) | Only for audio prep scripts in `tools/audio/` |
| Chrome + `gamescope` (Linux only) | For automated browser tests (`tools/shot.ts`) and benchmarks (`tools/bench.ts`); macOS uses headless Chrome directly |

## Tested environments

Desktop Chrome has been tested on Linux and macOS with WebGPU and WebGL 2. In early 0.7.0 checks, Safari 27 on Apple M5 passed seven WebGL 2 fixtures and 26 combined volume checks. Firefox on Linux ran selected WebGL 2 fixtures with software rendering. The installed package also fell back to hardware WebGL 2 in an opaque Chrome iframe when no WebGPU adapter was available. [Safari coverage](../../bench/results/070-safari.md) · [Linux coverage](../../bench/results/070-linux.md) · [Installed package and fallback](../../bench/results/070-m13-installed-2d.md)

## Reference budgets

Targets for a typical small, mostly static scene (these guide our benchmarks, not hard engine caps):

| Budget | High tier (2560×1664) | Low tier (1080p) |
| --- | ---: | ---: |
| GPU frame time | ≤ 8 ms | ≤ 14 ms |
| CPU frame time (JS) | ≤ 2 ms | ≤ 3 ms |
| Main-pass draw calls | ≤ 120 | ≤ 120 |
| Triangles in view | ≤ 600,000 | ≤ 300,000 |
| Texture memory | ≤ 256 MB | ≤ 96 MB |
| Initial playable download | ≤ 20 MB | ≤ 12 MB |
| Steady-state JS allocations / frame | 0 | 0 |
| Post-load shader compiles | 0 | 0 |

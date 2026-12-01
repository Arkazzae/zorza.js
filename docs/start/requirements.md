# Requirements

Browser capabilities, developer tools, tested platforms, and reference performance budgets.

## Browser

WebGPU is required. Call `checkSupport()` (or `isWebGPUAvailable()`) before `createEngine()` to detect missing support and display your own fallback screen. When `createEngine()` fails to obtain an adapter or canvas context, it throws an `EngineError` with the matching reason and remediation text.

| Status | Cause | Recommended action |
| --- | --- | --- |
| `ok` | Hardware WebGPU adapter available. | Start the engine. |
| `fallback-adapter` | Software adapter only (`engine.caps.isFallbackAdapter === true`). Engine starts, but runs much slower. | Warn the user or advise enabling hardware acceleration. |
| `insecure-context` | Page is not served in a secure context (`navigator.gpu` is hidden). | Serve over `https://` in production, or `localhost` during development. |
| `no-webgpu` | `navigator.gpu` is missing (older browser, WebGPU disabled, or unsupported OS/browser build). | Prompt the user to update their browser or enable WebGPU. |
| `no-adapter` | `navigator.gpu` exists, but no adapter is offered (hardware acceleration disabled, blocklisted driver, or headless Linux without Vulkan display). | Enable hardware acceleration and update GPU drivers. For Linux CI/testing, see [GPU testing](../development/gpu-testing.md). |

### Additional browser APIs

| Feature | Used by |
| --- | --- |
| `DecompressionStream('deflate-raw')` | Inflating compressed `.bin` pack sections |
| `fetch` streaming (`response.body`) | `fetchPackStream` / `openPackStream` (falls back to `arrayBuffer()` when absent) |
| `createImageBitmap` | Decoding PNG, JPEG, WebP, and canvas textures |
| Web Audio API | `zorzajs/audio` (optional, standalone) |
| Pointer, keyboard, gamepad, pointer lock | `zorzajs/input` (optional, standalone) |

`zorzajs/core`, `zorzajs/physics`, `zorzajs/geometry`, and `zorzajs/asset` require no browser DOM and run under Node as well.

### Optional WebGPU device features

Requested automatically when the adapter supports them, never required (exposed on `engine.caps`):

- `timestamp-query` — enables GPU pass timings in `engine.stats` and GPU-time dynamic resolution (without it, GPU timings report `0` and dynamic resolution tracks missed display refreshes).
- `rg11b10ufloat-renderable` — uses 32-bit HDR scene color instead of 64-bit `rgba16float`.
- `float32-filterable`, `texture-compression-bc`, `texture-compression-astc`, `texture-compression-etc2` — requested and reported on `engine.caps`.

The engine requests the adapter's own limits for buffer size, storage binding size, 2D texture dimensions, array layers, and uniform binding size, while keeping all bind-group layouts within WebGPU default limits.

## Restrictive embeds

Zorza.js is designed to run inside opaque-origin sandboxed iframes (no storage, strict CSP, `blob:` workers only, no HTTP Range requests for non-media). See [Restrictive embeds](../guides/restrictive-embeds.md) and test locally with `node tools/serve.ts --mode opaque`.

## Developer machine

| Tool | Requirement |
| --- | --- |
| Node.js | **24+** (`"node": ">=24"` in `package.json`) for repository CLI tools and tests |
| TypeScript (optional) | **6.0+** for `node tools/typecheck.ts` and `node tools/build-package.ts` |
| `ffmpeg` / `ffprobe` (optional) | Only for audio asset tools under `tools/audio/` |
| Chrome + `gamescope` (Linux only) | For automated browser tests (`tools/shot.ts`) and benchmarks (`tools/bench.ts`); macOS uses headless Chrome directly |

## Tested environments

- **Linux desktop (NVIDIA GPU):** Chrome 148 and Chrome for Testing 158 (via `tools/chrome-gamescope.sh`).
- **macOS (Apple silicon):** Verified on 0.1.0; not re-benchmarked on recent commits.

Other browsers and operating systems have not been systematically tested yet. Run the example pages under `examples/` on any target browser before shipping.

## Reference budgets

Design targets for a typical small, mostly static game scene (checked by the benchmark suite, not hard engine caps):

| Budget | High tier (M5 laptop, 2560×1664) | Low tier (~2019 iGPU, 1080p) |
| --- | ---: | ---: |
| GPU frame time | ≤ 8 ms | ≤ 14 ms |
| CPU frame time (JS) | ≤ 2 ms | ≤ 3 ms |
| Main-pass draw calls | ≤ 120 | ≤ 120 |
| Triangles in view | ≤ 600,000 | ≤ 300,000 |
| Texture memory | ≤ 256 MB | ≤ 96 MB |
| Initial playable download | ≤ 20 MB | ≤ 12 MB |
| Steady-state JS allocations / frame | 0 | 0 |
| Post-load shader compiles | 0 | 0 |

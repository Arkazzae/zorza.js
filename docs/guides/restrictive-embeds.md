# Running in restrictive embeds

Games are often embedded in a sandboxed iframe with an opaque origin by a platform that hosts them. This page says what such a frame takes away, what the engine does about it, what your game must do, and how to test it. For someone shipping to a host rather than to a page of their own.

The rules and their measurements are in [ARCHITECTURE.md §14](../../ARCHITECTURE.md#14-running-in-restrictive-embeds). They were measured in Chrome 158 on an Apple M5, where WebGPU, BC, ASTC and ETC2 textures, `rg11b10ufloat` rendering and `timestamp-query` all worked on the main thread. Treat improvements in a host as optional and detect them at run time; deployed hosts lag behind.

## What such a frame is like

| Property | Consequence |
| --- | --- |
| Opaque origin (`sandbox` without `allow-same-origin`) | No `localStorage`, `sessionStorage`, IndexedDB or cookies. Every request is cross-origin. |
| Workers only from `blob:` URLs, which are not secure contexts | A worker has no WebGPU, WebCodecs, `crypto.subtle` or OPFS. A worker started from a file URL throws. |
| No `SharedArrayBuffer`, no WASM threads | Workers talk through `postMessage` with transferables. |
| A strict CSP | No `eval`, no `new Function`, no `import(blob:)`, no `fetch(blob:)`. Scripts come from the launch directory. |
| `Range` honoured only for audio and video | Every other file comes back whole with status 200, and `Content-Range` is not readable. |
| No HTTP cache reuse (`no-store`) | Every launch downloads everything; the same URL fetched twice is downloaded twice. |
| Files served uncompressed | No `Content-Encoding`, no Brotli or zstd streams in the browser. |
| The base path may contain a per-launch key | A hard-coded absolute path breaks. |
| Pointer lock, the clipboard and wake lock may be denied | Fullscreen and gamepads may work. |
| `performance.now()` is 0.1 ms, GPU timestamps 65.5 microseconds | Average timings over many frames. |
| The host may revoke access to the page's files soon after the embedding page stops hearing from it (60 s in the measured host) | Finish loading without long main-thread stalls. |

## What the engine does for you

- The GPU device and all command submission run on the main thread. The engine starts no worker, uses no storage, no `eval`, no `new Function`, no `SharedArrayBuffer`.
- The device is created with the adapter's own limits for buffer size, storage-buffer binding size, 2D texture size, texture array layers and uniform-buffer binding size (the defaults are far below: a 2D texture of 8192 against 16384, a buffer of 256 MiB against 4 GiB). Bind-group layouts stay inside the default limits, so they never depend on that.
- Packs are fetched whole and read as a stream; the table of contents is at the front, so no range request is needed ([assets guide](assets-and-packs.md#no-range-requests)). Sections are compressed with `deflate-raw`, which the browser decompresses itself, instead of relying on `Content-Encoding`.
- The [look helper](input.md#look) detects a refused pointer lock and falls back to drag, so code does not branch on it.
- The audio module creates its context lazily, handles `suspended`, and resumes on the first gesture ([audio guide](audio.md)).
- Shaders are strings in the bundle, pipelines are compiled with `createRenderPipelineAsync` before the first frame, and nothing is compiled afterwards (`stats.lateCompiles` stays 0).

## What your game must do

- **Build every URL from `import.meta.url` or a relative path.** The base path may contain a per-launch key. The examples do `new URL('./level.bin', import.meta.url).href`.
- **Never fetch the same URL twice.** Keep what you loaded in memory for the session. Keep downloads small: split the game into packs of at most 16 MiB and fetch them in priority order ([assets guide](assets-and-packs.md)).
- **Send no custom request headers.** A preflighted request is rejected. Fetch whole files and stream them.
- **Use workers only for work that needs no GPU**: fetching, decompression, WebAssembly, image decoding, simulation. Start them through one helper: try `new Worker(fileURL, { type: 'module' })`, and on a `SecurityError` fall back to a classic worker started from a `blob:` URL whose bootstrap `import()`s the absolute module URL (file-URL workers throw in an opaque-origin frame, and module blob workers never start). Keep `copyExternalImageToTexture` and all submission on the main thread.
- **Read a `Blob` with its own methods** (`blob.arrayBuffer()`, `createImageBitmap(blob)`), not through `fetch(blob:)`. Ship audio worklet processors as files.
- **Do not depend on storage.** There is none in the frame.
- **Treat pointer lock, the clipboard and wake lock as optional.**
- **Finish loading without long main-thread stalls.**

## Testing in a sandbox

`tools/serve.ts` reproduces such a frame; `opaque` is its default mode.

```sh
node tools/build.ts
node tools/serve.ts --mode opaque        # http://localhost:4180/?page=examples/viewer/index.html&scene=materials
node tools/serve.ts --mode origin        # the same page on its own origin, http://<label>.frames.localhost:4180
```

| Mode | What it reproduces |
| --- | --- |
| `opaque` | A shell page frames your page in an iframe with `sandbox="allow-scripts allow-forms allow-presentation allow-downloads"`: an opaque origin, no pointer lock, a CSP with `default-src 'none'` that allows scripts, styles, images, media, fonts and connections only from the launch directory (and `blob:` workers), `no-store` caching, and `Range` honoured for audio and video only. |
| `origin` | A sandbox on a dedicated origin with `allow-same-origin`; every file needs a partitioned launch cookie. |
| `plain` | No sandbox. Use it for quick looks, not for verification. |

`--ranges all` lifts the range restriction to test a range-reading path; `--connects host,host` adds hosts the framed page may load from and connect to. `GET /_serve/stats` returns the request counts, including how many `Range` requests were answered whole; `tools/shot.ts` reports files requested twice in its `requests` output, so a double fetch shows up in a test run. `tools/shot.ts` runs pages in the `opaque` mode unless told otherwise, which is the point: [GPU testing](../development/gpu-testing.md).

# Running in restrictive embeds

Game portals and preview hosts often put your page inside an opaque-origin sandbox iframe (`sandbox` without `allow-same-origin`). That strips away storage, HTTP caching, `Range` requests on non-media files, `SharedArrayBuffer`, and `eval`, and turns every fetch cross-origin.

## What an opaque-origin iframe takes away

| Host restriction | Consequence |
| --- | --- |
| `sandbox` without `allow-same-origin` | No `localStorage`, `sessionStorage`, IndexedDB, or cookies; every request is cross-origin |
| Workers via `blob:` only (not secure contexts) | Workers lack WebGPU, WebCodecs, `crypto.subtle`, and OPFS; file-URL workers throw |
| No `SharedArrayBuffer` or WASM threads | Workers talk via `postMessage` and transferables only |
| Strict CSP | No `eval`, `new Function`, `import(blob:)`, or `fetch(blob:)`; scripts load only from the launch dir |
| `Range` honored only for audio/video | Non-media files return full 200 responses; `Content-Range` is unreadable |
| `Cache-Control: no-store` | No HTTP cache reuse; fetching a URL twice downloads it twice |
| Uncompressed responses | No `Content-Encoding` (Brotli or zstd) from the host |
| Launch-keyed base path and idle timeout | Hard-coded root URLs break; long main-thread load stalls can expire file access |
| Restricted browser APIs | Pointer lock, clipboard, and wake lock may be denied; timers coarsen (`0.1 ms` CPU, `65.5 µs` GPU) |

## What Zorza already handles

The engine keeps `GPUDevice`, texture copies, and command submission on the main thread, starts no workers, uses no storage or `eval`, and asks for the adapter's real texture and buffer limits. `.bin` packs put their table of contents at byte 32 and compress sections with `deflate-raw`, so sequential streaming works without `Range` headers or `Content-Encoding`. `createLook` falls back to drag automatically when pointer lock is denied, `createAudio` unlocks on the first gesture, and shaders compile from bundled strings before frame one.

## What your game code needs to do

> [!WARNING]
> Sandboxed hosts send `Cache-Control: no-store` and reject custom fetch headers. Never fetch the same URL twice (cache in memory and keep `.bin` packs `≤ 16 MiB`), never attach custom HTTP headers, and always resolve asset URLs relative to `import.meta.url` instead of root-relative `/assets/...` paths.

- Build with relative URLs. Hosts serve your build from a launch-keyed directory, and their CSP allows scripts only from it. Vite's default `base: '/'` writes root-relative `/assets/...` URLs, which the CSP blocks, so the game never starts. Set `base: './'` in `vite.config.js` (other bundlers: a relative public path, such as webpack's `output.publicPath: 'auto'`). Measured with the installed package and Vite 8.4.0 in `tools/serve.ts --mode opaque`: the default build is blocked before any script runs, while the `base: './'` build starts on WebGPU, and on WebGL 2 when WebGPU is unavailable.
- Read `Blob`s with `blob.arrayBuffer()` or `createImageBitmap(blob)`, never `fetch(blob:)`.
- If you spawn workers for non-GPU work (decoding, simulation), try `new Worker(fileUrl, { type: 'module' })` and fall back on `SecurityError` to a classic `blob:` worker calling `import(absoluteUrl)`. Ship audio worklets as static files.
- Don't block the main thread for long stretches during load, and treat storage, pointer lock, clipboard, and wake lock as optional.

## Testing locally

`tools/serve.ts` defaults to `opaque` mode so you can catch embed bugs during development:

```sh
node tools/build.ts
node tools/serve.ts --mode opaque   # http://localhost:4180/?page=examples/viewer/index.html&scene=materials
node tools/serve.ts --mode origin   # dedicated origin with a partitioned launch cookie
node tools/serve.ts --mode plain    # no sandbox (quick dev only)
```

Pass `--ranges all` to lift the range restriction or `--connects host1,host2` to whitelist extra CSP hosts. Check `GET /_serve/stats` (or `requests.repeated` in `tools/shot.ts` JSON output) to make sure no file gets fetched twice. `tools/shot.ts` runs in `opaque` mode by default.

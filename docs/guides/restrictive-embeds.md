# Running in restrictive embeds

How Zorza.js behaves inside opaque-origin sandboxed iframes (strict CSP, no storage, no HTTP cache, ignored `Range` headers), what your game code must follow, and how to test locally.

## Constraints of an opaque-origin iframe

| Host restriction | Consequence |
| --- | --- |
| `sandbox` without `allow-same-origin` | No `localStorage`, `sessionStorage`, IndexedDB, or cookies; every fetch is cross-origin |
| Workers via `blob:` only (not secure contexts) | Workers lack WebGPU, WebCodecs, `crypto.subtle`, and OPFS; file-URL workers throw |
| No `SharedArrayBuffer` / WASM threads | Workers communicate via `postMessage` + transferables only |
| Strict CSP | No `eval`, `new Function`, `import(blob:)`, or `fetch(blob:)`; scripts load only from launch dir |
| `Range` honored only for audio/video | Non-media files return full 200 responses; `Content-Range` is unreadable |
| `Cache-Control: no-store` | Zero HTTP cache reuse; fetching a URL twice downloads it twice |
| Uncompressed responses | No `Content-Encoding` (Brotli/zstd) from the host |
| Per-launch base path & idle revocation | Hard-coded root paths break; long main-thread load stalls can expire file access |
| Restricted browser APIs | Pointer lock, clipboard, and wake lock may be denied; timers are coarse (`0.1 ms` CPU, `65.5 µs` GPU) |

## What the engine handles automatically

- Keeps `GPUDevice`, texture copies, and command submission on the main thread; uses no workers, no storage, no `eval`, and no `SharedArrayBuffer`.
- Requests the adapter's real texture/buffer limits while staying within default bind-group limits.
- Streams `.bin` packs sequentially with the TOC at byte 32 and internal `deflate-raw` compression (zero Range requests, zero reliance on `Content-Encoding`).
- `createLook` detects denied pointer lock and falls back to drag automatically.
- `createAudio` initializes lazily and unlocks on the first gesture.
- Shaders bundle as strings and compile asynchronously before frame 1 (`lateCompiles === 0`).

## Rules for your game code

- **Resolve every URL from `import.meta.url` or relative paths:** `new URL('./level.bin', import.meta.url).href`.
- **Fetch every URL at most once:** Cache loaded bytes in memory; split packs to `≤ 16 MiB` and load in priority order.
- **Send no custom HTTP request headers:** Avoid triggering CORS preflights.
- **Read `Blob`s directly:** Use `blob.arrayBuffer()` or `createImageBitmap(blob)`, never `fetch(blob:)`.
- **Workers (if you use them):** Run only non-GPU work (fetch, decode, simulation). Try `new Worker(fileUrl, { type: 'module' })`, and on `SecurityError` fall back to a classic `blob:` worker calling `import(absoluteUrl)`. Ship audio worklets as static files.
- **Avoid blocking load stalls** and treat storage, pointer lock, clipboard, and wake lock as optional.

## Testing locally

`tools/serve.ts` defaults to `opaque` mode, matching a restrictive host iframe:

```sh
node tools/build.ts
node tools/serve.ts --mode opaque   # http://localhost:4180/?page=examples/viewer/index.html&scene=materials
node tools/serve.ts --mode origin   # isolated origin with partitioned launch cookie
node tools/serve.ts --mode plain    # no sandbox (quick dev only)
```

- Pass `--ranges all` to test range requests, or `--connects host1,host2` to whitelist extra CSP origins.
- Check `GET /_serve/stats` (or `requests.repeated` in `tools/shot.ts` JSON output) to verify zero duplicate fetches. `tools/shot.ts` runs in `opaque` mode by default.

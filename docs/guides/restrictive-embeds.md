# Running in restrictive embeds

Game portals and preview hosts often run your page in an iframe sandboxed without `allow-same-origin`. To run there, build with a relative base, load assets by relative URL, and fetch each file once.

Build with a relative base. In `vite.config.js`:

```js
export default { base: './' };
```

With Vite's default `base: '/'`, the build loads `/assets/...` by root-relative URLs. The host's CSP blocks them, and the game never starts. With webpack, set `output.publicPath: 'auto'`. A project made by `npx zorzajs init` already builds with `vite build --base ./`.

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

The engine needs no settings for a sandboxed host:

- In 2D, pass a `Blob` or a `data:` URL directly to `engine.loadTexture`. The engine decodes either without a fetch.
- It uses no storage or `eval`, and needs no worker. `loadGlb` and `fetchPack` start one, and where the host refuses it they do the work on the page's thread and write a warning to the console.
- It asks for the adapter's real texture and buffer limits.
- `fetchPackStream` streams a `.bin` pack without `Range` or `Content-Encoding` headers ([pack layout](../architecture/assets-and-packs.md)).
- `createLook` falls back from pointer lock to drag when the lock is denied.
- `createAudio` unlocks on the first gesture.

How the engine keeps the GPU on the main thread and compiles its shaders is in [Lifecycle and embeds](../architecture/lifecycle-and-embeds.md).

## What your game code needs to do

Resolve every asset URL against `import.meta.url`, send no custom headers, and keep what you fetched:

```ts
import { fetchPackStream } from 'zorzajs';

const url = new URL('./level.bin', import.meta.url).href; // relative to the build, not /assets/...
const pack = await fetchPackStream(url);                  // keep `pack`; do not fetch the URL again
```

The host sends `Cache-Control: no-store`, so a second fetch downloads the file again. A custom header triggers a CORS preflight, which the host rejects. Keep each `.bin` pack at or under 16 MiB; `npx zorzajs pack` warns above that.

Read a `Blob` with `blob.arrayBuffer()` or `createImageBitmap(blob)`, never with `fetch(blob:)`.

For workers that do no GPU work, such as decoding or simulation, try a module worker first. On `SecurityError`, fall back to a classic `blob:` worker that imports the file:

```ts
const url = new URL('./sim.js', import.meta.url);
let worker: Worker;
try {
  worker = new Worker(url, { type: 'module' });
} catch (e) {
  if (!(e instanceof DOMException && e.name === 'SecurityError')) throw e;
  const boot = `import(${JSON.stringify(url.href)});`;
  worker = new Worker(URL.createObjectURL(new Blob([boot], { type: 'text/javascript' })));
}
```

Ship audio worklets as static files. Avoid long main-thread stalls during load. Treat storage, pointer lock, clipboard and wake lock as optional: in an opaque-origin frame, `self.origin` is `'null'`.

## Testing locally

The test server, `tools/serve.ts`, ships only in a clone of the repository, not in the npm package. In a clone, it frames a page the way a sandboxed host does. `opaque` is its default mode:

```sh
node tools/build.ts
node tools/serve.ts --mode opaque   # http://localhost:4180/?page=examples/viewer/index.html&scene=materials
node tools/serve.ts --mode origin   # dedicated origin with a partitioned launch cookie
node tools/serve.ts --mode plain    # no sandbox (quick dev only)
```

To test your own game, build it and pass its output folder as `--root`, then open `http://localhost:4180/` and pick your page:

```sh
node tools/serve.ts --mode opaque --root /path/to/my-game/dist
```

Pass `--ranges all` to lift the range restriction, or `--connects host1,host2` to allow extra CSP hosts. `GET /_serve/stats` gives `requests` for each file: every count should be `1`. `tools/shot.ts` runs in `opaque` mode by default and reports repeats as `requests.repeated`.

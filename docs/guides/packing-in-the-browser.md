# Packing in the browser

> [!WARNING]
> `zorzajs/pack` is experimental in 0.8.1. Its names and options may change in a later minor release.

`zorzajs/pack` is the asset packer as a library. An editor, a viewer or a game's upload form can turn a `.glb` into a pack in the page and draw it at once, without a build step, a server, WebAssembly or anything to configure. The packer decodes PNG textures and compresses sections with its own inflate and deflate. For packs you ship with a game, keep using `npx zorzajs pack` ([Assets and packs](assets-and-packs.md)): it runs the same packer with Node's zlib. Every option and its CLI flag are in the [Packer API](../reference/api/packer.md).

## Load a .glb from an address

`loadGlb` fetches the file, packs it on a worker and opens the pack. The page keeps drawing while the file packs.

```ts
import { loadGlb } from 'zorzajs/pack';

const hero = await loadGlb('models/hero.glb');
const scene = await engine.createScene({ models: { hero } });
const actor = scene.add('hero');
const first = actor.clips[0];
if (first) actor.play(first);
```

With an existing engine, this loads textures for the current device. To inspect the model without a scene, use `await hero.pack.content([hero.name])` if the pack includes image fallbacks.

`loadGlb` starts its own module worker and terminates it before it returns. If the page cannot start it, the file packs on the page's thread and the console gets one warning. A strict CSP, a sandboxed iframe or a build by esbuild causes that: pass a pool of your own worker as `{ worker: pool }` ([below](#packing-on-workers)). The [Packer API](../reference/api/packer.md#loadglb) lists its options and errors.

## From a dropped file to a model on screen

```ts
import { createEngine, placeModel, type Scene } from 'zorzajs';
import { openPack } from 'zorzajs/asset';
import { buildPack, GlbError } from 'zorzajs/pack';

const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const engine = await createEngine(canvas);
const camera = engine.createCamera({ position: [3, 2, 4] });
engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
let shown: Scene | null = null;

canvas.addEventListener('dragover', (event) => event.preventDefault());
canvas.addEventListener('drop', async (event) => {
  event.preventDefault();
  const file = event.dataTransfer?.files[0];
  if (!file) return;
  let packed;
  try {
    packed = buildPack([{ file: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }]);
  } catch (error) {
    // The packer names the file and what it cannot use, for example an extension it rejects.
    if (error instanceof GlbError) { console.error(error.message); return; }
    throw error;
  }
  for (const warning of packed.warnings) console.warn(warning);

  const pack = await openPack(packed.bytes);
  const content = await pack.content();
  const scene = await engine.createScene({
    meshes: content.meshes,
    textures: content.textures,
    materials: content.materials,
    statics: placeModel(content, pack.toc.models[0].name, [0, 0, 0]),
    lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
  });
  engine.stop();
  shown?.destroy();
  shown = scene;
  engine.start(scene, camera);
});
```

`buildPack` takes several files at once (`[{ file, bytes }, …]`), one model each, and the options of the CLI: `compress: ['bc']` stores BC7 and BC5 variants beside the PNG textures, `impostor` bakes a distant level, `nodes` keeps nodes a game moves. `packed.bytes` is an ordinary pack: save it (a download link, `showSaveFilePicker`) or upload it, and load it later with `fetchPackStream` like any other.

## What differs from the CLI

A pack made in the page reads the same as the pack `npx zorzajs pack` makes from the same file: the same models, meshes, materials, textures, clips and decoded sections, and the same warnings. With the default package condition the browser shows [warning codes](../reference/api/packer.md#errors), while the CLI and development build show the complete messages. Its bytes differ where compression differs: the stored sections, their checksums and offsets, and the PNG file (and its hash in the TOC) of an impostor atlas. The packer's own compressor writes smaller sections than Node's zlib at the same settings (1.3 % over the 42 glTF sample models of the quality suite). `examples/pack-in-browser-check` packs three GLBs in Chrome and compares the result with the CLI's, section by section.

The CLI also does what a page does with its own code: it reads and writes files by path, writes one pack per `--group`, and warns about packs over 16 MiB. Every input packs in the page as with the CLI, KTX2 files supercompressed with Zstandard included: the packer decompresses them with its own Zstandard decoder unless you pass one as `codecs.zstdDecompress`.

## Time and memory

`buildPack` is synchronous: while it runs, the page does not draw or respond. A small model packs in well under a second; large files take longer (to keep the page running, [pack on workers](#packing-on-workers)):

| Input (reference desktop CPU, packer's built-in codecs) | Pack | Time | Memory added |
| --- | --- | --- | --- |
| 10 MiB GLB with 2048² PNG textures (BoomBox), no options | 10 MiB | 0.2 s | 4 MiB |
| 13 MiB GLB of two dense sculptures (a part of the `load` benchmark scene), no options | 8.9 MiB | 1.1 s | 67 MiB |
| 0.3 MiB GLB that packs into 9.4 MiB (MetalRoughSpheresNoTextures: 123 primitives over 78 accessors) | 9.4 MiB | 2.7 s | 110 MiB |
| The 10 MiB GLB with `compress: ['bc']` | 16.8 MiB | 16 s | 285 MiB |
| The 13 MiB GLB with `compress: ['bc']` | 17.7 MiB | 11 s | 309 MiB |

Memory added is the rise of the process's peak resident memory while it packed. The page in `examples/pack-in-browser-check` (three small GLBs, with BC variants and an impostor) packs in about 0.6 s in Chrome. Block compression is the slow part: it decodes every PNG texture to 4 bytes a texel (64 MiB for a 4096² texture) and encodes BC7 or BC5 for each level of its mip chain. For large files, or with `compress`, pack on workers (below). Each pack section holds at most 1 GiB, and an inflated PNG at most 1 GiB.

A small file can ask for far more than its size: a count with no bytes behind it, nodes that place one mesh thousands of times, a PNG of one flat color, a clip whose last key is years away. The packer charges each file for what it allocates and loops over, and refuses it with a `GlbError` past its [budget](../reference/api/packer.md#budget). By default the budget grows with the file, from 256 MiB and 8.4 million steps up to 2 GiB and 2^30 steps. A page that packs files from users should set its own, smaller one:

```js
const packed = buildPack([{ file: file.name, bytes }], { budget: { bytes: 160 * 2 ** 20, steps: 2 ** 25 } });
```

That keeps one file under 160 MiB of arrays and 33.5 million loop iterations. Measured under Node 26, a step of block compression takes about 0.3 µs (BoomBox's BC variants: 50 million steps in 16 s) and a step of geometry about 0.1 µs (MetalRoughSpheresNoTextures: 31 million steps in 2.7 s), so such a file takes about 10 s at most. That budget packs every glTF sample model of the quality suite without options: the most any needed was 149 MiB and 31.5 million steps (MetalRoughSpheres and MetalRoughSpheresNoTextures). BC variants of large textures, or an impostor, need more: the [reference](../reference/api/packer.md#budget) lists what the sample models needed. Catch the `GlbError` and show its message, which names the file, what asked for how much, and the option to raise.

## Packing on workers

`createPackWorkers` runs the same build on workers the page makes, and spreads the block encoding over all of them, so the page keeps drawing and answering while it packs. Put the worker entry in a module of your own, beside the code that starts it (with Vite, `new URL('./pack-worker.ts', import.meta.url)` bundles it):

```ts
// pack-worker.ts
import 'zorzajs/pack/worker';
```

```ts
// pack-worker.ts — runs inside each dedicated browser Worker:
import 'zorzajs/pack/worker';
// For Node workers or custom message channels, import { servePack } from 'zorzajs/pack/worker' and call servePack(scope).
```

```ts
import { createPackWorkers, GlbError } from 'zorzajs/pack';

const workers = Array.from({ length: Math.min(4, navigator.hardwareConcurrency) }, () =>
  new Worker(new URL('./pack-worker.ts', import.meta.url), { type: 'module' }));
const packer = createPackWorkers(workers, {
  // The pool lets a failed worker go; ending it is yours.
  onWorkerError: (index, error) => { console.warn(`pack worker ${index}`, error); workers[index].terminate(); },
});

async function pack(file: File) {
  try {
    return await packer.build([{ file: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }], { compress: ['bc'] });
  } catch (error) {
    if (error instanceof GlbError) { console.error(error.message); return null; }
    throw error;
  }
}
```

`build` resolves to the pack `buildPack` makes of the same inputs and options, byte for byte, with the same warnings, and refuses an input with the same `GlbError`. It copies the input bytes; `transferInputs: true` moves them instead and leaves your buffers empty. A worker that fails is reported through `onWorkerError` and its work is done again by another; if the worker that holds the build fails, or none is left, `build` is refused with a `PackError`. A builder that stops with an error that is not a `GlbError` or `PackError` is not reported at once: the build starts again on another worker, once, and the first is reported only if the second prepares the build. If the second stops the same way, the build is refused and both workers stay. With `transferInputs`, or one worker, the build cannot start again, and is refused. The pool stops using a failed worker but does not end it, and whatever that worker keeps posting waits in the page's memory until it is terminated: terminate it in `onWorkerError`, as above. The development build warns once when a pool is made without `onWorkerError`. Nothing falls back to the page's thread. When the page is done packing, call `packer.dispose()` and terminate the workers; a new pool needs new workers.

Running `createPackWorkers` with four workers cuts multi-texture block-compression time roughly in half compared to single-threaded `buildPack` and keeps main-thread stalls to a few milliseconds.

Nothing here needs `SharedArrayBuffer` or cross-origin isolation. `createPackWorkers` makes no worker, so a page under a strict CSP packs on its own workers too. A page in an opaque-origin iframe (sandboxed without `allow-same-origin`) can start workers from `blob:` URLs only, and Chrome refuses a module worker from a `blob:` URL there. Start each as a classic `blob:` script that imports the worker entry by its absolute URL and holds the messages that arrive before the entry serves, as `examples/pack-worker-check` does:

```ts
const entry = new URL('./pack-worker.js', import.meta.url).href; // the built worker module
const source = `const held = [], hold = (event) => held.push(event.data);
addEventListener('message', hold);
import(${JSON.stringify(entry)}).then(() => {
  removeEventListener('message', hold);
  for (const data of held) dispatchEvent(new MessageEvent('message', { data }));
}, (error) => setTimeout(() => { throw error; }));`;
const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
```

The page's CSP must allow `blob:` in `worker-src` and the entry's URL in `script-src`, and the entry and its modules must be served with `Access-Control-Allow-Origin`, since every request from an opaque origin is cross-origin.

Memory moves with the work. `buildPack` holds one texture's decoded pixels at a time; on workers, the worker that builds decodes every texture in turn and hands its levels to the page in batches of bands, which wait there until a worker is free: at the worst every texture's levels at once, up to about 5.3 bytes a texel of each texture's largest level for each variant format, and the blocks that come back. The page refuses a build whose batches pass the sum of the inputs' [budgets](../reference/api/packer.md#budget), and never one that `buildPack` would pack with the same budget. A worker that stays silent for `timeoutMs` (two minutes by default) counts as failed: the worker that builds is silent while it reads the files and while it decodes each texture, so raise it for very large inputs on slow devices. The [Packer API](../reference/api/packer.md#packing-on-workers) has the options and the rules.


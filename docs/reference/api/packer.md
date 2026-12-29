# Packer API

> [!WARNING]
> `zorzajs/pack` is experimental in 0.8.0. Its names and options may change in a later minor release. The pack it writes is the stable `ZRZ1` format that `zorzajs/asset` reads.

`buildPack` turns GLB files into one `.bin` pack. It runs in a browser, a worker or Node, with nothing to install or configure and no WebAssembly, and it is the packer that `npx zorzajs pack` runs.

```ts
import { buildPack } from 'zorzajs/pack';
import { openPack } from 'zorzajs/asset';

const glb = new Uint8Array(await (await fetch('crate.glb')).arrayBuffer());
const { bytes, warnings } = buildPack([{ file: 'crate.glb', bytes: glb }], { compress: ['bc'] });
for (const warning of warnings) console.warn(warning);
const pack = await openPack(bytes);
```

Open the result with [`openPack`](pack-reader.md), from `zorzajs/asset` or `zorzajs`. To keep the page's thread free, build on workers with [`createPackWorkers`](#packing-on-workers). [`loadGlb`](#loadglb) fetches one file, packs it on a worker and opens the pack in one call. The [packing in the browser guide](../../guides/packing-in-the-browser.md) goes from a dropped file to a loaded model, with the limits of time and memory.

## Exports

| Export | Kind | What it is |
| --- | --- | --- |
| [`loadGlb`](#loadglb) | function | Fetches a `.glb`, packs it on a worker and opens the pack. |
| [`LoadGlbOptions`](#loadglb) | interface | `{ worker?, pack?, signal? }`. |
| [`LoadedModel`](#loadglb) | interface | `{ name, pack, warnings, events }`: what `loadGlb` resolves to. |
| `ModelEvent` | interface | `{ clip, time, name }`: an event at `time` seconds into a clip of the model. |
| [`glbFromGltf`](#glbfromgltf) | function | Assemble JSON and explicitly resolved resources into a GLB. |
| `GltfOptions` | interface | Resource resolver, byte limit and abort signal. |
| [`buildPack`](#buildpack) | function | Packs GLB files into one pack, synchronously. |
| [`PackInput`](#packinput) | interface | One GLB and what to make of it. |
| [`PackBuildOptions`](#packbuildoptions) | interface | Options for the whole pack. |
| [`PackResult`](#packresult) | interface | `{ bytes, toc, stats, warnings }`. |
| `PackStats` | interface | What went into the pack (`PackResult.stats`). |
| [`PackBudget`](#budget) | interface | `{ bytes?, steps? }`: what packing one input file may cost. |
| [`PackCodecs`](#codecs) | interface | Compression functions used in place of the packer's own: `deflateRaw`, `inflate`, `zstdDecompress`. |
| `DeflateSettings` | interface | `{ level, memLevel }`, which the packer passes to `deflateRaw`: `level` 0 to 9, `memLevel` 1 to 9, as in zlib. |
| [`encodeJob`](#encodejob) | function | Encodes the blocks of one mip level. |
| `EncodeJob` | interface | One mip level to encode: `{ format, rgba, width, height, channels, name?, level? }`. |
| `EncodeRunner` | type | `(jobs: readonly EncodeJob[]) => Uint8Array[]`: encodes a list of jobs and returns their blocks in order. |
| [`createPackWorkers`](#start-the-pool) | function | Makes a pool that packs on workers the application owns. |
| `PackWorkers` | interface | The pool: [`build`](#pack-on-the-pool) and [`dispose`](#stop-the-pool). |
| `PackWorkerPort` | interface | One port of the pool: a browser `Worker` or a `MessagePort` fits. |
| [`PackWorkersOptions`](#pool-options) | interface | The pool's options: `onWorkerError`, `timeoutMs`, `bandTexels`. |
| [`PackWorkersBuildOptions`](#pack-on-the-pool) | interface | `PackBuildOptions` without `encode` and `codecs`, plus `transferInputs`. |
| `GlbError` | class | Extends `PackError`: the packer's refusal of an input. The [message](#errors) names the file and the problem. |
| `PackError` | class | Extends `Error`: the class `zorzajs/asset` throws. |

`zorzajs/pack` exports `PackBuildOptions` under that name because `zorzajs/geometry` exports a `BuildOptions` of its own.

[`zorzajs/pack/analyze`](analyzer.md) is the entry of the asset analyzer.

The worker entry `zorzajs/pack/worker` exports [`servePack`](#serve-a-port) and its `PackWorkerScope` type.

The types nested in these (a model's stats, a pre-encoded texture variant, a density volume) have no exported names. Reach them through the exported ones, for example `PackStats['assets'][number]` or `NonNullable<PackInput['volumes']>[number]`.

## `glbFromGltf`

`await glbFromGltf(json, options?)` returns GLB bytes for `buildPack`. The input is a JSON string. The helper does no file or network access on its own. See [JSON glTF](../../guides/json-gltf.md) for a complete example.

<!-- members: zorzajs/pack GltfOptions -->
| `GltfOptions` | Default | Meaning |
| --- | --- | --- |
| `resolve` | none | Supply the bytes for a relative URI, directly or as a promise. Decide which paths your application allows. |
| `maxBytes` | `268435456` | Combined budget (256 MiB by default) for decoded resources and resolver results, up to 2 GiB. |
| `signal` | none | Cancel pending work. The resolver also receives this signal. |

## `loadGlb`

```ts
function loadGlb(url: string | URL, options?: LoadGlbOptions): Promise<LoadedModel>;
```

Fetches the file at `url`, packs it and opens the pack. Read its meshes, textures and materials with `await model.pack.content()`.

```ts
import { loadGlb } from 'zorzajs/pack';

const hero = await loadGlb('models/hero.glb');
const content = await hero.pack.content();
```

<!-- members: zorzajs/pack LoadGlbOptions -->
| `LoadGlbOptions` | Default | Meaning |
| --- | --- | --- |
| `scene` | none | Select a zero-based scene index or use the file default. |
| `authored` | `false` | Keep [authored scenes](pack-reader.md#authored-scenes) for live placement. |
| `extras` | `[]` | Keep these scalar keys on the scene and nodes when `authored` is enabled. |
| `sharedGeometry` | `false` | Keep one mesh and a placement for each copy of a repeated or instanced node ([shared geometry](#shared-geometry)). |
| `worker` | `undefined` (its own worker) | Where the file packs: a pool from `createPackWorkers`, or `false` for the calling thread. |
| `pack` | `{}` | `PackBuildOptions` without `encode` and `codecs`, which are refused on every path, and without `library`. |
| `signal` | none | An `AbortSignal` that gives up the load. |

| `LoadedModel` | Type | Meaning |
| --- | --- | --- |
| `name` | `string` | The model's name: the name the file gives itself, else the file name without `.glb`. |
| `pack` | `Pack` | The opened pack. |
| `warnings` | `readonly string[]` | What the packer could not use, as `PackResult.warnings`. |
| `events` | `ModelEvent[]` | Empty. The game adds `{ clip, time, name }` entries: `time` in seconds from the clip's start. |
| `pick` | `boolean ∣ 'posed'` | Unset. From 0.9.0 the game may set [mesh picking](scene.md#mesh-picking) for the model's meshes before `createScene`. |

By default `loadGlb` starts one module worker from the package's `zorzajs/pack/worker` entry while the file downloads, and terminates it before it returns or throws. The pool and the packer load on the first call. With `worker: pool`, the game's workers pack and stay open. Where there is no `Worker` (Node), the file packs on the calling thread.

### When the page refuses the worker

The worker must answer a first message before the file is sent to it. When `new Worker` throws, the worker raises an `error` event first, or it does not answer within 30 s, `loadGlb` packs on the calling thread and writes one console warning. A strict CSP (`worker-src`), a sandboxed iframe, and a bundler that does not emit the worker's file cause this. Pass a pool of your own worker ([below](#start-the-pool)), or `worker: false`, to pack without the warning.

Once a worker receives the file, `loadGlb` never switches to the calling thread. A `GlbError` rejects the load. The built-in worker receives the input by transfer and cannot retry. A pool you supply can [retry once on another worker](#a-builder-that-answers-with-another-error) if the builder replies with an unexpected error.

### Errors and limits

| Case | Result |
| --- | --- |
| The request fails | `PackError` naming the address and the HTTP status, or the network error. |
| The file is larger than `pack.budget.bytes`, or 2 GiB without one | `PackError` before the body is read whole. A larger `Content-Length` is refused before any byte is read. |
| The packer refuses the file | `GlbError`, as from `buildPack`. |
| `signal` aborts | The request stops, the own worker is terminated, and the promise rejects with the signal's reason. A build on the game's pool runs to its end there. |
| `worker`, `pack` or `options` of the wrong kind | `PackError` before anything is fetched. |

Every [budget](#budget) of the packer holds on each path: the own worker and the game's pool check what the builder sends against it, as `createPackWorkers` does.

## `buildPack`

```ts
function buildPack(inputs: PackInput[], options?: PackBuildOptions): PackResult;
```

Packs the GLB files of `inputs`, in their order, into one pack. It is synchronous and returns when the pack is written.

- An input it cannot pack throws a `GlbError` that names the file.
- `inputs` that are not an array of `PackInput`, and an option of the wrong kind, throw before any input is read: a `GlbError` for `compress` and `astcBlock`, a `PackError` otherwise. The [option errors](#option-errors) list the messages.
- A file whose work would pass its [budget](#budget) throws a `GlbError` before the work starts.

## `PackInput`

| Field | Type | Meaning | CLI |
| --- | --- | --- | --- |
| `file` | `string` | The file's name, used in messages and stored as the model's source. Pass a basename. | the path's basename |
| `bytes` | `Uint8Array` | The GLB file. | |
| `scene` | `number` | Scene index for this file, starting at zero. | `--scene` |
| `authored` | `boolean` | Preserve the hierarchy, cameras, lights and visibility. Defaults to false. | `--authored` |
| `extras` | `readonly string[]` | Keys to keep on nodes and the scene. Requires `authored`. | `--extra` per key |
| `sharedGeometry` | `boolean` | Keep a mesh that several copies show once ([shared geometry](#shared-geometry)). Defaults to false. | `--shared-geometry` |
| `positionStep` | `number` | Round positions to a grid that meshes share ([the grid](#a-grid-that-meshes-share)). | `--position-step` |
| `statics` | `(node) => PackStatic \| void` | Make every mesh node a static with its own flags ([statics](#statics-with-their-own-flags)). | |
| `nodes` | `(string \| number)[]` | Nodes the game addresses at run time, by unique name or glTF node index (`TocModel.nodes`). | `--node` |
| `attributes` | `string[]` | Application vertex attributes to keep, without their leading `_` (`TocMesh.attributes`). | `--attribute` |
| `impostor` | `{ grid, tile, kind? }` | Bakes the model as an impostor: `grid` × `grid` directions, `tile` texels each. | `--impostor` |
| `textureVariants` | `{ image, file, bytes }[]` | Pre-encoded KTX2 files (BC7, BC5, ETC2, EAC RG11 or ASTC) for images of this GLB, by image name or index. | `--texture-variant` |
| `volumes` | `{ name, file, width, height, depth, bytes, codec? }[]` | Named density grids: raw R8 bytes, or a PNG of grayscale tiles. | `--volume` |

### Shared geometry

By default the packer bakes one copy of the vertices for each `EXT_mesh_gpu_instancing` instance and for each node that repeats a mesh. With `sharedGeometry` such a mesh is stored once, in its own space, with a placement for each copy. `scene.add` of the model, `addAuthoredModel`, `placeSharedModel` (not `placeModel`, which refuses such a model) and a static `{ model }` place all copies, and a pick names the node and instance it hit.

```sh
npx zorzajs pack forest.glb --shared-geometry --out forest.bin
```

- A copy is 48 bytes before compression. 125 copies of a box take 6.6 KB of geometry and placements instead of 81 KB.
- Each copy draws as one instance, so it takes an instance slot (`SceneOptions.maxInstances`). Unequally scaled and mirrored copies draw with the mesh's [stretch](scene-options.md) pipelines.
- Skinned, morphed and animated geometry, points and lines, volume materials and sheared copies are baked as without the option, with a warning.
- Placed as statics, the copies cost more draw calls than the baked mesh. WebGPU culls statics by chunk (`SceneOptions.chunkSize`), so copies of one submesh draw as one instanced call for each chunk they stand in, and for each of uniform, per-axis and mirrored scales, which use different pipelines.
- The 125 copies of `examples/shared-geometry-check` stand in 4 chunks with all 3 kinds, so they draw in 12 calls; baked, they draw in 1. WebGL 2 and `scene.add` do not split them by chunk.
- A mesh that one copy shows is baked, so a model without copies keeps its bytes.
- Readers before 0.9.0 ignore the placements and draw one copy. Do not use it for packs those must read.
- It does not go with `impostor`, and `addMany` refuses such a model.

### A grid that meshes share

From 0.9.0 `positionStep` rounds vertex positions to multiples of a step, in each mesh's own coordinates. Separate meshes then give one point the same float32, so no background shows between them. For meshes made in code, `buildAlignedMesh(input, step)` of `zorzajs/geometry` does the same, and `buildAlignedMeshes` splits a large input as `buildMeshes` does.

```sh
npx zorzajs pack level.glb --position-step 1/2048 props.glb --out level.bin
```

- The step is a power of two, in metres; another value is refused. 1/2048 m rounds a corner by 0.25 mm at most.
- Use it for level geometry. The corners, and the distances between the origins, of meshes that shall meet are multiples of the step.
- A mesh wider than 65,535 steps (32 m at 1/2048 m) takes the step doubled until it fits, and `--stats` names the step it took. Its points may round apart from a finer neighbour's.
- Meshes within 32,768 steps of the origin of their frame (16 m at 1/2048 m) decode a shared point from the same bytes, so it is the same float32 on every GPU. Farther out, meshes share a box by tiles of that size.
- A mesh moved by changing both pairs of boxes keeps its bytes, so this holds for it too. Meshes built each about its own origin do not share them.
- Other meshes, and placements with different origins, give the same float32 where the GPU rounds its multiply and add separately. One that fuses them differs by at most step / 512 (about 1 µm at 1/2048 m), which can still leave a rare single pixel.
- A node or a placement that turns or scales a mesh rounds it again. A corner in the middle of a neighbour's edge still leaves a crack.
- Skinned meshes keep their own box, since a posed surface meets nothing exactly. So do impostor models, whose quad is measured by its box. `buildClusterMesh` has no such option.
- Static merging keeps the grid, so the draw calls stay as they were. A merged chunk wider than 65,535 steps takes a coarser step, as a mesh does.
- A mesh without a step that static merging joins with such meshes is rounded to their step, by up to half a step on each axis (0.24 mm at 1/2048 m, 7.8 mm at 1/64 m). `merge: false` on its static keeps its own shape.
- The mesh gets `positionStep`, a box of 65,535 steps in `aabbMin` and `aabbMax`, and its own box in `boundsMin` and `boundsMax`, which culls it. Code that moves such a mesh moves both pairs; `createScene` refuses bounds outside the wide box, which catches some such mistakes.
- `updateMesh` keeps the culling box, as it keeps the other boxes. Vertices that leave it are refused: add the mesh with wider `boundsMin` and `boundsMax`, or use `replaceMesh`.
- `SceneOptions.cutoff` with `fade` measures the wide box in its shader, so these objects do not fade: they go at once at the end of the range.
- A reader before 0.9.0 opens the pack and culls by the wide box, so it draws more.

### Statics with their own flags

From 0.9.0 `statics` makes every node that places a mesh a static of its own. The packer asks the function once for each node, and once for each `EXT_mesh_gpu_instancing` instance. A level of thousands of statics stays one model: a mesh that several nodes show is stored once, as with `sharedGeometry`.

```ts
import { buildPack } from 'zorzajs/pack';

const { bytes } = buildPack([{
  file: 'floor.glb', bytes: glb,
  statics: ({ extras }) => {
    const { zone, outdoor } = (extras ?? {}) as { zone?: number; outdoor?: boolean };
    return { group: zone, lightMask: outdoor ? 1 : 2, visibility: 1 << (zone ?? 0), castShadows: !outdoor };
  },
}]);
```

The function gets the node's `name`, `index`, `instance` (−1 without instancing) and `extras`, as the file has them. It returns any of `lightMask`, `castShadows`, `visibility` and `group`, or nothing for the defaults. An unknown key or a value out of range throws a `GlbError` naming the node.

`placeSharedModel`, `packLevel` and a static `{ model }` return the statics with these flags, and a field of the `{ model }` static wins over the pack's. They are ordinary statics: the renderer culls them by chunk, and in an editable scene `removeStatics(group)` removes a group from the pack at once. A streamed level takes the stream target's own group instead.

A static of unequal or mirrored scale streams too: the [stream target](streaming.md#createscenestreamtargetscene-options) bakes a copy of its mesh. `edit.addStatics` itself refuses such a scale.

- A node without a mesh is not asked and leaves nothing in the pack. Skinned nodes and nodes that hold only points or lines are packed as without the option.
- A node whose mesh an instance cannot show as baked keeps a mesh of its own, in model space: a sheared one, a volume material, or points or lines beside triangles. Such a node with instancing copies is refused.
- A node with a scale of 0 shows nothing and is left out.
- It does not go with `authored` or `impostor`, nor with a model that has animated, selected or morphed nodes.
- A function cannot cross to a worker, so pack workers refuse it. `loadGlb` does not take it.

An impostor covers the sphere by default (`kind: 'sphere'`), or only the directions above the horizon with `kind: 'hemisphere'`.

Each input becomes one model, named after the first `extras.name` of the GLB's `asset`, its root or its scene, else after `file` without `.glb`. Model names must be unique in a pack.

## `PackBuildOptions`

| Field | Default | Meaning | CLI |
| --- | --- | --- | --- |
| `order` | `'priority'` | Section order: `'priority'` puts every model's geometry and skeleton first, then small images and clips, then large images. `'input'` goes model by model. | `--order` |
| `smallImageBytes` | 262,144 | Bytes: images up to this size load with the geometry. | |
| `compressToc` | `true` | A table of contents of 4 KiB or more is stored compressed, which readers before 0.9.0 refuse. `false` keeps it as plain JSON. | `--no-toc-compression` |
| `nodeAnimation` | `true` | `false` packs a model whose clips move plain nodes at rest, as static geometry. | `--no-node-animation` |
| `compress` | none | Block-compressed variants, with their mip chains, beside each PNG texture: `'bc'`, `'astc'`, `'etc2'` (below). | `--compress bc`, `astc`, `etc2` |
| `astcBlock` | `[4, 4]` | The footprint of the ASTC variants `'astc'` makes, `[width, height]` in texels, one of ASTC's 14. | `--astc-block` |
| `encode` | in the calling thread | Runs the block encoding of the variants `compress` makes ([below](#encoding-on-several-threads)). The pack's bytes do not depend on it. | `--threads` |
| `imageFallback` | `true` | `false` leaves out the image of a texture that has a variant for every way it is sampled. | `--no-image-fallback` |
| `codecs` | the packer's own | Compression codecs ([below](#codecs)). | Node's zlib |
| `budget` | grows with each file | What packing each input file may cost, in bytes and steps ([below](#budget)). | `--budget-bytes`, `--budget-steps` |
| `library` | none | A pack whose textures this one shares, `{ name, toc }` ([below](#shared-libraries)). | `--library` |

`compress` takes these families ([texture variants](../pack-format.md#texture-variants)):

- `'bc'` makes BC7 and BC5.
- `'astc'` makes ASTC in the footprint `astcBlock`.
- `'etc2'` makes ETC2 RGB8 or RGBA8, and EAC RG11.

Several families make a pack every device downloads whole: build one pack per family.

`astcBlock` takes 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10 or 12x12. An image that is not whole blocks of it takes 4 × 4, with a warning.

### Option errors

`buildPack` and `PackWorkers.build` check the inputs and options before they read anything else, and refuse them with the same errors. Except in the `budget` messages, the value in a message is shown as JSON where it has a JSON form.

| Input | Error |
| --- | --- |
| `inputs` is not an array | `PackError`: `a build takes an array of PackInput` |
| An entry is not an object | `PackError`: `input 0 is not a PackInput` |
| An entry's `bytes` is not a `Uint8Array` | `PackError`: `input 0 has bytes that are not a Uint8Array` |
| `options` is not an object | `PackError`: `a build takes its options as an object` |
| `order: 'fast'` | `PackError`: `PackBuildOptions.order "fast" is neither "priority" nor "input"` |
| `smallImageBytes: -1` | `PackError`: `PackBuildOptions.smallImageBytes -1 is not a number of bytes` |
| `compress: ['dxt']` | `GlbError`: `PackBuildOptions.compress has "dxt"; it takes bc, astc and etc2` |
| `astcBlock: [3, 3]` | `GlbError`: `PackBuildOptions.astcBlock [3,3] is not an ASTC footprint: 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10 or 12x12` |
| `encode` is not a function | `PackError`: `PackBuildOptions.encode is not a function` |
| `budget: { bytes: 1.5 }` | `PackError`: `PackBuildOptions.budget.bytes 1.5 is not a non-negative integer` |

Entries of `textureVariants` and `volumes`, `nodeAnimation`, `imageFallback` and `codecs` are refused the same way, each with a message of its own.

## Encoding on several threads

The encoders take seconds a megapixel, and `buildPack` is synchronous. In Node, pass an `encode` runner to run the encoding elsewhere. It receives the jobs of an image, one per mip level of each variant. It returns their blocks in order, as `encodeJob` gives them. The default runs them one after the other:

```ts
import { buildPack, encodeJob, type EncodeRunner } from 'zorzajs/pack';

declare const glb: Uint8Array;
const encode: EncodeRunner = (jobs) => jobs.map(encodeJob);
const { bytes } = buildPack([{ file: 'crate.glb', bytes: glb }], { compress: ['bc'], encode });
```

A runner may cut a level into bands of whole block rows, encode the bands on other threads and join their blocks in order. The last band keeps the level's last rows. The bytes are the same, because blocks are encoded each on its own and stored row by row.

The CLI runs the jobs on Node worker threads ([how](#the-clis-encoding-threads)). A browser has no way for a blocked thread to take a message: there, leave `encode` out and [pack on workers](#packing-on-workers), which spreads the same bands over workers with messages alone.

### `encodeJob`

```ts
function encodeJob(job: EncodeJob): Uint8Array;
```

Returns the blocks of one mip level, encoded by the packer's encoder for `job.format`, in a new `Uint8Array`. A runner calls it in whatever thread it runs.

- `rgba` holds 4 bytes a texel, `width` × `height` texels. Another length throws an `EngineError` that gives the expected and the received length.
- `channels` is `'rg'` for a normal map's X and Y alone (ASTC), `'rgba'` otherwise.
- `name` and `level` are for messages: the image's name, and the level, 0 the largest.
- A block format the packer has no encoder for throws a `GlbError`: give such a variant pre-encoded in `PackInput.textureVariants`.

## Packing on workers

`createPackWorkers` builds on dedicated workers that the application makes and owns, one port each. `build()` resolves to the pack `buildPack` makes of the same inputs and options. The page's thread keeps running.

Neither side needs `SharedArrayBuffer`, `Atomics` or cross-origin isolation, and `createPackWorkers` makes no `Worker`. Packing on your own workers therefore works under a strict CSP and in an opaque-origin iframe.

### Start the pool

Each worker imports `zorzajs/pack/worker`, which serves the worker's own scope. The package's `sideEffects` list keeps the message handler when you import `zorzajs/pack/worker`.

```ts
// pack-worker.ts
import 'zorzajs/pack/worker';
```

Pass the workers to `createPackWorkers`:

```ts
import { createPackWorkers } from 'zorzajs/pack';

const workers = Array.from({ length: 4 }, () => new Worker(new URL('./pack-worker.ts', import.meta.url), { type: 'module' }));
const packer = createPackWorkers(workers, {
  // The pool lets a failed worker go; ending it is the application's.
  onWorkerError: (index, error) => { console.warn(`pack worker ${index}`, error); workers[index].terminate(); },
});
```

```ts
function createPackWorkers(ports: readonly PackWorkerPort[], options?: PackWorkersOptions): PackWorkers;
```

A `PackWorkerPort` has `postMessage(message, transfer)`, an optional `start()`, and `addEventListener` and `removeEventListener` for `'message'`, `'error'`, `'messageerror'` and `'close'`. A browser `Worker` and a `MessagePort` fit.

`createPackWorkers` throws a `PackError` for:

- no ports, or one port twice: `createPackWorkers takes one or more ports, each once`;
- options that are not an object: `createPackWorkers takes its options as an object`;
- a `timeoutMs` outside 1 to 2,147,483,647: `PackWorkersOptions.timeoutMs 0 is not a number of milliseconds from 1 to 2147483647`;
- a `bandTexels` that is not a whole number from 1 to 67,108,864: `PackWorkersOptions.bandTexels 0 is not a whole number from 1 to 67108864`;
- an `onWorkerError` that is not a function: `PackWorkersOptions.onWorkerError is not a function`.

The development build (the `development` export condition) warns once a program when a pool is made without `onWorkerError`.

#### Pool options

| `PackWorkersOptions` | Default | Meaning |
| --- | --- | --- |
| `onWorkerError` | none | `(index, error) => void`, called once for each port that fails ([below](#when-a-worker-fails)). |
| `timeoutMs` | 120,000 | Milliseconds a port that holds a request may stay silent before it counts as failed ([below](#when-a-worker-is-slow)). |
| `bandTexels` | 65,536 | Texels a band holds: whole block rows of a level, as many as fit, at least one. The pack does not depend on it. |

Bands under 4,096 texels travel together in batches. An ASTC band of 65,536 texels takes about 1.5 s on one desktop core.

#### Serve a port

```ts
function servePack(scope: PackWorkerScope): void;
```

Serves a pool over `scope`, from `zorzajs/pack/worker`. Call it for another port than the worker's own scope, such as a `MessagePort` handed to a worker. The scope needs `postMessage(message, transfer)` and `addEventListener('message', listener)`. `removeEventListener` and `start()` are optional. A worker holds at most one build at a time.

#### In an opaque-origin iframe

Such an iframe starts workers from `blob:` URLs only, and Chrome refuses a module worker from a `blob:` URL there. Make each worker a classic `blob:` script that imports the worker entry by its absolute URL with `import()`. The script holds the messages that arrive before the entry serves. The [guide](../../guides/packing-in-the-browser.md#packing-on-workers) and `examples/pack-worker-check` show it.

### Pack on the pool

```ts
const packed = await packer.build([{ file: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }], { compress: ['bc'] });
```

```ts
build(inputs: readonly PackInput[], options?: PackWorkersBuildOptions): Promise<PackResult>;
```

`build()` resolves to the pack `buildPack` makes of the same inputs and options, byte for byte, with the same `toc`, `stats` and `warnings`. That holds for any number of ports and any band size. Builds asked for together run one after another.

A `GlbError` or `PackError` of the build rejects it as itself, with the message `buildPack` throws. It comes from an input the build refuses, a budget or an option.

| `PackWorkersBuildOptions` | Default | Meaning |
| --- | --- | --- |
| `transferInputs` | `false` | `true` moves the inputs' bytes to the builder instead of copying them. |
| the fields of `PackBuildOptions` | as there | All but `encode` and `codecs`. |

`encode` and `codecs` are functions, which a message cannot carry. A build that has them is refused with a `PackError`: `PackBuildOptions.encode and PackBuildOptions.codecs stay with buildPack: pack workers encode with their own encoders and use the packer's codecs`. The workers encode with the packer's encoders and compress with its own codecs.

#### How the pool reads inputs

The pool reads each documented field of an input, of its texture variants, volumes and impostor, and of the options once, by name, as `buildPack` reads them. The options' fields include `compress`, `astcBlock` and `budget`'s numbers. Inherited fields and class getters are read, and fields `buildPack` does not read are not sent.

Each field is read once while `build()` is called. A getter that throws therefore rejects `build()` with what it threw. `buildPack` meets it only as it builds that input, and refuses it as a malformed glTF. A value a message cannot carry, such as a symbol, is refused with a `PackError`.

#### Copy or move the inputs

Without `transferInputs`, the pool copies the bytes once and keeps that copy until the builder has prepared the build. It sends the builder a copy of it, so that the build can start again on another port once.

`build()` then copies the bytes twice on the calling thread. The process holds two copies beside the caller's until the builder has prepared the build. A pool with one usable port has nowhere else to start a build and moves its copy to the builder.

With `transferInputs: true`, the whole `ArrayBuffer` under each input's `bytes`, and those of its texture variants and volumes, is transferred. The caller's buffers are detached (left with no bytes) when `build()` returns, and the calling thread copies nothing. Such a build cannot start again on another port ([below](#a-builder-that-answers-with-another-error)).

```ts
const packed = await packer.build([{ file: file.name, bytes }], { compress: ['bc'], transferInputs: true });
// bytes.byteLength is 0 here.
```

#### Memory a build holds

A build holds its batches until ports take them, all of its textures' batches at the worst. `buildPack` holds one texture's pixels at a time.

The pool counts each batch at its texels, its shapes, the blocks it will come back as and 4,096 bytes more. It refuses a builder whose batches pass the sum of the inputs' budgets ([`budget`](#budget)). What the calling thread holds for a build stays under that sum.

Beside that sum, it holds the copy of the inputs that it keeps until the builder has prepared the build. There is none with `transferInputs`, on a build's second start, or with one usable port.

A builder that `buildPack`'s own charges for the same images allow is never refused. An image's batches count at most 13 bytes for each texel of its largest level in each format, where its budget charge is 48.

### When a worker fails

A port fails when it:

- throws anything as it encodes a batch;
- sends a reply that does not answer its request as the protocol says;
- raises an error event;
- closes;
- stays silent past `timeoutMs`;
- holds a build request past the [60-minute bound](#when-a-worker-is-slow).

A reply that does not answer as the protocol says is one of these:

- a malformed message;
- a batch of fewer than 4,096 texels;
- a band taller than `bandTexels` cuts;
- in a batch of several bands, one of 4,096 texels or more, or one after the bands before it reached 4,096;
- blocks of another length than the batch's;
- batches past the [memory bound](#memory-a-build-holds).

A failed port is reported once to `onWorkerError`, told to stop, and not used again. The batch it held is encoded again on the builder, and the pack is the same.

A `GlbError` or `PackError` that a build request causes refuses that build alone, as itself. Any error a redo or finish request causes refuses that build alone too, as itself for a `GlbError` or `PackError` and as a `PackError` otherwise. In both cases the port stays.

A build whose builder fails, or that has no port left, is refused with a `PackError`: nothing is encoded on the calling thread. With no port left the message is `no pack worker is left`.

A browser `Worker` has no close event. One that the page terminates in the middle of a request is noticed after `timeoutMs`; one that throws is noticed at once.

#### End a failed worker

`onWorkerError` gets the port's index in `ports` and a `PackError` saying what happened. An error it throws goes to the console.

The pool lets the failed port go but does not close it or end its worker. Terminate that worker (or close the port) in `onWorkerError`. Messages a failed worker keeps posting stay queued outside the JS heap until then.

In a test on Node under Linux, 24,708 messages of 32 KiB from a failed worker raised rss by ([plan, section 15](../../development/plan-0.8.0.md#15-pack-workers-that-fail-or-drip)):

| Handling | rss |
| --- | ---: |
| `onWorkerError` closed the port | 37 MiB |
| a pool that dropped them as they came, a variant tried in the test | 138 MiB |
| no `onWorkerError` | about 400 MiB |

#### A builder that answers with another error

A builder that answers its build request with an error that is neither a `GlbError` nor a `PackError` may be out of order. Or the build may be at fault: an input the packer cannot take, or memory.

The port stays, as a suspect, and takes no part of that build. The build starts again on another port, once, from the copy of its inputs the pool keeps. Then:

- If that port prepares the build, the suspect was at fault. It fails then, with its own message, and is reported once.
- If that port answers the same way, the build was at fault. It is refused with a `PackError` that says two workers failed on it and gives the last one's message. Both ports stay.
- If that port fails in another way, the build is refused as above and the suspect stays.

With `transferInputs`, or with no other usable port, nothing can show whose fault it was. The build is refused with a `PackError` that gives the worker's message, and the port stays.

### When a worker is slow

`timeoutMs` (default 120,000) is how long a port that holds a request may stay silent before it counts as failed. The error says `pack worker 1 did not answer within 120000 ms`.

- A builder is silent while it reads the inputs, while it decodes and cuts textures, and while it writes and deflates the pack. It speaks once a texture fills a batch.
- A port is silent while it encodes one batch.

Only work re-arms a builder: each of its batch messages brings 4,096 texels or more.

Whatever it sends, a builder that has not prepared its build 60 minutes after its build request fails. When `timeoutMs` is longer, that is the bound instead. A builder that drips batches therefore holds a build at most that long, at any budget. A build that starts again on another port gets as long again there.

An honest builder on one core of a Ryzen 9 9900X desktop prepares the largest inputs the 2 GiB budget cap admits in under half an hour. The slowest kind is hundreds of thousands of 8 × 8 textures, extrapolated from 262,144 in 9.5 minutes.

A port still encoding a batch of a build that has ended takes nothing else until it answers. It can hold up the next build by up to `timeoutMs`.

### Stop the pool

```ts
packer.dispose();
for (const worker of workers) worker.terminate();
```

`dispose()` refuses the running build and those waiting with a `PackError`: `pack workers are disposed`. It tells every worker to stop serving its port. A second `dispose()` does nothing, and a `build()` after it rejects with the same error.

A pack worker serves one pool, so a new pool needs new workers, as it does after a port fails. Terminating the workers is the application's. The pool's watchdog timer does not keep a Node process alive.

## Shared libraries

From 0.9.0 several packs can share one set of textures. The library is an ordinary pack. A pack built with `library` leaves out each image the library holds in the same way and records the library's `name`.

```ts
import { buildPack } from 'zorzajs/pack';
import { openPack, packLevel } from 'zorzajs';

const common = buildPack([{ file: 'common.glb', bytes: commonGlb }], { compress: ['bc'] }).bytes;
const { toc } = await openPack(common);
const zone = buildPack([{ file: 'zone.glb', bytes: zoneGlb }], { compress: ['bc'], library: { name: 'common.bin', toc } });

const library = await openPack(common);
const level = await packLevel(await openPack(zone.bytes), [{ model: 'zone', position: [0, 0, 0] }], { library });
```

An image is the same only when all of these agree. Otherwise the pack stores its own copy and a warning says why.

- The file's bytes, by content hash.
- The uses: the library uses the image for everything this pack does. A base colour that is also a data texture here is not taken.
- The block variants: the same families, in the same ASTC footprint. Build both with the same `compress` and `astcBlock`.
- The image itself: a library built without image fallback does not serve a pack that keeps images.

Images that the packer makes itself, such as merged ORM maps, match only when both builds use the same codecs. Materials stay in each pack. Impostor atlases are never shared.

`content()` and `packLevel` need the opened library. Without it, or with a pack that lacks a named texture, they throw a `PackError` with the texture, its hash, the library's name and the models of the pack you gave. A library that only gained textures still serves older packs.

Keep the library open while packs read from it, and do not `release()` it between them. In a streamed region its textures are on the GPU once and leave with the last level that uses them. For a scene made at once, use [`joinLevels`](pack-reader.md#joinlevelslevels). `loadModel` and a `models` entry of `createScene` do not take a library.

## `PackResult`

| Field | Type | Meaning |
| --- | --- | --- |
| `bytes` | `Uint8Array` | The pack. Pass it to `openPack`, save it, or upload it. |
| `toc` | `PackToc` | Its table of contents, as `openPack` reads it (`PackToc` from `zorzajs/asset`). |
| `stats` | `PackStats` | What went into the pack (below). `npx zorzajs pack --stats` prints these. |
| `warnings` | `string[]` | One warning per change or omission, such as a skipped extension or a missing texture variant. |

`stats` holds:

- `assets`: per model, its meshes with their vertex, index and byte counts, materials, joints, clips, node animation, selected nodes and texture transforms;
- `textureVariants`: per texture variant, what was made;
- `sections`: per section, its kind, raw and stored length and codec;
- `tocLength`, `tocStoredLength` and `totalBytes`: the TOC's JSON, the bytes it takes in the file, and the total.

The CLI prints the full message of each warning. Production builds return [codes and values](#errors).

The CLI also warns about a pack over 16 MiB; `buildPack` does not. Check `bytes.length` if you keep packs to that size.

## Codecs

The packer compresses and decompresses only through its codecs. Without `options.codecs` it uses its own, written for the packer from RFC 1950, RFC 1951 and RFC 8878:

- `deflateRaw` compresses sections (`deflate-raw` in the TOC) where that saves at least 1 % and 32 bytes, and the PNG files of impostor atlases. Sections use `{ level: 9, memLevel: 9 }`, atlases `{ level: 6, memLevel: 8 }`, as in zlib.
- `inflate` decodes the image data of PNG textures (for `compress`, impostors and PNG density grids) and zlib-supercompressed KTX2 levels.
- `zstdDecompress` decodes Zstandard-supercompressed KTX2 levels: texture variants, and UASTC textures (`KHR_texture_basisu`). It refuses frames that need a dictionary.

Pass `codecs` to use others. Each codec you give replaces the packer's own; the others stay its own. Node's zlib gives the CLI's packs byte for byte:

```ts
import * as zlib from 'node:zlib';
import { buildPack, type PackCodecs } from 'zorzajs/pack';

const codecs: PackCodecs = {
  deflateRaw: (bytes, { level, memLevel }) => new Uint8Array(zlib.deflateRawSync(bytes, { level, memLevel, windowBits: 15 })),
  inflate: (bytes, maxBytes) => new Uint8Array(zlib.inflateSync(bytes, { maxOutputLength: Math.max(1, maxBytes) })),
  zstdDecompress: (bytes, maxBytes) => new Uint8Array(zlib.zstdDecompressSync(bytes, { maxOutputLength: Math.max(1, maxBytes) })),
};
const pack = buildPack([{ file: 'level.glb', bytes }], { codecs });
```

| Codec | Signature | Used for |
| --- | --- | --- |
| `deflateRaw` | `(bytes: Uint8Array, settings: DeflateSettings) => Uint8Array` | Raw DEFLATE (RFC 1951): sections, density predictors, impostor atlases |
| `inflate` | `(bytes: Uint8Array, maxBytes: number) => Uint8Array` | zlib streams (RFC 1950): PNG image data, zlib KTX2 levels |
| `zstdDecompress` | `(bytes: Uint8Array, maxBytes: number) => Uint8Array` | Zstandard frames (RFC 8878): Zstandard KTX2 levels |

The codecs are synchronous because `buildPack` is.

Every decompression is told how many bytes its caller expects (`maxBytes`), from headers the packer has already checked. A codec gives at most that many bytes and refuses data that would give more. The packer then holds the output to exactly that length. A small file whose data expands beyond its headers is therefore refused with a `GlbError`, whatever codec is used. The error names the file, what was decompressed and both sizes.

PNG images larger than 16,384 texels on a side or 2^26 texels in all are refused before they are decoded.

A pre-encoded texture variant needs rows in top-to-bottom order and columns in left-to-right order (`rd`).

A pack made with the packer's own codecs reads the same as the one the CLI makes from the same GLB: the same models, meshes, materials, textures and decoded sections. Its bytes differ where compression differs: the stored sections, their CRCs and offsets, and an impostor atlas's PNG file and hash.

## Budget

A file's own bytes do not bound what packing it costs. Some glTF content makes the packer allocate and loop in proportion to a number, not to bytes:

- an accessor without a buffer view;
- sparse storage over implicit zeros;
- an instance count, and the nodes that place one mesh;
- a morph target;
- a PNG of one flat color;
- the last key time of a clip;
- an impostor's atlas.

So the packer charges each input file for its work before doing it. It refuses the file with a `GlbError` when a total would pass that file's budget:

- `bytes`: the arrays it allocates for the file. These are the accessors it reads, decoded meshopt views, extracted and placed geometry, and what the mesh builder keeps of every part with the work arrays of its largest. They also include decoded images with their mip chains and block-compressed variants, impostor atlases, density grids and decompressed KTX2 levels.
- `steps`: the iterations of the loops the file sizes. These cover vertices, indices and texels, the cache optimiser's rescoring, posed clips, the nodes of the hierarchy and an impostor's supersamples. A clip is posed 60 times a second of its duration and once at each different key time.

The counters are cumulative and belong to one file, its GLB together with the volume and KTX2 files it brings. Each input starts afresh. Basis textures count 16 bytes and one step per level-zero texel before decoding. The packer also caps their decoded RGBA8 pixels at 1 GiB per input.

Texture variants are made after every input is read and are charged to the file of the model that first used the image. A scene whose meshes, as its nodes place them, would cost more than the budget is refused before any of them is extracted, and an instanced node at its first instance.

The defaults grow with the file:

| | Per byte of the file | Floor | Cap |
| --- | ---: | ---: | ---: |
| `bytes` | 1,024 | 256 MiB | 2 GiB |
| `steps` | 1,024 | 8,388,608 (2^23) | 1,073,741,824 (2^30) |

Each limit stands above the most that 595 packed inputs needed ([where the defaults come from](#where-the-budget-defaults-come-from)).

The floor also admits one image of 2,048 × 2,048 texels of any file size with one block-compressed format, at 56 bytes a texel decoded, filtered and encoded. A larger image has to bring bytes in proportion, or a larger budget.

An impostor's atlas is sized by its option, not by the file. 16 × 128 with BC variants needs about 580 MB and 63 million steps for any model, more than the defaults of a small file, so give a budget with it.

`budget` replaces the defaults with absolute numbers for every input, and a field left out keeps its default:

```ts
import { buildPack } from 'zorzajs/pack';

declare const glb: Uint8Array;
const { bytes } = buildPack([{ file: 'tree.glb', bytes: glb, impostor: { grid: 16, tile: 128 } }], {
  compress: ['bc'],
  budget: { bytes: 1024 * 2 ** 20, steps: 2 ** 27 },
});
```

A value that is not a non-negative integer is refused with a `PackError` before any input is read. A refusal names the file, what asked, how much, the running total and the budget:

```text
x.glb: placing the scene's meshes needs 301990400 bytes, bringing the file's total to 301990400, over its budget of 268435456 bytes (PackBuildOptions.budget.bytes)
```

Some counts have limits of their own, whatever the budget:

- the vertices that instances or nodes sharing a mesh bake: 2^26 in all;
- the morph targets of a mesh: 65,535, what a clip's weights channel can count;
- the distinct warnings a pack lists: 1,000;
- the pack's table of contents: 64 MiB of JSON, the most a reader opens.

A build with a larger table is refused. Split the input over several packs. With `authored`, `sharedGeometry` keeps a mesh that nodes repeat once, which takes far fewer bytes a node.

The pack lists the first 1,000 different warnings in order and ignores every repeat of a listed warning. Once the list is full, the packer keeps no additional warning texts. The final summary counts occurrences of omitted warnings, so each repeat of an omitted warning adds one to that count.

## Errors

The installed `zorzajs/pack` entry returns short codes for errors and warnings. A code is followed by the values for that message and a link to its row in the [error table](../errors.md). A value can be another code. For instance, an input error can give the file name, the code for the problem and a byte count.

The CLI and the development copy show the full message, such as `door.glb: not a GLB (missing 'glTF' magic)`. To read full messages in a Node script, run `node --conditions=development pack-level.mjs`. For a browser build, [enable the development condition](../../start/installing.md) in the bundler.

## How it works

This section is for tracing a cost. A caller needs none of it.

### The builder and its batches

The first idle port of a build is its builder. It reads every input as `buildPack` does, then takes the textures one at a time. It decodes the image, makes its mip chains and cuts each level into bands of whole block rows.

A band of 4,096 texels or more is a batch. Smaller bands wait and go together as one batch once they reach 4,096 texels: a level's last, or a small level whole, of any texture. The builder encodes those left at the end itself.

Every batch is its own pair of buffers: its bands' shapes and their texels. The builder transfers them to the calling thread in one message for each texture that fills a batch. The calling thread queues the batches and gives each to whichever port is free. The builder takes batches too once it has cut its last texture.

Each batch's blocks come back as their own buffer and go to the builder in batch order. The builder writes the pack, whose bytes are transferred to the caller. The calling thread routes buffers and copies no pixel.

### How the calling thread checks replies

The calling thread checks every count, size and index of a reply before it sizes or indexes anything by it. The length of a batch's blocks comes from its bands' shapes, never from the reply.

It reads the length, buffer and offset of every typed array of a reply through the built-in accessors it took when it loaded, never through the array's own properties. A port on the same thread whose arrays carry their own `length`, `byteLength`, `byteOffset` or `buffer`, or only inherit from a typed array, therefore sends a malformed reply.

### The CLI's encoding threads

The CLI runs the jobs on Node worker threads (`tools/pack/encode-threads.ts`). The calling thread hands out the bands, blocks on `Atomics.wait` until a worker answers, and takes the blocks with `receiveMessageOnPort`.

It waits a quarter of a second at a time and looks at the workers between waits. A worker that stops, never starts or never answers therefore ends the command with an error instead of a hang.

### The packer's codecs

The packer's compressor reads `level` as its search effort: 0 stores the data, 1 to 3 match greedily, 4 to 9 match lazily with longer hash chains. It reads `memLevel` as the size of its hash table (2^(memLevel + 7) entries) and of its blocks (at most 2^(memLevel + 6) symbols).

`zstdDecompress` reads every frame and block kind of RFC 8878 and checks a frame's checksum. It is given the size the level should take and refuses data that would decompress to more, before allocating for it. The CLI uses Node's own Zstandard where the Node release has it (22.15 or later on 22.x, 23.8 or later), and the packer's decoder on older releases.

The `maxBytes` of a PNG comes from its IHDR: each row a filter byte and its samples, over the seven Adam7 passes for an interlaced image. That of a KTX2 level comes from its format and size.

KTX2 readers check the bounds of each metadata entry before reading it. They skip unknown binary values and limit the text they decode for `KTXorientation` and `KTXswizzle`.

Over the 42 glTF sample models of the quality suite, the 0.7.2 packer's compressed sections are 1.3 % smaller than Node's zlib at the same settings.

### Where the budget defaults come from

The defaults come from the 42 glTF sample models of the quality suite, and from the inputs of the packer's tests and benchmark generators: 595 packed inputs in all. The models were packed with and without `compress: ['bc']`, an 8 × 64 impostor and `nodeAnimation: false`. Each limit stands above the most any of them needed:

| Limit | Most needed | By | Margin |
| --- | ---: | --- | ---: |
| bytes per byte of the file | 660 | MetalRoughSpheresNoTextures (0.3 MiB) with an impostor and BC variants: one sphere's accessors placed 102 times | 1.55× |
| bytes, file under 256 KiB | 156 MiB | MultiUVTest (42 KiB) with an impostor and BC variants: PNGs that compress well | 1.64× |
| bytes in all | 967 MiB | BoomBox (10 MiB) with an impostor and BC variants of its 2048² textures | 2.1× |
| steps per byte of the file | 466 | MetalRoughSpheresNoTextures with an impostor and BC variants | 2.2× |
| steps, file under 8 KiB | 4.6 million | InterpolationTest (7.8 KiB) with an impostor and BC variants | 1.83× |
| steps in all | 136 million | MetalRoughSpheresNoTextures with an impostor and BC variants | 7.9× |

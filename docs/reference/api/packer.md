# Packer API

> [!WARNING]
> `zorzajs/pack` is experimental in 0.7.2. Its names and options may change in a later minor release. The pack it writes is the stable `ZRZ1` format that `zorzajs/asset` reads.

Import `buildPack` from `zorzajs/pack` (`src/pack/index.ts`). It is the packer the CLI runs (`npx zorzajs pack`), as a library: it turns GLB files into one `.bin` pack in a browser, a worker or Node, with nothing to install or configure and no WebAssembly. Open the result with [`openPack`](pack-reader.md) from `zorzajs/asset` or `zorzajs`. `createPackWorkers` runs the same build on workers the application makes, each importing `zorzajs/pack/worker`, so the page's thread keeps running ([packing on workers](#packing-on-workers)). The [packing in the browser guide](../../guides/packing-in-the-browser.md) goes from a dropped file to a loaded model, with the limits of time and memory.

## Exports

| Export | Signature | Meaning |
| --- | --- | --- |
| `buildPack` | `(inputs: PackInput[], options?: PackBuildOptions) => PackResult` | Packs the GLB files of `inputs`, in their order, into one pack. Synchronous. Throws `GlbError` when an input cannot be packed. |
| `PackInput` | interface | One GLB and what to make of it (below). |
| `PackBuildOptions` | interface | Options for the whole pack (below). Named so because `zorzajs/geometry` exports its own `BuildOptions`. |
| `PackResult` | interface | `{ bytes, toc, stats, warnings }` (below). |
| `PackStats` | interface | What went into the pack (`PackResult.stats`). |
| `PackCodecs`, `DeflateSettings` | interfaces | Compression codecs to use in place of the packer's own (below). |
| `PackBudget` | interface | `{ bytes?, steps? }`: what packing one input file may cost (`PackBuildOptions.budget`, below). |
| `encodeJob` | `(job: EncodeJob) => Uint8Array` | The blocks of one mip level, by the packer's encoder of its format: what a runner given as `PackBuildOptions.encode` calls, in whatever thread it runs (below). |
| `EncodeJob`, `EncodeRunner` | types | One level to encode, `{ format, rgba, width, height, channels, name?, level? }` (the image's name and the level, for messages), and a function that encodes a list of them (below). |
| `createPackWorkers` | `(ports: readonly PackWorkerPort[], options?: PackWorkersOptions) => PackWorkers` | Packs on application-owned workers: `build(inputs, options?)` resolves to the pack `buildPack` makes ([packing on workers](#packing-on-workers)). |
| `PackWorkers` | interface | `{ build(inputs: readonly PackInput[], options?: PackWorkersBuildOptions): Promise<PackResult>; dispose(): void }`. |
| `PackWorkerPort` | interface | A browser `Worker` or `MessagePort` fits: `postMessage(message, transfer)`, `addEventListener` and `removeEventListener` for `'message'`, `'error'`, `'messageerror'` and `'close'`, and an optional `start()`. |
| `PackWorkersOptions`, `PackWorkersBuildOptions` | interfaces | The pool's options (`onWorkerError`, `timeoutMs`, `bandTexels`) and a build's: `PackBuildOptions` without `encode` and `codecs`, with `transferInputs` (below). |
| `GlbError` | `class extends PackError` | The packer's refusal of an input. The [error message](#errors) identifies the file and the problem. |
| `PackError` | `class extends Error` | The class `zorzajs/asset` throws. `GlbError` extends it. |

The worker entry `zorzajs/pack/worker` (`src/pack/worker.ts`) exports `servePack(scope: PackWorkerScope): void`, which serves a pool over `scope`: a dedicated worker's own scope, which importing the entry in one serves, or a port with `postMessage(message, transfer)`, `addEventListener('message', listener)` and optional `removeEventListener` and `start()`.

The types nested in these (a model's stats, a pre-encoded texture variant, a density volume) have no exported names in 0.7.2. Reach them through the exported ones, for example `PackStats['assets'][number]` or `NonNullable<PackInput['volumes']>[number]`.

## `PackInput`

| Field | Type | Meaning | CLI |
| --- | --- | --- | --- |
| `file` | `string` | The file's name, used in messages and stored as the model's source. Pass a basename. | the path's basename |
| `bytes` | `Uint8Array` | The GLB file. | |
| `nodes` | `(string \| number)[]` | Nodes the game addresses at run time, by unique name or glTF node index (`TocModel.nodes`). | `--node` |
| `attributes` | `string[]` | Application vertex attributes to keep, without their leading `_` (`TocMesh.attributes`). | `--attribute` |
| `impostor` | `{ grid, tile, kind? }` | Bakes the model as an impostor: `grid` × `grid` directions, `tile` texels each, over the sphere or (`kind: 'hemisphere'`) above the horizon. | `--impostor` |
| `textureVariants` | `{ image, file, bytes }[]` | Pre-encoded KTX2 files (BC7, BC5, ETC2, EAC RG11 or ASTC) for images of this GLB, by image name or index. | `--texture-variant` |
| `volumes` | `{ name, file, width, height, depth, bytes, codec? }[]` | Named density grids: raw R8 bytes, or a PNG of grayscale tiles. Not qualified in 0.7.0. | `--volume` |

Each input becomes one model, named after the first `extras.name` of the GLB's `asset`, its root or its scene, else after `file` without `.glb`. Model names must be unique in a pack.

## `PackBuildOptions`

| Field | Default | Meaning | CLI |
| --- | --- | --- | --- |
| `order` | `'priority'` | Section order: `'priority'` puts every model's geometry and skeleton first, then small images and clips, then large images; `'input'` goes model by model. | `--order` |
| `smallImageBytes` | 262,144 | Images up to this size load with the geometry. | |
| `nodeAnimation` | `true` | `false` packs a model whose clips move plain nodes at rest, as static geometry. | `--no-node-animation` |
| `compress` | none | Block-compressed variants, with their mip chains, beside each PNG texture: `'bc'` BC7 and BC5, `'astc'` ASTC, `'etc2'` ETC2 RGB8 or RGBA8 and EAC RG11 ([texture variants](../pack-format.md#texture-variants)). Several families make a pack every device downloads whole: build one pack per family. | `--compress bc`, `astc`, `etc2` |
| `astcBlock` | `[4, 4]` | The footprint of the ASTC variants `'astc'` makes, `[width, height]` in texels, one of ASTC's 14. An image that is not whole blocks of it takes 4 × 4, with a warning. | `--astc-block` |
| `encode` | in the calling thread | Runs the block encoding of the variants `compress` makes (below). The pack's bytes do not depend on it. | `--threads` |
| `imageFallback` | `true` | `false` leaves out the image of a texture that has a variant for every way it is sampled. | `--no-image-fallback` |
| `codecs` | the packer's own | Compression codecs (below). | Node's zlib |
| `budget` | grows with each file | What packing each input file may cost, in bytes and steps (below). | `--budget-bytes`, `--budget-steps` |

## Encoding on several threads

The encoders take seconds a megapixel, and `buildPack` is synchronous. `encode` lets the caller run the encoding elsewhere: it receives the jobs of an image, one per mip level of each variant, and returns their blocks in order, as `encodeJob` gives them. Blocks are encoded each on its own and stored row by row, so a runner may cut a level into bands of whole block rows (the last band keeping the level's last rows), encode the bands on other threads and join their blocks in order: the bytes are the same.

The CLI runs the jobs on Node worker threads (`tools/pack/encode-threads.ts`): the calling thread hands out the bands, blocks on `Atomics.wait` until a worker answers, and takes the blocks with `receiveMessageOnPort`. It waits a quarter of a second at a time and looks at the workers between waits, so a worker that stops, never starts or never answers ends the command with an error instead of a hang. A browser has no way for a blocked thread to take a message: there, leave `encode` out and pack on workers (below), which spreads the same bands over workers with messages alone.

## Packing on workers

`createPackWorkers(ports, options?)` builds on dedicated workers that the application makes and owns, one port each. Each worker imports `zorzajs/pack/worker`, which serves the worker's own scope (`servePack(scope)` serves another port, such as a `MessagePort` handed to a worker). Neither side needs `SharedArrayBuffer`, `Atomics` or cross-origin isolation, and the engine makes no `Worker`, so packing on workers works under a strict CSP and in an opaque-origin iframe. Such an iframe starts workers from `blob:` URLs only, and Chrome refuses a module worker from a `blob:` URL there: make each one a classic `blob:` script that imports the worker entry by its absolute URL with `import()` and holds the messages that arrive before the entry serves, as the [guide](../../guides/packing-in-the-browser.md#packing-on-workers) and `examples/pack-worker-check` show.

```ts
// pack-worker.ts
import 'zorzajs/pack/worker';
```

```ts
import { createPackWorkers } from 'zorzajs/pack';

const workers = Array.from({ length: 4 }, () => new Worker(new URL('./pack-worker.ts', import.meta.url), { type: 'module' }));
const packer = createPackWorkers(workers, {
  // The pool lets a failed worker go; ending it is the application's.
  onWorkerError: (index, error) => { console.warn(`pack worker ${index}`, error); workers[index].terminate(); },
});
const packed = await packer.build([{ file: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }], { compress: ['bc'] });
// When the page is done packing:
packer.dispose();
for (const worker of workers) worker.terminate();
```

The first idle port of a build is its builder. It reads every input as `buildPack` does, then takes the textures one at a time: it decodes the image, makes its mip chains and cuts each level into bands of whole block rows. A band of 4,096 texels or more is a batch; smaller bands (a level's last, a small level whole, of any texture) wait and go together as one batch once they reach 4,096 texels, and the builder encodes those left at the end itself. Every batch is its own pair of buffers (its bands' shapes and their texels), which the builder transfers to the calling thread in one message for each texture that fills a batch. The calling thread queues the batches and gives each to whichever port is free; the builder takes batches too once it has cut its last texture. Each batch's blocks come back as their own buffer, go to the builder in batch order, and the builder writes the pack, whose bytes are transferred to the caller. The calling thread routes buffers and copies no pixel. Builds asked for together run one after another.

`build()` resolves to the pack `buildPack` makes of the same inputs and options, byte for byte, with the same `toc`, `stats` and `warnings`, for any number of ports and any band size. A `GlbError` or `PackError` of the build (an input it refuses, a budget, an option) rejects it as itself, with the message `buildPack` throws. The pool reads each documented field of an input, of its texture variants, volumes and impostor, and of the options (with `compress`, `astcBlock` and `budget`'s numbers) once, by name, as `buildPack` reads them: inherited fields and class getters are read, and fields `buildPack` does not read are not sent. Each field is read once while `build()` is called, so a getter that throws rejects `build()` with what it threw, where `buildPack` meets it only as it builds that input and refuses it as a malformed glTF; a value a message cannot carry, such as a symbol, is refused with a `PackError`.

| `PackWorkersOptions` | Default | Meaning |
| --- | --- | --- |
| `onWorkerError` | none | `(index, error) => void`, called once for each port that fails, with its index in `ports` and a `PackError` saying what happened. An error it throws goes to the console. The pool lets the failed port go but does not close it or end its worker: terminate that worker (or close the port) here, since messages a failed worker keeps posting stay queued outside the JS heap until then. In a test on Node, 24,708 messages of 32 KiB from a failed worker raised rss by about 400 MiB with no `onWorkerError`, 138 MiB with the pool dropping them as they came, and 37 MiB when `onWorkerError` closed the port. The development build (the `development` export condition) warns once a program when a pool is made without `onWorkerError`. |
| `timeoutMs` | 120,000 | How long a port that holds a request may stay silent before it counts as failed. A builder is silent while it reads the inputs, while it decodes and cuts textures (it speaks once a texture fills a batch) and while it writes and deflates the pack; a port, while it encodes one batch. Only work re-arms a builder: each of its batch messages brings 4,096 texels or more. Whatever it sends, a builder that has not prepared its build 60 minutes after its build request fails (`timeoutMs` instead when that is longer), so a builder that drips batches holds a build at most that long, at any budget; a build that starts again on another port gets as long again there. An honest builder on one desktop core prepares the largest inputs the 2 GiB budget cap admits in under half an hour (the slowest kind, hundreds of thousands of 8 × 8 textures, extrapolated from 262,144 in 9.5 minutes). A port still encoding a batch of a build that has ended takes nothing else until it answers, so it can hold up the next build by up to `timeoutMs`. |
| `bandTexels` | 65,536 | Texels a band holds: whole block rows of a level, as many as fit, at least one; bands under 4,096 texels travel together in batches. The pack does not depend on it. An ASTC band of 65,536 texels takes about 1.5 s on one desktop core. |

A build takes `PackBuildOptions` without `encode` and `codecs`: they are functions, which a message cannot carry, so a build that has them is refused with a `PackError`; the workers encode with the packer's encoders and compress with its own codecs. `transferInputs` (default `false`) moves the inputs' bytes to the builder instead of copying them: the whole `ArrayBuffer` under each input's `bytes`, and those of its texture variants and volumes, is transferred, the caller's buffers are detached (left with no bytes) when `build()` returns, and the calling thread copies nothing; such a build cannot start again on another port (below). Without it the pool copies the bytes once, keeps that copy until the builder has prepared the build and sends the builder a copy of it, so that the build can start again on another port once: `build()` then copies the bytes twice on the calling thread, and the process holds two copies beside the caller's until the builder has prepared the build. A pool with one usable port has nowhere else to start a build and moves its copy to the builder.

A port fails when it throws anything as it encodes a batch, sends a reply that does not answer its request as the protocol says (a malformed message, a batch of fewer than 4,096 texels, a band taller than `bandTexels` cuts or, in a batch of several bands, one of 4,096 texels or more or one after the bands before it reached 4,096, blocks of another length than the batch's, batches past the bound below), raises an error event, closes, stays silent past `timeoutMs`, or holds a build request past the bound above. It is reported once, told to stop, and not used again; the batch it held is encoded again on the builder, and the pack is the same. A `GlbError` or `PackError` a build request causes, and any error a redo or finish request causes, refuses that build alone, as itself for a `GlbError` or `PackError` and as a `PackError` otherwise; the port stays.

A builder that answers its build request with an error that is neither a `GlbError` nor a `PackError` may be out of order, or the build may be (an input the packer cannot take, or memory). The port stays, a suspect, and takes no part of that build, which starts again on another port, once, from the copy of its inputs the pool keeps. If that port prepares the build, the suspect was at fault: it fails then, with its own message, and is reported once. If that port answers the same way, the build was at fault: it is refused with a `PackError` that says two workers failed on it and gives the last one's message, and both ports stay. If that port fails in another way, the build is refused as below and the suspect stays. With `transferInputs`, or with no other usable port, nothing can show whose fault it was: the build is refused with a `PackError` that gives the worker's message, and the port stays. A build whose builder fails, or that has no port left, is refused with a `PackError`: nothing is encoded on the calling thread. A browser `Worker` has no close event, so one that the page terminates in the middle of a request is noticed after `timeoutMs`; one that throws is noticed at once.

The calling thread checks every count, size and index of a reply before it sizes or indexes anything by it; the length of a batch's blocks comes from its bands' shapes, never from the reply. It reads the length, buffer and offset of every typed array of a reply through the built-in accessors it took when it loaded, never through the array's own properties, so a port on the same thread whose arrays carry their own `length`, `byteLength`, `byteOffset` or `buffer`, or only inherit from a typed array, sends a malformed reply. A build holds its batches until ports take them, all of its textures' batches at the worst, where `buildPack` holds one texture's pixels at a time. It counts each batch at its texels, its shapes, the blocks it will come back as and 4,096 bytes more, and refuses a builder whose batches pass the sum of the inputs' budgets ([`budget`](#budget)): what the calling thread holds for a build stays under that sum, beside the copy of its inputs that it keeps until the builder has prepared the build (none with `transferInputs`, on a build's second start, or with one usable port). A builder that `buildPack`'s own charges for the same images allow is never refused: an image's batches count at most 13 bytes for each texel of its largest level in each format, where its budget charge is 48.

`dispose()` refuses the running build and those waiting with a `PackError` and tells every worker to stop serving its port: a pack worker serves one pool, so a new pool needs new workers, as it does after a port fails. Terminating the workers is the application's. The pool's watchdog timer does not keep a Node process alive.

## `PackResult`

| Field | Type | Meaning |
| --- | --- | --- |
| `bytes` | `Uint8Array` | The pack. Pass it to `openPack`, save it, or upload it. |
| `toc` | `PackToc` | Its table of contents, as `openPack` reads it (`PackToc` from `zorzajs/asset`). |
| `stats` | `PackStats` | Per model (`assets`): its meshes with their vertex, index and byte counts, materials, joints, clips, node animation, selected nodes and texture transforms; per texture variant what was made (`textureVariants`); and per section its kind, raw and stored length and codec (`sections`), the TOC length and the total. `npx zorzajs pack --stats` prints these. |
| `warnings` | `string[]` | One warning per change or omission, such as a skipped extension or a missing texture variant. The CLI prints the full message. Production builds return [codes and values](#errors). |

The CLI also warns about a pack over 16 MiB; `buildPack` does not. Check `bytes.length` if you keep packs to that size.

## Codecs

The packer compresses and decompresses only through its codecs. Without `options.codecs` it uses its own, written for the packer from RFC 1950, RFC 1951 and RFC 8878:

- `deflateRaw` compresses sections (`deflate-raw` in the TOC) where that saves at least 1 % and 32 bytes, and the PNG files of impostor atlases. Sections use `{ level: 9, memLevel: 9 }`, atlases `{ level: 6, memLevel: 8 }`, as in zlib. The packer's compressor reads `level` as its search effort (0 stores the data, 1 to 3 match greedily, 4 to 9 match lazily with longer hash chains) and `memLevel` as the size of its hash table (2^(memLevel + 7) entries) and of its blocks (at most 2^(memLevel + 6) symbols).
- `inflate` decodes the image data of PNG textures (for `compress`, impostors and PNG density grids) and zlib-supercompressed KTX2 levels.
- `zstdDecompress` decodes Zstandard-supercompressed KTX2 levels: texture variants, and UASTC textures (`KHR_texture_basisu`). It reads every frame and block kind of RFC 8878 and checks a frame's checksum; it refuses frames that need a dictionary. It is given the size the level should take and refuses data that would decompress to more, before allocating for it. It is slower than Node's native Zstandard, which the CLI uses.

Every decompression is told how many bytes its caller expects (`maxBytes`), from headers the packer has already checked: a PNG's rows from its IHDR (each row a filter byte and its samples, over the seven Adam7 passes for an interlaced image), a KTX2 level's length from its format and size. A codec gives at most that many bytes and refuses data that would give more. The packer then holds the output to exactly that length, so a small file whose data expands beyond its headers is refused with a `GlbError` that names the file, what was decompressed and both sizes, whatever codec is used. PNG images larger than 16,384 texels on a side or 2^26 texels in all are refused before they are decoded.

KTX2 readers check the bounds of each metadata entry before reading it. They skip unknown binary values and limit the text they decode for `KTXorientation` and `KTXswizzle`. A pre-encoded texture variant needs rows in top-to-bottom order and columns in left-to-right order (`rd`).

A pack made with the packer's own codecs reads the same as the one the CLI makes from the same GLB: the same models, meshes, materials, textures and decoded sections. Its bytes differ where compression differs: the stored sections, their CRCs and offsets, and an impostor atlas's PNG file and hash. Over the 42 glTF sample models of the quality suite, its compressed sections are 1.3 % smaller than Node's zlib at the same settings.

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
| `inflate` | `(bytes: Uint8Array, maxBytes: number) => Uint8Array` | zlib streams (RFC 1950): PNG image data, zlib KTX2 levels. At most `maxBytes` bytes of output; data that would give more is refused. |
| `zstdDecompress` | `(bytes: Uint8Array, maxBytes: number) => Uint8Array` | Zstandard frames (RFC 8878): Zstandard KTX2 levels. At most `maxBytes` bytes of output; data that would give more is refused. |

The codecs are synchronous because `buildPack` is.

## Budget

A file's own bytes do not bound what packing it costs. An accessor without a buffer view, sparse storage over implicit zeros, an instance count, the nodes that place one mesh, a morph target, a PNG of one flat color, the last key time of a clip and an impostor's atlas all make the packer allocate and loop in proportion to a number, not to bytes. So the packer charges each input file for its work before doing it, and refuses the file with a `GlbError` when a total would pass that file's budget:

- `bytes`: the arrays it allocates for the file. These are the accessors it reads, decoded meshopt views, extracted and placed geometry, and what the mesh builder keeps of every part with the work arrays of its largest. They also include decoded images with their mip chains and block-compressed variants, impostor atlases, density grids and decompressed KTX2 levels.
- `steps`: the iterations of the loops the file sizes. These cover vertices, indices and texels, the cache optimiser's rescoring, posed clips (60 a second of a clip's duration), the nodes of the hierarchy and an impostor's supersamples.

The counters are cumulative and belong to one file, its GLB together with the volume and KTX2 files it brings. Each input starts afresh. Basis textures count 16 bytes and one step per level-zero texel before decoding. The packer also caps their decoded RGBA8 pixels at 1 GiB per input. Texture variants are made after every input is read and are charged to the file of the model that first used the image. A scene whose meshes, as its nodes place them, would cost more than the budget is refused before any of them is extracted, and an instanced node at its first instance.

The defaults grow with the file:

| | Per byte of the file | Floor | Cap |
| --- | ---: | ---: | ---: |
| `bytes` | 1,024 | 256 MiB | 2 GiB |
| `steps` | 1,024 | 8,388,608 (2^23) | 1,073,741,824 (2^30) |

These numbers come from the 42 glTF sample models of the quality suite, packed with and without `compress: ['bc']`, an 8 × 64 impostor and `nodeAnimation: false`, and from the inputs of the packer's tests and benchmark generators (595 packed inputs in all). Each limit stands above the most any of them needed:

| Limit | Most needed | By | Margin |
| --- | ---: | --- | ---: |
| bytes per byte of the file | 660 | MetalRoughSpheresNoTextures (0.3 MiB) with an impostor and BC variants: one sphere's accessors placed 102 times | 1.55× |
| bytes, file under 256 KiB | 156 MiB | MultiUVTest (42 KiB) with an impostor and BC variants: PNGs that compress well | 1.64× |
| bytes in all | 967 MiB | BoomBox (10 MiB) with an impostor and BC variants of its 2048² textures | 2.1× |
| steps per byte of the file | 466 | MetalRoughSpheresNoTextures with an impostor and BC variants | 2.2× |
| steps, file under 8 KiB | 4.6 million | InterpolationTest (7.8 KiB) with an impostor and BC variants | 1.83× |
| steps in all | 136 million | MetalRoughSpheresNoTextures with an impostor and BC variants | 7.9× |
 The floor also admits one image of 2,048 × 2,048 texels of any file size with one block-compressed format, at 56 bytes a texel decoded, filtered and encoded. A larger image has to bring bytes in proportion, or a larger budget. An impostor's atlas is sized by its option, not by the file: 16 × 128 with BC variants needs about 580 MB and 63 million steps for any model, more than the defaults of a small file, so give a budget with it.

`budget` replaces the defaults with absolute numbers for every input, and a field left out keeps its default. A value that is not a non-negative integer is refused with a `PackError` before any input is read. A refusal names the file, what asked, how much, the running total and the budget:

```text
x.glb: placing the scene's meshes needs 301990400 bytes, bringing the file's total to 301990400, over its budget of 268435456 bytes (PackBuildOptions.budget.bytes)
```

Some counts have limits of their own, whatever the budget: the vertices that instances or nodes sharing a mesh bake (2^26 in all), the morph targets of a mesh (65,535, what a clip's weights channel can count) and the distinct warnings a pack lists (1,000).

The pack lists the first 1,000 different warnings in order and ignores every repeat of a listed warning. Once the list is full, the packer keeps no additional warning texts. The final summary counts occurrences of omitted warnings, so each repeat of an omitted warning adds one to that count.

## Errors

The installed `zorzajs/pack` entry returns short codes for errors and warnings. A code is followed by the values for that message and a link to its row in the [error table](../errors.md). A value can be another code. For instance, an input error can give the file name, the code for the problem and a byte count.

The CLI and the development copy show the full message, such as `door.glb: not a GLB (missing 'glTF' magic)`. To read full messages in a Node script, run `node --conditions=development pack-level.mjs`. For a browser build, [enable the development condition](../../start/installing.md) in the bundler.

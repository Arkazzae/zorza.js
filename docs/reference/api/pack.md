# Packer API

> [!WARNING]
> `zorzajs/pack` is experimental in 0.7.2. Its names and options may change in a later minor release. The pack it writes is the stable `ZRZ1` format that `zorzajs/asset` reads.

Import `buildPack` from `zorzajs/pack` (`src/pack/index.ts`). It is the packer the CLI runs (`npx zorzajs pack`), as a library: it turns GLB files into one `.bin` pack in a browser, a worker or Node, with nothing to install or configure and no WebAssembly. Open the result with [`openPack`](packs.md) from `zorzajs/asset` or `zorzajs`. The [packing in the browser guide](../../guides/packing-in-the-browser.md) goes from a dropped file to a loaded model, with the limits of time and memory.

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
| `GlbError` | `class extends PackError` | The packer's refusal of an input. The [error message](#errors) identifies the file and the problem. |
| `PackError` | `class extends Error` | The class `zorzajs/asset` throws. `GlbError` extends it. |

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

The CLI runs the jobs on Node worker threads (`tools/pack/encode-threads.ts`): the calling thread hands out the bands, blocks on `Atomics.wait` until a worker answers, and takes the blocks with `receiveMessageOnPort`. It waits a quarter of a second at a time and looks at the workers between waits, so a worker that stops, never starts or never answers ends the command with an error instead of a hang. A browser has no way for a blocked thread to take a message, so a runner there needs `buildPack` in a worker and the blocks passed back through shared memory, which only a cross-origin-isolated page has; without one, leave `encode` out.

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

A file's own bytes do not bound what packing it costs. An accessor without a buffer view, sparse storage over implicit zeros, an instance count, the nodes that place one mesh, a morph target, a PNG of one flat colour, the last key time of a clip and an impostor's atlas all make the packer allocate and loop in proportion to a number, not to bytes. So the packer charges each input file for its work before doing it, and refuses the file with a `GlbError` when a total would pass that file's budget:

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
x.glb: placing the scene's meshes needs 301990400 bytes, bringing the file's total to 301990400, over its budget of 268435456 bytes (BuildOptions.budget.bytes)
```

Some counts have limits of their own, whatever the budget: the vertices that instances or nodes sharing a mesh bake (2^26 in all), the morph targets of a mesh (65,535, what a clip's weights channel can count) and the distinct warnings a pack lists (1,000).

The pack lists the first 1,000 different warnings in order and ignores every repeat of a listed warning. Once the list is full, the packer keeps no additional warning texts. The final summary counts occurrences of omitted warnings, so each repeat of an omitted warning adds one to that count.

## Errors

The installed `zorzajs/pack` entry returns short codes for errors and warnings. A code is followed by the values for that message and a link to its row in the [error table](../errors.md). A value can be another code. For instance, an input error can give the file name, the code for the problem and a byte count.

The CLI and the development copy show the full message, such as `door.glb: not a GLB (missing 'glTF' magic)`. To read full messages in a Node script, run `node --conditions=development pack-level.mjs`. For a browser build, [enable the development condition](../../start/installing.md) in the bundler.

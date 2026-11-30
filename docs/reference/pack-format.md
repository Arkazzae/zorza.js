# Pack format

An overview of the `.bin` pack file: what it holds, why it looks the way it does, and where the exact definitions live. It does not repeat byte layouts. Those are in [ARCHITECTURE.md §8](../../ARCHITECTURE.md#8-assets) and in the source of truth, `src/asset/pack-format.ts`, which the packer (`tools/pack.ts`) and the runtime reader (`src/asset/pack-reader.ts`) both import. To make and load packs, see the [pack guide](../guides/assets-and-packs.md).

## What a pack is

A pack is the form assets take for the engine: geometry in exactly the bytes the GPU buffers need, images as the encoded bytes the browser decodes, and a JSON table of contents that says what is where. Nothing in the browser parses a model. Loading is: read the table, inflate a section if it is compressed, `writeBuffer`.

| Property | Value |
| --- | --- |
| Extension | `.bin`. Some hosts serve only a fixed list of file extensions; `.bin` is on such lists. The magic identifies the file. |
| Magic and version | `ZRZ1`, format version 1. A reader rejects any other version. |
| Byte order | Little-endian. |
| Layout | A 32-byte header, a JSON table of contents (TOC), then sections in loading-priority order. |
| Header flags | Reserved. None is defined in version 1; a reader rejects a set bit. |
| Compression | Per section, raw or `deflate-raw` (decoded with the browser's `DecompressionStream`). |
| Integrity | A CRC-32 of the TOC, one of the header, and one per section. The reader checks sections by default (`verify: true`). |
| Size limits | A decoded TOC up to 64 MiB and a decoded section up to 1 GiB are accepted by the reader. The packer warns above 16 MiB per pack; keep packs at or below that and split a game into several. |

## Why the TOC comes first

Hosts may not honour HTTP range requests (see [restrictive embeds](../guides/restrictive-embeds.md)). With the TOC at the front, a sequential stream is enough: `openPackStream` parses the header and TOC from the first bytes and hands out each section as soon as all of its bytes have arrived, while only the section being received is buffered. Sections are written in the order they should become usable (geometry first, large images last by default), so a game can start drawing before the last texture arrives. `openPack` takes a complete `ArrayBuffer` instead; raw sections are then zero-copy views.

## What the TOC describes

| Entry | Meaning |
| --- | --- |
| `sections` | Name, kind, offset, stored and raw length, codec and CRC-32 of every byte range. Offsets are 8-aligned and ascending. |
| `models` | One per prepared GLB: its meshes, materials, skeleton, clips and bounds. A game spawns the meshes of a model. |
| `meshes` | One vertex section and one index section, with absolute indices; `submeshes` (one draw range per material); `parts` (the source primitives inside them, so a game can hide one); the position and uv0 dequantisation ranges; tight `boundsMin`/`boundsMax`; `vertexColors` when `COLOR_0` was packed; `morph` when the mesh has morph targets (`targets`, its `morph` section of snorm16 deltas, `attributes`, `scales`, default `weights`, `names`, and the `skeleton` and `firstWeight` of the clips that drive them). A group over 65 535 vertices is split into several meshes that share one quantisation box. |
| `materials` | The material model of the [materials guide](../guides/materials-and-textures.md), plus per-texture samplers and texture transforms as the file gave them, and `specular` for `KHR_materials_specular`. |
| `textures` | Encoded images (PNG, JPEG or WebP), stored once per pack by content hash, tagged with their usages (base colour and emissive are sRGB; normal and occlusion-roughness-metallic data are linear). |
| `skeletons`, `clips` | Joint tables and animation tracks. Each clip names its encoding: `sampled-f32` (the tracks as they are) or `reduced-q16` (keyframe-reduced within a model-space tolerance, rotations in 48 bits). A clip that animates morph weights is `sampled-f32` and has channels of path 3 (weights); the skeleton lists the rest weights its clips drive. |

The byte layouts of the two vertex formats are fixed by the renderer ([ARCHITECTURE.md §5](../../ARCHITECTURE.md#vertex-layouts)): 24 bytes per vertex for static meshes, 32 for skinned ones. Section layouts for skeletons and clips are given by `skeletonSectionLayout`, `clipSectionLayout` and `reducedClipSectionLayout` in `src/asset/pack-format.ts`.

## Compatibility

A field is added to the TOC only when it is true or present, so a pack that does not use a feature keeps its bytes and older packs read as before. Examples recorded in ARCHITECTURE.md: `vertexColors` and `morph` on a mesh, `unlit` and `specular` on a material, the texture sampler and transform entries. The packer writes `GENERATOR` into the TOC (`Zorza.js tools/pack.ts v1`), which `--inspect` prints.

## Inspecting

```sh
node tools/pack.ts --inspect level.bin
```

Prints the header, every section with its stored and raw length, codec and CRC, and every model, and fails when a length or a checksum disagrees. See [tools](tools.md#packts).

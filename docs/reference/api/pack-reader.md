# Pack Reader API

Exported from `zorzajs` and `zorzajs/asset` (`src/asset/pack-reader.ts`). Pure TypeScript that runs in both browsers and Node.

## Functions & errors

| Export | Signature | Meaning |
| --- | --- | --- |
| `fetchPackStream` | `(url: string, options?: StreamPackOptions) => Promise<Pack>` | Fetches a `.bin` pack and opens it sequentially (`init`, `verify`, `onProgress`, `onSection`). Falls back to `openPack` if `response.body` is null. Throws `PackError` on HTTP error. |
| `openPackStream` | `(stream: ReadableStream<Uint8Array>, options?: StreamPackOptions) => Promise<Pack>` | Resolves once header and TOC are parsed; yields sections as bytes arrive. |
| `openPack` | `(buffer: ArrayBuffer \| Uint8Array, options?: OpenPackOptions) => Promise<Pack>` | Opens an in-memory pack (raw sections are zero-copy views). |
| `placeModel` | `(content: PackContent, model: string, position, rotation = [0,0,0,1], scale = 1) => StaticInstanceDesc[]` | Builds static placements for all static-layout meshes of `model` (`scale`: number or `[sx, sy, sz]`). Skips skinned meshes. |
| `packLevel` | `(pack: Pack, placements: PackPlacement[], options?: PackContentOptions) => Promise<PackLevel>` | Builds one level of a streamed region (`textures`, `materials`, `meshes`, static `statics`, `textureKeys`, `textureBytes`) from `placements` (`{ model, position, rotation?, scale? }`). Skips skinned meshes. See [Details for `packLevel` and `content()`](#details-for-packlevel-and-content). |
| `chooseTextureVariant` | `(texture: TocTexture, use: TextureUse, compression: TextureCompression) => TocTextureVariant \| null` | Selects the first block-compressed variant matching `use` and `compression` (`bc`, `astc`, `etc2`), or `null` if none fits. |
| `reducedToSampled` | `(reduced: ReducedClipData) => ClipData` | Dequantizes a `reduced-q16` animation clip into sampled float tracks. |
| `PackError` | `class extends Error` | Thrown on corrupt, truncated, checksum-failing, or unsupported packs. |

**Options:** `verify` (default `true`: checks section CRC-32 and vertex index bounds), `onProgress(loaded, total)`, `onSection(index, bytes)`, `init` (`RequestInit` for `fetchPackStream`).

## `Pack`

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `toc`, `header`, `byteLength`, `verify` | readonly metadata | Parsed TOC (`models`, `meshes`, `materials`, `textures`, `skeletons`, `clips`, `sections`), header, file size, verification flag |
| `done` | `Promise<void>` | Settles when the full stream has been consumed |
| `content(modelNames?, options?)` | `Promise<PackContent>` | Decodes meshes, textures, and materials for all or named models (indices local to returned arrays), plus `models`, `textureSources`, `warnings`, and `MaterialDesc.animatedUv`. See [Details for `packLevel` and `content()`](#details-for-packlevel-and-content). |
| `mesh(ref)` | `Promise<MeshDesc>` | Single mesh by index or name |
| `lines(model)` | `Promise<PackLines[]>` | A model's points and lines, by name or index: `{ name, kind, positions, colors, indices }` each, the description a scene draws them with and point and line picking takes. Positions are in model space; indices are checked when the pack verifies. |
| `skeleton(index)` | `Promise<SkeletonData>` | Skeleton joint table and inverse bind matrices |
| `clip(index)` | `Promise<ClipData>` | Sampled animation clip (dequantizes `reduced-q16` clips); `targets` (`ClipTarget[]`: model-local material, slot, the file's transform as `rest`) names what its texture-transform channels move, `skeleton` −1 when it moves no node |
| `reducedClip(index)` | `Promise<ReducedClipData>` | Compressed clip as stored |
| `modelIndex(name)`, `meshIndex(name)` | `number` | Index lookup (throws `PackError` if missing) |
| `section(index)` | `Promise<Uint8Array>` | Decoded, CRC-checked bytes of one section |
| `release(indices?)` | `void` | Releases buffered decoded sections in stream mode (no-op in buffer mode) |

## Details for `packLevel` and `content()`

- **Block compression (`options.compression`).** Pass `engine.caps` (`bc`, `astc`, `etc2`). When a texture has a variant the device samples, its levels load as `TextureDesc.compressed` using the first supported family in the order `bc`, `astc`, `etc2`. Other textures fall back to their embedded image; a texture packed without an image fails and names the families it requires.
- **Editable textures (`options.editable`).** Pass TOC names or indices to force those textures to load as editable images regardless of device compression support, for runtime scene edits.
- **Returned metadata (`content()`).** Includes the `models` map (per-model `meshes`, `skeleton`, `clips`, `materials` mapping model-local indices to content indices, `-1` when unused), `textureSources` (per texture, the `toc.textures` index it came from — an image used as both colour and data produces two entries), `warnings`, and `MaterialDesc.animatedUv` for slots moved by loaded texture-transform tracks.
- **Streaming metadata (`packLevel`).** `textureBytes` estimates full-size GPU bytes: either the loaded compressed levels or the image's RGBA8 texels (RG only for normal maps) plus generated mips (`0` when the pack records no dimensions). Equal `textureKeys` identify the same texture across any pack (content hash, usage, colour space, mipmapping, and block format or image type), allowing streamed regions to share one GPU texture.

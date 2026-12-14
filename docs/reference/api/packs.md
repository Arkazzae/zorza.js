# Pack Reader API

Exported from `zorzajs` and `zorzajs/asset` (`src/asset/pack-reader.ts`). Pure TypeScript that runs in both browsers and Node.

## Functions & errors

| Export | Signature | Meaning |
| --- | --- | --- |
| `fetchPackStream` | `(url: string, options?: StreamPackOptions) => Promise<Pack>` | Fetches a `.bin` pack and opens it sequentially (`init`, `verify`, `onProgress`, `onSection`). Falls back to `openPack` if `response.body` is null. Throws `PackError` on HTTP error. |
| `openPackStream` | `(stream: ReadableStream<Uint8Array>, options?: StreamPackOptions) => Promise<Pack>` | Resolves once header and TOC are parsed; yields sections as bytes arrive. |
| `openPack` | `(buffer: ArrayBuffer \| Uint8Array, options?: OpenPackOptions) => Promise<Pack>` | Opens an in-memory pack (raw sections are zero-copy views). |
| `placeModel` | `(content: PackContent, model: string, position, rotation = [0,0,0,1], scale = 1) => StaticInstanceDesc[]` | Builds static placements for all static-layout meshes of `model` (`scale`: number or `[sx, sy, sz]`). Skips skinned meshes. |
| `packLevel` | `(pack: Pack, placements: PackPlacement[], options?: PackContentOptions) => Promise<PackLevel>` | The models of `placements` (`{ model, position, rotation?, scale? }`) as one level of a streamed region: their `textures`, `materials` and `meshes`, their static meshes placed as `statics` (as `placeModel` places them; skinned meshes are not), and a `textureKeys` and a `textureBytes` entry per texture. `options` load the textures as `content()` does. `textureBytes` is what the texture takes on the GPU at full size: the levels of the variant loaded, or the image's texels (RGBA8, R and G only for a normal map) with the mip chain the engine generates (0 when the pack has no size for the image). Equal keys mean the same image made into the same texture (content hash, use, colour space, mipmapping, and the block format of the variant loaded or the image's type), in any pack, so regions that share an image can keep one texture. |
| `PackError` | `class extends Error` | Thrown on corrupt, truncated, checksum-failing, or unsupported packs. |

**Options:** `verify` (default `true`: checks section CRC-32 and vertex index bounds), `onProgress(loaded, total)`, `onSection(index, bytes)`, `init` (`RequestInit` for `fetchPackStream`).

## `Pack`

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `toc`, `header`, `byteLength`, `verify` | readonly metadata | Parsed TOC (`models`, `meshes`, `materials`, `textures`, `skeletons`, `clips`, `sections`), header, file size, verification flag |
| `done` | `Promise<void>` | Settles when the full stream has been consumed |
| `content(modelNames?, options?)` | `Promise<PackContent>` | Decodes meshes, textures, materials for all or named models (indices local to returned arrays). With `options.compression` (`engine.caps`: the block-compressed families the device samples, `bc`, `astc` and `etc2`), a texture with a variant the device samples loads its levels as `TextureDesc.compressed`, from the first family in the order `bc`, `astc`, `etc2` that has one for its use; any other texture loads its image, and one packed without its image fails with the families it needs. `options.editable` (TOC names or indices) loads those textures as images whatever the device samples, for scene edits that write to them. Also returns the `models` map (per model `meshes`, `skeleton`, `clips`, `materials`: model-local → content index, −1 unused), `textureSources` (per texture, the `toc.textures` index it came from: an image used as colour and as data gives two) and `warnings`; slots a loaded clip's texture-transform tracks move are in `MaterialDesc.animatedUv` |
| `mesh(ref)` | `Promise<MeshDesc>` | Single mesh by index or name |
| `lines(model)` | `Promise<PackLines[]>` | A model's points and lines, by name or index: `{ name, kind, positions, colors, indices }` each, the description a scene draws them with and point and line picking takes. Positions are in model space; indices are checked when the pack verifies. |
| `skeleton(index)` | `Promise<SkeletonData>` | Skeleton joint table and inverse bind matrices |
| `clip(index)` | `Promise<ClipData>` | Sampled animation clip (dequantizes `reduced-q16` clips); `targets` (`ClipTarget[]`: model-local material, slot, the file's transform as `rest`) names what its texture-transform channels move, `skeleton` −1 when it moves no node |
| `reducedClip(index)` | `Promise<ReducedClipData>` | Compressed clip as stored |
| `modelIndex(name)`, `meshIndex(name)` | `number` | Index lookup (throws `PackError` if missing) |
| `section(index)` | `Promise<Uint8Array>` | Decoded, CRC-checked bytes of one section |
| `release(indices?)` | `void` | Releases buffered decoded sections in stream mode (no-op in buffer mode) |

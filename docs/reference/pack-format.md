# Pack format (`ZRZ1`)

Overview of the `.bin` binary asset pack format. Exact byte layouts live in the single source of truth `src/asset/pack-format.ts` (shared by `tools/pack.ts` and `src/asset/pack-reader.ts`) and in [Assets internals](../architecture/assets-and-packs.md).

For packing and loading workflows, see [Assets and packs](../guides/assets-and-packs.md).

## Header & layout

| Property | Specification |
| --- | --- |
| Extension | `.bin` (allowed by restrictive embed host allowlists) |
| Magic & version | `ZRZ1`, version `1`, little-endian (other versions rejected) |
| Header | 32 bytes: magic (`4 B`), version (`u32`), TOC offset (`u64 = 32`), TOC byte length (`u32`), flags (`u32 = 0`), TOC CRC-32 (`u32`), header CRC-32 (`u32`) |
| TOC | UTF-8 JSON immediately following header, zero-padded to 8-byte alignment |
| Sections | 8-byte aligned, strictly ascending offsets, compressed per section with `raw` or `deflate-raw` (`DecompressionStream`), CRC-32 checked by default |
| Limits | Reader accepts decoded TOC `≤ 64 MiB` and decoded section `≤ 1 GiB`. Packer warns above `16 MiB` per pack |

## Why the TOC comes first

> [!NOTE]
> Placing the table of contents at byte 32 eliminates any need for HTTP `Range` requests. `fetchPackStream` and `openPackStream` parse metadata from the first chunk and yield each section in loading-priority order (geometry and skeletons first, large images last) while buffering only the in-flight section. `openPack(arrayBuffer)` returns zero-copy views on raw sections.

## TOC entries

| Entry | Contents |
| --- | --- |
| `sections` | `name`, `kind`, `offset`, `length`, `rawLength`, `codec`, `crc32` |
| `models` | Per packed GLB: mesh indices, materials, skeleton index, clip indices, bounds, optional `nodes` (selected nodes in selection order: `name`, glTF `source` index and `joint` in the model's skeleton; an entry's position is its model-local id) |
| `meshes` | Vertex/index section indices, `submeshes`, source primitive `parts`, quantization bounds (`aabbMin`/`Max`, `uvMin`/`Max`), tight `boundsMin`/`Max`, optional `vertexColors` and `morph` metadata |
| `materials` | PBR factors, texture references, samplers, `KHR_texture_transform`, optional `unlit`, `specular`, `ior`, `glass`, and `animatedUv` |
| `textures` | Content-deduplicated encoded PNG/JPEG/WebP images tagged by usage (`srgb` vs `linear`) |
| `skeletons`, `clips` | Joint hierarchies, inverse bind matrices, `sampled-f32` or `reduced-q16` (48-bit rotations) tracks, plus morph weight channels (path 3) and texture-transform channels (paths 4–6: offset, rotation, scale; `joint` indexes `TocClip.targets`; `skeleton` −1 for a clip that moves only materials) |

Vertex streams use the fixed renderer layouts (`24 B` static, `32 B` skinned). Skeleton and clip binary layouts are defined by `skeletonSectionLayout`, `clipSectionLayout`, and `reducedClipSectionLayout` in `src/asset/pack-format.ts`.

For meshes that sample both material UV sets, `mesh.secondaryUv` points to a `vertices` section with two little-endian float32 values per vertex in primary vertex order. The primary stride and the lightmap or color fields keep their layout. A material marked `secondaryUv: true` reads that stream for texture references whose `texCoord` differs from its packed primary basis.

## Inspecting a pack

```sh
npx zorzajs inspect level.bin
# or from a source checkout:
node tools/pack.ts --inspect level.bin
```

Prints header metadata, generator string, every section's size/codec/CRC, and every model, failing if any length or checksum disagrees.

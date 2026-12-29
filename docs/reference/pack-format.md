# Pack format (`ZRZ1`)

Overview of the `.bin` binary asset pack format. Exact byte layouts live in the single source of truth `src/asset/pack-format.ts` (shared by `tools/pack.ts` and `src/asset/pack-reader.ts`) and in [Assets internals](../architecture/assets-and-packs.md).

For packing and loading workflows, see [Assets and packs](../guides/assets-and-packs.md).

## Header & layout

| Property | Specification |
| --- | --- |
| Extension | `.bin` (allowed by restrictive embed host allowlists) |
| Magic & version | `ZRZ1`, version `1`, little-endian (other versions rejected) |
| Header | 32 bytes: magic (`4 B`), version (`u32`), TOC offset (`u64 = 32`), TOC byte length (`u32`), flags (`u32`: 0, or 1 for a compressed TOC), TOC CRC-32 (`u32`), header CRC-32 (`u32`) |
| TOC | UTF-8 JSON right after the header, zero-padded to 8 bytes. With flag 1 it is stored as its length (`u32`) and the JSON deflate-raw |
| Sections | 8-byte aligned, strictly ascending offsets, compressed per section with `raw` or `deflate-raw` (`DecompressionStream`), CRC-32 checked by default |
| Limits | Reader accepts decoded TOC `≤ 64 MiB` and decoded section `≤ 1 GiB`. From 0.9.0 the packer refuses a larger TOC. The CLI warns above `16 MiB` per pack |

From 0.9.0 a TOC of 4 KiB or more is stored compressed, under header flag 1. The length and CRC-32 in the header are those of the stored form. A reader from 0.8 or before refuses such a pack (`pack: unknown header flags 0x1`). A TOC that shrinks past what a reader inflates (1 MiB and 200 times its stored size) stays plain.

`compressToc: false` (`--no-toc-compression`) keeps the TOC plain. A shorter TOC is always plain, so small packs keep their bytes.

A TOC of more than 1 MiB, plain or compressed, may hold at most 1024 lists and objects and one more for every 12 bytes of its JSON. A reader refuses more before it parses the text.

## Why the TOC comes first

> [!NOTE]
> Placing the table of contents at byte 32 eliminates any need for HTTP `Range` requests. `fetchPackStream` and `openPackStream` parse metadata from the first chunk and yield each section in loading-priority order (geometry and skeletons first, large images last) while buffering only the in-flight section. `openPack(arrayBuffer)` returns zero-copy views on raw sections.

## TOC entries

| Entry | Contents |
| --- | --- |
| `sections` | `name`, `kind`, `offset`, `length`, `rawLength`, `codec`, `crc32` |
| `models` | Per packed GLB: mesh indices, materials, skeleton index, clip indices, bounds, optional `nodes` (selected nodes in selection order: `name`, glTF `source` index and `joint` in the model's skeleton; an entry's position is its model-local id), optional `lines` (points and lines: `name`, `kind` `points`, `segments` or `strip`, `vertexCount`, a `vertices` section of float32 positions, one of float32 linear colours or −1, an `indices` section of uint32 indices or −1 with `indexCount`, and bounds), optional `impostor` ([below](#impostors)) |
| `meshes` | Vertex/index section indices, `submeshes`, source primitive `parts`, quantization bounds (`aabbMin`/`Max`, `uvMin`/`Max`), tight `boundsMin`/`Max`, optional `vertexColors`, `morph` metadata and `attributes` (below) |
| `materials` | PBR factors, texture references, samplers, `KHR_texture_transform`, optional `unlit`, `specular`, `ior`, `glass`, `clearcoat` ([below](#clear-coat)), and `animatedUv` |
| `textures` | Content-deduplicated encoded PNG/JPEG/WebP/AVIF images tagged by usage (`srgb` vs `linear`), with optional block-compressed `variants` ([below](#texture-variants)); `section` is −1 for a texture packed without its image |
| `volumes` | Optional named R8 grids with `model`, `section`, `width`, `height` and `depth`. A `volume` section holds exactly `width × height × depth` decoded bytes, x fastest, then y, then z. An optional `predictor: 'z-delta'` subtracts the previous slice modulo 256 before DEFLATE. |
| `skeletons`, `clips` | Joint hierarchies, inverse bind matrices, `sampled-f32` or `reduced-q16` (48-bit rotations) tracks, plus morph weight channels (path 3) and texture-transform channels (paths 4–6: offset, rotation, scale; `joint` indexes `TocClip.targets`; property channels (path 7; `joint` indexes `TocClip.properties`); `skeleton` −1 for a clip that moves only materials or properties) |

Vertex streams use the fixed renderer layouts (`24 B` static, `32 B` skinned). Skeleton and clip binary layouts are defined by `skeletonSectionLayout`, `clipSectionLayout`, and `reducedClipSectionLayout` in `src/asset/pack-format.ts`.

For meshes that sample both material UV sets, `mesh.secondaryUv` points to a `vertices` section with two little-endian float32 values per vertex in primary vertex order. The primary stride and the lightmap or color fields keep their layout. A material marked `secondaryUv: true` reads that stream for texture references whose `texCoord` differs from its packed primary basis.

A mesh with application vertex attributes (`--attribute`) lists them in `attributes`, in order, as `{ name, size, section }`. Each `section` is a `vertices` section holding `size` little-endian `float32` values per vertex in vertex order. From 0.9.0 an entry may also have `format` (`unorm8x4`, `float16x2` or `float16x4`), and its section then holds one element of that format per vertex; `float32` entries have no `format`. A pack with such an entry needs 0.9.0 or newer: an older reader refuses it when it opens the pack, as a section of the wrong length (`pack: TOC meshes[0].attributes[0].section: holds 484 bytes, expected 121 × 12`). Without `--attribute name:format`, the packer writes a compact entry only for two or more normalized unsigned bytes a vertex. Names follow the same rules as `MeshInput.attributes` (at most 4 attributes and 16 floats per vertex). The packer writes the field only for a mesh that has attributes, so other packs keep their bytes. Readers from before attributes ignore the field and load the mesh without them.

A mesh kept once (`--shared-geometry`) has `placements`, a `vertices` section of one 48-byte little-endian record per copy: `float32` position (3), rotation quaternion (4) and scale per axis (3), then the glTF node index (`uint32`) and its instance (`int32`, −1 without `EXT_mesh_gpu_instancing`). The vertices are in the mesh's own space, and a record places them in model space. The packer writes the field only for such a mesh. Readers from before it ignore the field and load one copy at the origin.

A model packed with `statics` has one section of 64-byte records for all its meshes. Each mesh names it in `placements` and picks its own records with `placementRange`, `[first, count]`. A record holds the 48 bytes above, then the light mask, the visibility bits, the edit group (`uint32` each, group 0 for none) and a `uint32` of flags whose bit 0 turns shadows off.

A pack built with a library has `library.name`, and each texture left there has `library: true`, `section` −1 and no variants. Its `hash` finds it in the library. A reader from before 0.9.0 refuses such a pack.

## Authored scene metadata

The optional `models[i].authored` object records one selected scene. Its `source` is the glTF index or −1 for a file with no scenes. The separate `models[i].nodes` array still selects joints. The header and section layout stay unchanged.

Nodes appear parent first. Both `source` and `parent` refer to original node indices. A root has parent −1. Each node stores a column-major local matrix and its own visibility. The optional camera and light indices address definitions inside this scene. The scene and its nodes may retain named scalar `extras` values.

Each mesh index belongs to one source node, except a mesh with `placements`, which every node that places it lists. The TOC uses pack indices and `Pack.content` remaps them to the loaded meshes. Static vertices already include the world transform. See [authored scenes](api/pack-reader.md#authored-scenes) for placement.

## Compatibility for density volumes

Density volumes are not qualified in 0.7.0 ([Volumetric media](api/volumes-and-atmosphere.md#volumetric-media)), and their section may change in a later minor release.

The reader still accepts earlier packs. Building without density sidecars omits the `volumes` table. A 0.6.0 reader rejects packs with a `volume` section as an unsupported section kind, so keep density in its own pack when sharing a geometry pack with a 0.6.0 consumer. Current readers validate the table against the decoded section size. The packer applies the slice predictor when it saves space after compression. Raw sections and earlier DEFLATE sections keep their original byte layout. `await pack.volume(name)` reverses the predictor and returns `{ size, density }` for a scene's volume declaration.

## Texture variants

A texture can carry block-compressed copies of its image, which a device that samples their format loads in place of the image and keeps compressed in GPU memory. Desktop GPUs sample BC; phones sample ASTC and ETC2, not BC, and without a variant they decode the image to RGBA8, at four to eight times the memory. The packer makes variants of each family with `--compress bc`, `astc` and `etc2`, and takes them pre-encoded with `--texture-variant` ([tools](tools.md#packts)); [which family for which devices](../guides/assets-and-packs.md#which-family-for-which-devices) says which to build.

Formats have WebGPU's names. Each belongs to a family, which a device samples as a whole (`engine.caps.bc`, `.astc`, `.etc2`), and serves one or two of a texture's uses:

| Family | Format | Block | Bytes per block | Serves |
| --- | --- | --- | --- | --- |
| `bc` | `bc7-rgba-unorm-srgb` | 4 × 4 | 16 | sRGB color: base color, emissive, specular |
| `bc` | `bc7-rgba-unorm` | 4 × 4 | 16 | Linear data: occlusion, metallic-roughness, transmission, thickness, clear coat strength and roughness |
| `bc` | `bc5-rg-unorm` | 4 × 4 | 16 | A normal map's X and Y, the material's or its clear coat's (the shader rebuilds Z) |
| `astc` | `astc-<W>x<H>-unorm-srgb` | W × H | 16 | sRGB color |
| `astc` | `astc-<W>x<H>-unorm` | W × H | 16 | Linear data, and a normal map's X in R and Y in G |
| `etc2` | `etc2-rgba8unorm-srgb`, `etc2-rgb8unorm-srgb` | 4 × 4 | 16, 8 | sRGB color (RGB8 has no alpha: it reads 1) |
| `etc2` | `etc2-rgba8unorm`, `etc2-rgb8unorm` | 4 × 4 | 16, 8 | Linear data |
| `etc2` | `eac-rg11unorm` | 4 × 4 | 16 | A normal map's X and Y |

ASTC's footprints W × H are WebGPU's 14: 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10 and 12x12, for 8 down to 0.89 bits a texel. The punch-through, R11 and signed ETC2/EAC formats and ASTC HDR serve no texture use and are not taken. The shader reads the same channels from every format, so no format needs a texture swizzle, which WebGL 2 lacks.

A texture has these uses: sRGB color unless its `colorSpace` is `linear`, linear data unless it is `srgb`, and a normal map when its `usages` include `normal` or `clearcoatNormal`. Each entry of `textures[i].variants` gives:

| Field | Contents |
| --- | --- |
| `format` | One of the formats above, at most once per texture, serving at least one of the texture's uses. Within one family at most one variant serves each use, so a texture has at most one variant per use in each family; one linear ASTC variant may serve both the data and the normal use |
| `section` | An `image` section holding the levels back to back |
| `width`, `height` | Level 0, a whole number of the format's blocks in both directions (WebGPU asks that of a compressed texture without its optional `texture-compression-unaligned` feature, which the engine does not use) |
| `levels` | `{ offset, length }` per mip level, largest first: byte ranges of the section's decoded bytes, ascending and not overlapping. A level of `w × h` takes `ceil(w/W) · ceil(h/H) · B` bytes for the format's block of W × H texels and B bytes: smaller levels are padded to whole blocks, and a level smaller than a block takes one. The chain runs down to 1 × 1 or stops before |

The reader rejects a TOC whose variants break any of these rules before it reads a section.

The reader picks, for each texture and use, the variant of the first family the device samples, in the order `bc`, `astc`, `etc2` (WebGPU guarantees BC, or both ETC2 and ASTC), and loads the image when no family the device samples has one (`PackContentOptions.compression`, which takes `engine.caps`). A texture used as two things, say a normal map and data, is loaded once per use. The reader carries no table of the formats and loads nothing for variants: it derives what it needs, a format's family, uses, color space and block, from the name, so a pack with variants opens as early as one without. The engine loads its block-compressed texture code only for a scene or edit that has a `TextureDesc.compressed`, beside the texture upload.

**How the packer builds variants:**

- Mip levels are filtered from PNG pixels (or decoded level 0 of `KHR_texture_basisu` KTX2) using linear-light bilinear filtering matching the GPU mip generator, then encoded.
- **ETC2** picks RGB8 when all texels are opaque and RGBA8 otherwise; **ASTC** uses `--astc-block` (default `4x4`, falling back to `4x4` when dimensions are multiples of 4 but not the chosen footprint), with normal maps storing X/Y in R/G.
- JPEG, WebP, AVIF and non-multiple-of-4 images keep their source image only (with a warning). Pre-encoded ASTC normal maps are validated for R/G channel layout, and any ASTC block requiring HDR or illegal encoding is refused ([tools](tools.md#packts)).

A texture packed with `--no-image-fallback` has `section: −1` and only its variants, and a device that samples none of their families cannot load it. The packer leaves an image out only when each of its uses has a variant in every family the pack holds. Readers from before variants ignore the `variants` field and load the image, but they reject a pack with any `section: −1` texture.

### One family per pack

A pack is streamed whole, without range requests, so a device downloads every variant in it, of every family, though it loads one family at most. The format allows several families in one pack, which is useful for local testing, but deliver one family per pack, each with its images or without, and choose the URL from `engine.caps`:

```ts
const family = engine.caps.bc ? 'bc' : engine.caps.astc ? 'astc' : engine.caps.etc2 ? 'etc2' : 'images';
const pack = await fetchPackStream(new URL(`levels/forest-${family}.bin`, document.baseURI).href);
const level = await packLevel(pack, placements, { compression: engine.caps });
```

`--stats` and `zorzajs inspect` say when a pack holds more than one family. [Which family for which devices](../guides/assets-and-packs.md#which-family-for-which-devices) says which packs to build.

## Compatibility for ASTC and ETC2 variants

ASTC and ETC2/EAC variants are new in 0.7.2. A pack whose variants are all BC keeps its bytes. A reader from 0.7.1 or before rejects a pack with an ASTC or ETC2/EAC variant as a whole, before it reads a section: its TOC check takes only `bc7-rgba-unorm`, `bc7-rgba-unorm-srgb` and `bc5-rg-unorm` as a variant's `format` (`pack: TOC textures[i].variants[j].format: expected one of bc7-rgba-unorm, bc7-rgba-unorm-srgb, bc5-rg-unorm, got "astc-6x6-unorm-srgb"`), even when the texture keeps its image. Keep such variants out of packs that a 0.7.1 consumer loads, or give it a BC pack.

## Material variants

For optional [`KHR_materials_variants`](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_variants), read `pack.toc.models[i].materialVariants`. Its `names` array keeps source order. Use the index to distinguish variants with the same name.

| Field | Contents |
| --- | --- |
| `bindings[]` | `mesh` indexes `pack.toc.meshes`. `part` indexes that mesh's `parts` after baking and splitting. The default material is `mesh.submeshes[part.submesh].material` on those records. |
| `lines[]` | Optional bindings for points and lines. `line` indexes the model's `lines`. `material` indexes the default in `pack.toc.materials`. |
| `mappings[]` | Each binding lists alternatives. `material` indexes `pack.toc.materials` and `variants` lists indices into `names`. Each variant can occur only once per binding. |

The pack includes materials and images used only by alternatives. `pack.content()` loads the default draw materials. Inspect the alternatives through the TOC. A primitive with no matching mapping keeps its default.

`materialVariants.prepared` is `true` from 0.9.0. The packer then builds meshes for switching: parts with different mappings become separate submeshes, and a variant with a normal map gets tangents. [`zorzajs/variants`](api/variants.md) selects variants at run time.

The default material determines baked UVs and tangents. Pack an older file again when `withVariants` refuses it.

## Clear coat

A material with `KHR_materials_clearcoat` carries `clearcoat`. The packer writes it only when the coat factor is above zero, so packs of uncoated models keep their bytes.

| Field | Contents |
| --- | --- |
| `factor` | The coat's strength, in (0, 1] |
| `roughnessFactor` | The coat's roughness, in [0, 1] (0 when the file gives none) |
| `texture` | Strength, read in R, or null |
| `roughnessTexture` | Roughness, read in G, or null |
| `normalTexture` | The coat's own normal map, or null. Without it the coat is not normal-mapped, whatever the base is |
| `normalScale` | `clearcoatNormalTexture.scale` (1 when absent) |

Its images carry the usages `clearcoat`, `clearcoatRoughness`, and `clearcoatNormal`, all linear. The engine's reader gives the coat to the material (`MaterialDesc.clearcoat`), its strength and roughness images as linear textures and its normal map as a normal map; both backends draw it. Readers from before the coat ignore the `clearcoat` field, but they reject a pack whose textures carry any of the three usages. A coat with only factors loads in them, and one with textures does not.

## Sheen

A material with `KHR_materials_sheen` carries `sheen`, only when its colour factor is not black, so other packs keep their bytes.

| Field | Contents |
| --- | --- |
| `colorFactor` | Linear RGB, each in [0, 1] |
| `roughnessFactor` | In [0, 1] (0 when the file gives none) |
| `colorTexture` | The colour, sRGB, read in RGB, or null |
| `roughnessTexture` | The roughness, linear, read in A, or null |

Its images carry the usages `sheenColor` and `sheenRoughness`. Readers from before sheen ignore the field, but they reject a pack whose textures carry either usage.

## Diffuse roughness

A material with `KHR_materials_diffuse_roughness` carries `diffuseRoughness`, only when its factor is above 0.

| Field | Contents |
| --- | --- |
| `factor` | In (0, 1] |
| `texture` | Multiplies the factor, linear, read in R, or null |

Its image carries the usage `diffuseRoughness`. Readers from before it ignore the field, but they reject a pack whose textures carry the usage.

## Iridescence

A material with `KHR_materials_iridescence` carries `iridescence`, only when its factor is above 0.

| Field | Contents |
| --- | --- |
| `factor` | In (0, 1] |
| `ior` | The film's index of refraction, at least 1 |
| `thicknessMinimum`, `thicknessMaximum` | The film's thickness in nanometres, at least 0 |
| `texture` | Multiplies the factor, linear, read in R, or null |
| `thicknessTexture` | Blends between the two thicknesses, linear, read in G, or null |

Its images carry the usages `iridescence` and `iridescenceThickness`. Readers from before it ignore the field, but they reject a pack whose textures carry either usage.

## Anisotropy

A material with `KHR_materials_anisotropy` carries `anisotropy`, only when its strength is above 0. Its meshes have their tangents split at mirrored UV seams, as normal-mapped ones do.

| Field | Contents |
| --- | --- |
| `strength` | In (0, 1] |
| `rotation` | Radians from the tangent toward the bitangent |
| `texture` | The direction in RG and the strength in B, linear, or null |

Its image carries the usage `anisotropy`. Readers from before it ignore the field, but they reject a pack whose textures carry the usage.

## Impostors

A model packed with `--impostor <grid>x<tile>` carries `impostor`, the model drawn from `grid × grid` directions into two atlases of `grid · tile` texels a side, for its distant level. The packer writes it only when asked, so other packs keep their bytes.

| Field | Contents |
| --- | --- |
| `kind` | `sphere`: tile (i, j) is the model seen from the direction octahedral-decoded at ((i + 0.5) / grid, (j + 0.5) / grid). `hemisphere`: the same grid hemi-octahedral, with +y up, above the horizon only |
| `grid`, `tile` | Tiles along a side (1–64) and texels along a tile's side (4–512) |
| `color` | The color atlas, a texture with usage `impostorColor` (sRGB): base color times the factor times the vertex color, with straight coverage in alpha |
| `normal` | The normal atlas, usage `impostorNormal` (linear): the model-frame normal octahedral in RG, depth toward the viewer over the sphere's diameter in B, and coverage in A |
| `center`, `radius` | The model's bounding sphere. Each tile is an orthographic view fitted to it |

A tile's camera looks along −d, where d is the tile's direction. Its right is the world's +y crossed with d (with +z in place of +y when d is vertical), and its up is d crossed with right. Uncovered texels take the color and normal of the covered ones nearest them, so filtering pulls in no dark fringe. With `--compress bc`, both atlases get BC7 variants whose mip chains stop while a tile is still 4 texels, so no level mixes tiles. The color chain keeps each tile's coverage at alpha 0.5 at every level. The image fallback is mipmapped by the engine as any image is. Readers from before impostors ignore the field, but they reject a pack whose textures carry the two impostor usages.

## Inspecting a pack

```sh
npx zorzajs inspect level.bin
# or from a source checkout:
node tools/pack.ts --inspect level.bin
```

Prints header metadata, generator string, every section's size/codec/CRC, every model, and each texture's variants with their levels, failing if any length or checksum disagrees.

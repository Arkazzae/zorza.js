# Assets and pack format internals (§8)

Internals for the `ZRZ1` binary pack format (`src/asset/pack-format.ts`), runtime reader (`src/asset/pack-reader.ts`), vertex stream encoder (`src/asset/vertex-streams.ts`), and glTF packer (`tools/pack.ts`).

## Binary pack layout (`ZRZ1`, little-endian)

A `.bin` pack starts with a 32-byte header: magic `ZRZ1` (bytes `0..3`), format version `u32` `1` (`4..7`, other versions rejected), TOC offset `u64` always `32` (`8..15`), exact TOC byte length `u32` (`16..19`), flags `u32` `0` (`20..23`, non-zero bits rejected), TOC CRC-32 `u32` (`24..27`), and header `[0..27]` CRC-32 `u32` (`28..31`).

Immediately after the header sits a UTF-8 JSON table of contents zero-padded to 8-byte alignment, listing `sections` (`name`, `kind`, `offset`, `length`, `rawLength`, `codec`, `crc32`), `models`, `meshes`, `materials`, `textures`, `skeletons`, `clips`, `nodes`, `lights`, and `probes`. Sections follow at 8-byte aligned, strictly ascending offsets, compressed individually with `raw` or `deflate-raw` (`DecompressionStream`). Index sections pad to 4 bytes (`indexCount` is authoritative).

The reader accepts a decoded TOC up to 64 MiB and decoded sections up to 1 GiB; the packer warns above 16 MiB per pack. Files use the `.bin` extension for restrictive embed allowlists. Putting the TOC at byte 32 lets `openPackStream` and `fetchPackStream` parse metadata from the first chunk and yield each section as it arrives (buffering only the in-flight section), with zero HTTP `Range` requests. Default `priority` ordering places geometry and skeletons first, then small images and clips, then large images smallest-first.

## Geometry baking and glTF extensions

`src/asset/vertex-streams.ts` is shared by `tools/pack.ts` and `buildMesh`/`buildMeshes` so runtime-built and packed meshes emit identical vertex bytes (`24 B` static, `32 B` skinned). Groups over 65,535 vertices split into multiple meshes sharing one quantization box so seams stay exact under `uint16` indices.

- Pose bounds (`tools/pack/pose-bounds.ts`): skinned meshes with clips widen `boundsMin/Max` by sampling bind pose, rest pose, and every clip at keys and 60 Hz with a `+1/3` midpoint chord margin, emitted whenever it exceeds the dequant box by more than half a grid step.
- `EXT_mesh_gpu_instancing` (`tools/pack/instancing.ts`): expanded at pack time into model space (`<node>[k]` or `<node>[k]#p`). Rejects skinned instanced nodes, invalid accessors, zero quaternions, non-finite transforms, or more than `2²⁶` expanded vertices.
- Vertex colors and `KHR_materials_unlit`: `COLOR_0` packs into `uv.zw` as linear `unorm8` RGBA (`vertexColors: true`, clamping out-of-range values with a warning and dropping `TEXCOORD_1`). Unlit materials drop non-baseColor slots silently.
- `KHR_materials_specular`: stored in `TocMaterial.specular` and dropped with a warning if combined with `unlit`. Both weight (A) and color (RGB) textures bind as sRGB (alpha stays linear).
- Samplers (`src/asset/texture-sampler.ts`): the first textured slot (`baseColor`, then `normal`, `orm`, `emissive`, `specular`) picks the material's single sampler; mismatches warn. Non-mipmapped min filters (`NEAREST`, `LINEAR`) clamp LOD (`0` when both linear, else `0.25` with nearest mip).
- `KHR_texture_transform` (`src/asset/texture-transform.ts`): applies `uv' = T(offset) · R(rot) · S(scale) · uv`. Rotations, mirrored normal-mapped slots, and `TEXCOORD_1` bake into mesh `uv0` at pack time (`uvBake`); remaining scale and offset fold into instance records at load (`foldUv`); non-basis slots (`normal`, `orm`, `emissive`, `specular`) with distinct placements apply a 2×3 matrix in the fragment shader (parameter regions 1–2). Warns if quantization error exceeds 0.5 texel; fails on `texCoord > 1` or mismatched material override on a baked mesh.
- Node animation (`tools/pack/rigid.ts`): animated non-skinned nodes synthesize a skeleton named `nodes` (max 256 joints, joint 0 = `(root)`). Fails if a model mixes skinning with animated mesh nodes, exceeds 256 joints, or has zero rest scale or shearing matrices (`--no-node-animation` bakes rest pose instead).
- Morph targets: one pack mesh per morphed node (`<model>#morph:<node>` when multiple meshes exist). `POSITION`, `NORMAL`, and `TANGENT` deltas pack as per-target scaled `snorm16` pairs (`8`, `12`, or `20 B`). Bounds widen independently across `[min(0, default, clipMin), max(1, default, clipMax)]` (plus `4/27` cubic-spline tangent margin). Animated `weights` channels store as `CLIP_PATH_WEIGHTS` (path 3) on `sampled-f32` clips.
- Clip compression (`src/anim/compress.ts`): reduces keyframes within model-space tolerance, quantizing rotations to 48 bits (`reduced-q16`) and translations/scales to 16 bits. Clips carrying morph weight channels stay `sampled-f32`.

## Upcoming asset extensions (Decisions 22 & 23)

Two remaining glTF extensions are designed in the decision ledger:

- Second UV set (`TEXCOORD_1`, Decision 22): packs secondary UVs into `uv.zw` (`TocMesh.uv1`) on meshes without vertex colors or lightmaps, dequantized via `instance.lightmap` words with the lightmap flag clear. Target quality case: `MultiUVTest`.
- Material animation (`KHR_animation_pointer`, Decision 23): packs texture-transform offset, rotation, and scale tracks into `sampled-f32` clips (`TocClip.targets`, `skeleton: -1` if no joints), never baking or folding animated slots, driven at runtime via `createMaterialTracks` / `sampleMaterialTracks` and `scene.setTextureTransform` with dirty range upload. Target quality case: `PotOfCoalsAnimationPointer`.

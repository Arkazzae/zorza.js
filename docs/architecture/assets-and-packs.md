# Assets and pack format internals (§8)

Deep-dive specification of the `ZRZ1` binary pack format (`src/asset/pack-format.ts`), runtime reader (`src/asset/pack-reader.ts`), vertex stream encoder (`src/asset/vertex-streams.ts`), and glTF packer (`tools/pack.ts`).

## Binary pack layout (`ZRZ1`, little-endian)

1. **Header (32 bytes):**
   - `0..3`: magic `ZRZ1`
   - `4..7`: format version `u32` (`1`; any other version rejected)
   - `8..15`: TOC offset `u64` (always `32`)
   - `16..19`: TOC exact byte length `u32`
   - `20..23`: flags `u32` (`0` in v1; non-zero bits rejected)
   - `24..27`: TOC CRC-32 `u32`
   - `28..31`: header `[0..27]` CRC-32 `u32`
2. **TOC:** UTF-8 JSON zero-padded to 8-byte alignment. Describes `sections` (`name`, `kind`, `offset`, `length`, `rawLength`, `codec`, `crc32`), `models`, `meshes`, `materials`, `textures`, `skeletons`, `clips`, `nodes`, `lights`, and `probes`.
3. **Sections:** 8-byte aligned, strictly ascending offsets, compressed per section with `raw` or `deflate-raw` (decoded via `DecompressionStream`). Index sections pad to 4 bytes (`indexCount` is authoritative).

- **Limits:** Reader accepts decoded TOC ≤ 64 MiB and decoded section ≤ 1 GiB. Packer warns above **16 MiB** per pack. Extension is `.bin` for restrictive embed allowlists.
- **Streaming without Range requests:** Placing the TOC at byte 32 lets `openPackStream` / `fetchPackStream` parse metadata from the first chunk and yield each section as soon as its bytes arrive (buffering only the in-flight section). Default `priority` section ordering places geometry and skeletons first, then small images and clips, then large images smallest-first.

## Geometry baking and extensions

- **Vertex encoding (`src/asset/vertex-streams.ts`):** Shared by `tools/pack.ts` and `buildMesh`/`buildMeshes` so runtime-built and packed meshes produce identical vertex bytes (`24 B` static, `32 B` skinned). Groups exceeding 65,535 vertices split into multiple meshes sharing one quantization box so seams stay exact under `uint16` indices.
- **Pose bounds (`tools/pack/pose-bounds.ts`):** Skinned meshes with clips widen `boundsMin/Max` by sampling bind pose, rest pose, and every clip at keys + 60 Hz with midpoint chord margin (`+1/3` deviation). Emitted whenever it exceeds the dequant box by `> 0.5` grid steps.
- **`EXT_mesh_gpu_instancing` (`tools/pack/instancing.ts`):** Expanded at pack time into model space (`<node>[k]` / `<node>[k]#p`). Fails on skinned instanced nodes, invalid accessors, zero quaternions, non-finite transforms, or `> 2²⁶` expanded vertices.
- **Vertex colors (`COLOR_0`) & `KHR_materials_unlit`:** `COLOR_0` packs into `uv.zw` as linear `unorm8` RGBA (`vertexColors: true`, clamping out-of-range values with a warning and dropping `TEXCOORD_1`). Unlit materials drop non-baseColor slots silently.
- **`KHR_materials_specular`:** Stored in `TocMaterial.specular`; dropped with warning if combined with `unlit`. Both weight (A) and color (RGB) textures bind as sRGB (alpha remains linear).
- **Samplers (`src/asset/texture-sampler.ts`):** First textured slot (`baseColor → normal → orm → emissive → specular`) sets the material's single sampler; mismatches warn. Non-mipmapped min filters (`NEAREST` / `LINEAR`) clamp LOD (`0` when mag+min linear, else `0.25` with nearest mip).
- **`KHR_texture_transform` (`src/asset/texture-transform.ts`):** `uv' = T(offset) · R(rot) · S(scale) · uv`.
  1. Rotations, mirrored normal-mapped slots, or `TEXCOORD_1` bake into mesh `uv0` at pack time (`uvBake`).
  2. Remaining scale+offset folds into instance records at load (`foldUv`).
  3. Non-basis slots (`normal`, `orm`, `emissive`, `specular`) placed differently from `uv0` apply a 2×3 matrix in the fragment shader (parameter regions 1–2).
  4. Warns if transform pushes `uv0` quantization error past 0.5 texel; fails on `texCoord > 1` or mismatched material override on a baked mesh.
- **Node animation (`tools/pack/rigid.ts`):** Animated non-skinned nodes synthesize a skeleton named `nodes` (max 256 joints; joint 0 = `(root)`). Fails if a model combines skinning and animated mesh nodes, exceeds 256 joints, or has zero rest scale / shearing node matrices. `--no-node-animation` bakes rest pose instead.
- **Morph targets:** One pack mesh per morphed node (`<model>#morph:<node>` if multiple meshes). `POSITION`/`NORMAL`/`TANGENT` deltas pack as per-target scaled `snorm16` pairs (`8/12/20 B`). Bounds widen independently across `[min(0, default, clipMin), max(1, default, clipMax)]` (+4/27 cubic-spline tangent margin). Animated `weights` channels store as `CLIP_PATH_WEIGHTS` (path 3) on `sampled-f32` clips.
- **Clip compression (`src/anim/compress.ts`):** Keyframe reduction within model-space tolerance; rotations quantized to 48 bits (`reduced-q16`), translations/scales to 16 bits. Clips with morph weight channels stay `sampled-f32`.

## Planned asset extensions (Decisions 22 & 23)

- **Second UV set (`TEXCOORD_1`, Decision 22):** Pack secondary UV into `uv.zw` (`TocMesh.uv1`) on meshes without vertex colors or lightmaps; dequantize using `instance.lightmap` words with lightmap flag clear. Target quality case: `MultiUVTest`.
- **Material animation (`KHR_animation_pointer`, Decision 23):** Pack texture-transform offset/rotation/scale tracks into `sampled-f32` clips (`TocClip.targets`, `skeleton: -1` if no joints), never baking or folding animated slots; drive at runtime via `createMaterialTracks` / `sampleMaterialTracks` → `scene.setTextureTransform` with dirty range upload. Target quality case: `PotOfCoalsAnimationPointer`.

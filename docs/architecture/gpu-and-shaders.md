# GPU layer and shader architecture (§5 & §6)

Internals for `src/gpu/`, `src/render/bindings.ts`, `src/render/instance-layout.ts`, and `shaders/`.

## Capabilities and memory scopes (`src/gpu/`)

`createGpu` requests optional adapter features whenever offered (`texture-compression-bc`, `texture-compression-astc`, `texture-compression-etc2`, `timestamp-query`, `rg11b10ufloat-renderable` falling back to `rgba16float`, and `float32-filterable`) and reports them on `engine.caps`. Device creation asks for the adapter's own buffer, storage-binding, 2D-texture, array-layer, and uniform-binding limits while keeping all bind-group layouts within WebGPU defaults.

> [!IMPORTANT]
> Every `createBuffer`, `createTexture`, and `createQuerySet` call must go through a memory scope (`src/gpu/resources.ts`, enforced by tests). Releasing a scope destroys every resource it owns and deducts its exact byte count.

The engine scope owns shared resources: frame and post uniforms, environment cube and its 16² irradiance cube, 1×1 fallback textures, empty buffers, render targets (including `opaqueColor` from the first split frame), bloom and DoF chains, 3D LUT, auto-exposure state, and timestamp query sets. Each scene owns a child scope holding its textures, material parameter buffers, mesh vertex/index/morph buffers, light list, shadow atlases and view/caster-order buffers, cluster buffers, lightmaps, its ambient cube (12 KiB) and the ambient pass's 48 B uniform, joint buffers, and static/dynamic instance buffers (including grown storage). Shader modules, bind-group layouts, and pipelines stay in engine-wide string-keyed caches.

Texture uploads (`src/render/materials.ts`, validated up front in `texture-sources.ts`) copy `ImageBitmap` via `copyExternalImageToTexture` (`premultipliedAlpha: false`), read canvases via `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`, and upload `ImageData` or raw pixel objects via `writeTexture` byte for byte (keeping R and G for `rg8unorm` normals, and shrinking sources larger than `knobs.textureMaxSize` through a bitmap). Mipmaps generate on the GPU via `shaders/mipmap.wgsl.ts` unless `mipmaps: false`.

Pictures that ask for `compress` take another path, loaded on request (`src/render/texture-encoder-webgpu.ts`, `src/render/gl/texture-encoder.ts`). Each is uploaded into a scratch texture with the mips an uncompressed one gets, and every level is encoded from those stored bytes:

- **WebGPU.** Compute shaders (`shaders/block-bc.wgsl.ts`, `block-astc.wgsl.ts`) write the blocks to one storage buffer, and `copyBufferToTexture` fills the block texture.
- **WebGL 2.** A fragment shader (`shaders/gl/block-bc.glsl.ts`, `block-astc.glsl.ts`) draws each block as one `RGBA32UI` texel. `readPixels` moves them into a pixel buffer, which `compressedTexSubImage2D` reads. The blocks never reach the page's memory.
- **Slices.** At most 65,536 blocks go out at once, and at most two slices are in flight, so frames keep running during an edit.
- **Memory.** The ledger and the memory inspector count the block bytes. The scratch texture and buffers belong to the same scope and are released as soon as their work is submitted.
- **Encoder.** BC7 tries modes 4, 5 and 6 and BC5 is two BC4 blocks, as in the packer (`src/pack/bc.ts`). ASTC tries one weight plane and two, a small part of what `src/pack/astc.ts` tries.
- **ETC2.** A device that samples ETC2 alone has no encoder and keeps RGBA8.

## Bind groups (`src/render/bindings.ts`)

Bind-group layouts and WGSL declarations come from one table:

| Group | Frequency | Contents |
| --- | --- | --- |
| 0 (frame) | Once per frame | Frame uniforms (camera, time, light-layer intensities, optional fog; `time.w` is 1 when the ambient cube holds light), light storage buffer, shadow `texture_depth_2d_array` and comparison sampler, env cube and its sampler, lightmap array, the irradiance grid's probes (binding 7; a dummy in a scene without a grid), cluster grid and light-index storage, binding 10, the scene's ambient cube (`texture_cube`, 16², made by the ambient pass, never replaced), and binding 11, the GGX albedo table that custom environments read |
| 1 (material) | Per unique texture set, sampler, and features | Material parameter storage array, 1 sampler (anisotropy set only when mag, min, and mip filters are all `'linear'`), baseColor, normal, ORM, emissive. `forward.material.specular` adds bindings 6 (weight A) and 7 (color RGB), both `rgba8unorm-srgb`; glass adds bindings 8 (transmission R) and 9 (thickness G), both linear; hooks add their textures at 10–17 and their sampler at 18; clear coat adds 19–21. Depth passes use the plain layout (`MaterialSet.shadowBindGroups`) |
| 2 (draw) | Per draw list | Instance records, transforms (plus optional trailing stretch region), joint matrices, draw order. `MORPH_DRAW_GROUP` adds bindings 4 (scene morph deltas) and 5 (per-instance morph blocks), using 7 vertex-stage storage buffers (≤ WebGPU default 8) |
| 3 (targets) | Part B only | `opaqueColor` texture (all mip levels) and clamping sampler (`TARGETS_GROUP`); never bound inside static render bundles. In a scene with volumes, blended `volumeFade` materials and glass also take the volume coverage and interval at bindings 2–3 (`VOLUME_FADE_GROUP`, `VOLUME_GLASS_GROUP`) |

Per-draw lookup reads `drawOrder[instance_index]`, then the instance record, then its transform slot. There are no per-object uniform buffers.

## Vertex layouts and morph targets

Static vertices take 24 bytes: `position` (`unorm16x4` at offset 0, XYZ quantized over the mesh AABB and W = bitangent sign `0`/`1`), `normalTangent` (`snorm16x4` at offset 8, octahedral normal XY and tangent XY), and `uv` (`unorm16x4` at offset 16, quantized uv0 XY plus either lightmap UV or linear `unorm8` RGBA vertex colors in bytes 20–23). Skinned vertices add `joints` (`uint8x4` at offset 24) and `weights` (`unorm8x4` at offset 28) for 32 bytes total. Indices are `uint16` up to 65,535 vertices and `uint32` above.

Vertex colors (`COLOR_0`) unpack in the vertex shader via `unpack4x8unorm(pack2x16unorm(uv.zw))` and multiply into instance tint before interpolation. Because they occupy `uv.zw`, vertex colors and lightmap UVs are mutually exclusive, and vertex-colored meshes never merge with uncolored ones.

Morph target deltas (`src/render/morph.ts`, `shaders/morph.wgsl.ts`) live in storage buffers indexed by `vertex_index` rather than vertex attributes. Each target/vertex entry stores 2, 3, or 5 `u32` words of `snorm16` pairs (8 B position, 12 B pos+normal, 20 B pos+normal+tangent), scaled by per-target max component. A second storage buffer holds per-instance morph blocks (header plus one `vec4` per non-zero weight pre-multiplied by scales), pointed to by `instance.posScale.w` (`0` for non-morphed items). The vertex shader loops only over active weights, and unchanged weights upload nothing.

## Instance data, stretch twins, and UV transforms

`src/render/instance-layout.ts` is the single source for three GPU arrays: `instances` (112 B per submesh item: position dequant scale/offset with morph block pointer in `posScale.w`, composed uv0 scale/offset, lightmap scale/offset, tint, transform slot, joint offset, material slot, flags, light channel mask, and three user values that hooks read, `setUser`), `transforms` (32 B per slot: `(px, py, pz, scale)` plus `(qx, qy, qz, qw)`, with slot 0 reserved as the null slot), and `drawOrder` (4 B per visible item, uploaded each frame).

Per-axis scale and mirrors opt in per mesh via `SceneOptions.stretch`. Word 3 of `transforms` holds `u = max(|sx|, |sy|, |sz|)`, and a trailing `N × 16 B` stretch region in the same buffer (total `N × 48 B`) stores `vec4(rx, ry, rz, 0)` where `r = s / u ∈ [-1, 1]`, read at `arrayLength(&transforms) / 3 * 2 + slot` without adding a binding. Vertex pre-scaling runs after morphing and skinning: position `r ⊙ p`, cofactor normal `n ⊙ (ry*rz, rx*rz, rx*ry) * m` (division-free, safe at 0, `m = -1` for odd negative axes), tangent `r ⊙ t`, and bitangent sign `× m` (+12 multiplies and 1 load per vertex). Mirrored instances use CW twin pipelines (`frontFace: 'cw'`), and cull radius `cullRadius * u` stays conservative. Unlisted scenes remain byte-identical. On a desktop GPU (1080p, `stretch=1` on all meshes), `instances100k` measured `0.813–0.817` vs. `0.815–0.820 ms` GPU span, and `CompareNormalStretch` agrees (`1.64/6.67` vs. three.js, `2.57/6.17` vs. Babylon).

Per-instance UV transforms (`object.uvScale` and `object.uvOffset`) compose on the CPU into the existing 4 `uv0` words (`P ∘ fold ∘ range`) with zero shader, binding, or record-size changes, so both forward shading and mask shadow depth pick them up. On a material whose first textured slot is animated (`MaterialDesc.animatedUv`; see [material animation](assets-and-packs.md#material-animation-khr_animation_pointer-decision-23)) nothing is folded, so the words hold `P ∘ range` and the fragment stage applies the material's placement after `P` (`T ∘ P`, where every other material samples `P ∘ T`; the two agree when either is the identity, or when both are offsets or both are scales). `setMaterial` into or out of such a material recomposes the words as a fresh spawn has them. `DynamicSet.uvx` allocates lazily on first use. Measured in Node: ~25 ns changed and ~9.5 ns unchanged per single-submesh instance (10k changed = 0.25 ms CPU and 1.07 MiB upload).

## Shader architecture and 32-bit feature word (`shaders/`)

Every WGSL file (`shaders/*.wgsl.ts`) exports explicitly typed `: string` values so declaration emit never embeds shader text. Twelve base variants (`{static, skinned} × {opaque, mask, blend} × {culled, double-sided}`) combine with a 32-bit feature word (`materials.ts`):

| Bits | Feature | Notes |
| --- | --- | --- |
| `0–3` | `MAP_*` (base, normal, ORM, emissive) | 16 texture-slot combinations |
| `4–6` | `UVX_NORMAL`, `UVX_ORM`, `UVX_EMISSIVE` | Per-slot 2×3 fragment UV transforms (`forward.placed`) |
| `7` | `UNLIT` | `KHR_materials_unlit` (`forward.extended`) |
| `8` | `VERTEX_COLOR` | Geometry flag |
| `9–11` | `SPECULAR_*` | 5 states: none, factors, weight tex, color tex, both (`forward.specular`) |
| `12` | `FEATURE_GLASS` | Engine glass: opaque/mask items take sort class 3, code 15; statics spawn into the dynamic set (§20 piece G1). |
| `13–15` | Glass options | Transmission map, thickness map, blended stand-in |
| `16` | `FEATURE_DISPERSION` | Exact volumetric glass uses one refraction tap per colour channel. |
| `17–20` | `FEATURE_CLEARCOAT*` | `KHR_materials_clearcoat`: the coat, and its strength, roughness and normal maps (`FORWARD_CLEARCOAT_EDITS`, `MODULE_CLEARCOAT`, `.clearcoat` modules and `.cc` pipelines; group 1 binds the coat textures at 19–21) |
| `21` | `FEATURE_IMPOSTOR` | Baked impostor: a camera-facing quad reading the colour and normal atlases (`MODULE_IMPOSTOR`) |
| `22` | `FEATURE_VOLUME_FADE` | A blended or additive material with `volumeFade` (no hooks, no glass), faded by volumetric media (`SceneOptions.volumes`) |
| `23` | Free | |
| `24` | `FEATURE_BASE_UV` | Animated base-color placement: `FORWARD_BASE_UV_EDITS` (one edit of the base-color sampling line, `MODULE_BASE_UV`, `.baseuv` in module and pipeline names); part of the bind-group key only when set |
| `25` | `FEATURE_MORPH` | `vs_static_morph` / `vs_skinned_morph`, `shadow.depth.morph` |
| `26` | `FEATURE_FOG` | `FORWARD_FOG_EDITS` (scene fog minus opt-outs) |
| `27` | `FEATURE_ADDITIVE` | `fs_additive` appended last after fog |
| `28` | `FEATURE_DISPLAY_COLOR` | Display sRGB in the forward pass (`.srgb` modules and pipelines) |
| `29` | `FEATURE_SECONDARY_UV` | Geometry supplies a second vertex buffer for mixed material UV sets. |
| `30–31` | `FEATURE_STRETCH`, `FEATURE_MIRROR` | `shaders/stretch.wgsl.ts`; mirror sets `frontFace: 'cw'` |

Low 12 bits map directly to identity indices `0–2,559` (30,720 variants). Any higher feature word gets a stable index `2,560–5,119` in the engine-life table `ForwardPipelines.features` (up to `2,560` words; the 2,561st throws `EngineError`). Computing `variant = featureIndex * 12 + baseVariant` gives engine variants `0–61,439` and reserves `61,440–65,535` for custom pipelines: 341 blocks of 12, one per hook or definition and feature word, for the engine's life. Forward and shadow depth tables both pre-size to `65,536`, and spawn lookup uses an allocation-free 8,192-slot open-addressed typed-array hash.

Material parameter storage (`material-layout.ts`) slices into regions indexed as `region * N + materialSlot` (`N = frame.counts.w`): `0` base PBR params, `1–2` per-slot UV placements, `3` specular params, `4–5` glass factors and texture placements, `6` the animated base-color placement (`REGION_BASE_PLACEMENT`; a scene with one allocates 7 regions), `7` the secondary UV slots, `8` hook parameters and `9` the clear coat's factors and placement (`REGION_CLEARCOAT`). `MaterialSet.data` is the scene's CPU copy: `setTextureTransform` writes into it and widens a dirty block range, and `renderFrame` uploads that range as one `writeBuffer` (`uploadMaterialParams`, beside the joints). Shadow depth pipelines cover `{static, skinned} × {opaque, mask}` plus tile clear, morph, stretch, and morph+stretch variants; casters render both faces regardless of cull mode, opaque depth is vertex-only, and mask depth ignores vertex colors.

## Vertex precision of built meshes

`buildMesh`, `buildMeshes` and the packer quantize vertices into the 24-byte static and 32-byte skinned layouts above, with the same code (`src/asset/vertex-streams.ts`, `src/asset/pack-format.ts`). Each value rounds to the nearest step, so the largest error is half a step:

| Attribute | Storage | Max quantization error |
| --- | --- | --- |
| Position | `unorm16` per axis over the mesh AABB | `axisExtent / 131,070` (0.76 mm over 100 m) |
| `uv0` | `unorm16` over the mesh's UV range | `uvExtent / 131,070` |
| Normal and tangent | Octahedral `snorm16` pairs + 1-bit sign | `< 0.005°` |
| Vertex color | `unorm8` | `1 / 510` |
| Skin weight | `unorm8` | `< 1 / 255` |

The `uv0` step is the mesh's UV range divided by 65,535. A 1,000-unit outline from `geometry.outline` has UVs in world units, so its step is about 0.015 of a texture repeat. Scaling the `uvs` into `[0, 1]` before `buildMesh` makes the step 1/65,535 of the image. The normal bound is checked by `test/asset/pack-format.test.ts` ("octahedral snorm16 error stays below 0.005°").

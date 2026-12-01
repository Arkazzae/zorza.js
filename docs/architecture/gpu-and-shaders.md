# GPU layer and shader architecture (§5 & §6)

Deep-dive specification of `src/gpu/`, `src/render/bindings.ts`, `src/render/instance-layout.ts`, and `shaders/`.

## Capabilities and memory scopes (`src/gpu/`)

`createGpu` requests optional adapter features whenever available (`engine.caps`):

- `bc` (`texture-compression-bc`), `astc` (`texture-compression-astc`), `etc2` (`texture-compression-etc2`)
- `timestampQuery` (`timestamp-query`)
- `hdrCompact` (`rg11b10ufloat-renderable`, falls back to `rgba16float`)
- `floatFilter` (`float32-filterable`)

Device creation requests the adapter's own limits for buffer size, storage binding size, 2D texture dimensions, array layers, and uniform binding size while keeping all bind-group layouts within WebGPU default limits.

### Resource scopes (`src/gpu/resources.ts`)

Every `createBuffer`, `createTexture`, and `createQuerySet` call must go through a memory scope (enforced by unit tests):

- **Engine scope:** frame and post uniforms, environment cube, 1×1 fallback textures, empty buffers, render targets (including `opaqueColor` from the first split frame), bloom/DoF chains, 3D LUT, auto-exposure state, and timestamp query sets.
- **Scene child scope:** scene textures, material parameter buffers, mesh vertex/index/morph buffers, light list, shadow atlases and view/caster-order buffers, cluster buffers, lightmaps, joint buffers, and static/dynamic instance buffers (including grown allocations).
- **Caches:** shader modules, bind-group layouts, and pipelines remain in engine-wide string-keyed caches across scenes.

Destroying a scope frees every held GPU resource and deducts its exact byte count.

### Texture uploads (`src/render/materials.ts`, `texture-sources.ts`)

All `TextureDesc` entries validate before any decode begins:

- `ImageBitmap` → `copyExternalImageToTexture` (`premultipliedAlpha: false`).
- `HTMLCanvasElement` / `OffscreenCanvas` → `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`, then copied.
- `ImageData` / `{ width, height, data }` → `writeTexture` byte-for-byte (R+G only for `rg8unorm` normal maps; sources exceeding tier `textureMaxSize` convert via bitmap and shrink).
- Mipmaps generate on the GPU via `shaders/mipmap.wgsl.ts` unless `mipmaps: false`.

## Bind groups (`src/render/bindings.ts`)

Bind-group layouts and WGSL declarations generate from one shared table:

| Group | Frequency | Contents |
| --- | --- | --- |
| **0 (frame)** | 1×/frame | Frame uniforms (camera, time, light-layer intensities, optional fog), light storage buffer, shadow `texture_depth_2d_array` + comparison sampler, env cube, lightmap array, reserved probe slot, cluster grid & light-index storage |
| **1 (material)** | Per unique texture set + sampler + features | Material parameter storage array, 1 sampler (anisotropy enabled only when mag/min/mip are all `'linear'`), baseColor, normal, ORM, emissive. `forward.material.specular` adds bindings 6 (specular weight A) & 7 (specular color RGB), both `rgba8unorm-srgb`; future glass adds 8–9. Depth passes use plain layout (`MaterialSet.shadowBindGroups`) |
| **2 (draw)** | Per draw list | Instance records, transforms (+ optional trailing stretch region), joint matrices, draw order. `MORPH_DRAW_GROUP` adds bindings 4 (scene morph deltas) & 5 (per-instance morph blocks) → 7 vertex-stage storage buffers (≤ WebGPU default 8) |
| **3 (targets)** | Part B only | `opaqueColor` texture (all mip levels) + clamping sampler (`TARGETS_GROUP`); never bound inside static render bundles |

Per-draw lookup reads `drawOrder[instance_index]` → instance record → transform slot. There are no per-object uniform buffers.

## Vertex layouts and morph targets

### Closed vertex formats

- **`static` (24 B):**
  - `position` (`unorm16x4`, offset 0): XYZ quantized over mesh AABB, W = bitangent sign (`0`/`1`).
  - `normalTangent` (`snorm16x4`, offset 8): octahedral normal XY + octahedral tangent XY.
  - `uv` (`unorm16x4`, offset 16): quantized uv0 XY + lightmap UV XY (or linear RGBA `unorm8` vertex colors in bytes 20–23).
- **`skinned` (32 B):** `static` + `joints` (`uint8x4`, offset 24) + `weights` (`unorm8x4`, offset 28).
- **Indices:** `uint16` up to 65,535 vertices; `uint32` above.
- **Vertex colors (`COLOR_0`):** Stored in `uv.zw` as linear `unorm8` RGBA, unpacked via `unpack4x8unorm(pack2x16unorm(uv.zw))`, multiplied into instance tint in the vertex shader. Mutually exclusive with lightmap UVs; never merged with non-colored meshes.

### Morph targets (`src/render/morph.ts`, `shaders/morph.wgsl.ts`)

Morph deltas live in storage buffers indexed by `vertex_index`, not in vertex attributes:

- **Delta encoding:** 2, 3, or 5 `u32` words of `snorm16` pairs per target/vertex (`8 B` pos, `12 B` pos+normal, `20 B` pos+normal+tangent), scaled by per-target max component.
- **Per-instance block:** Header + 1 `vec4` per non-zero weight (pre-multiplied by target scales), addressed by `instance.posScale.w` (`0` for non-morphed items).
- Vertex shader loops only over active non-zero weights. Unchanged weights trigger zero uploads.

## Instance data, stretch twins, and UV transforms

### Instance buffers (`src/render/instance-layout.ts`)

- **`instances` (112 B/submesh item):** pos dequant scale/offset (`posScale.w` = morph block index), composed uv0 scale/offset, lightmap scale/offset, tint, transform slot, joint offset, material slot, flags (bit 0 lightmap, bits 16–23 atlas), light-channel mask.
- **`transforms` (32 B/slot):** `(px, py, pz, scale)` + `(qx, qy, qz, qw)`. Slot 0 is the null slot.
- **`drawOrder` (4 B/visible item):** uploaded every frame for visible items only.

### Per-axis scale & mirror twins

Opt-in per mesh via `SceneOptions.stretch`:

- Word 3 of `transforms` stores `u = max(|sx|, |sy|, |sz|)`. A trailing `N × 16 B` stretch region in the same `transforms` buffer (total `N × 48 B`) stores `vec4(rx, ry, rz, 0)` with `r = s / u ∈ [-1, 1]`, addressed at `arrayLength(&transforms) / 3 * 2 + slot` (no extra binding).
- Vertex pre-scale runs after morphing and skinning: position `r ⊙ p`, normal cofactor `n ⊙ (ry*rz, rx*rz, rx*ry) * m` (division-free, safe at 0, `m = -1` for odd negative axes), tangent `r ⊙ t`, bitangent sign `× m` (+12 multiplies and 1 load per vertex).
- Mirrored instances use CW twin pipelines (`frontFace: 'cw'`); cull sphere radius `cullRadius * u` remains conservative.
- Unlisted scenes are byte-identical in shaders and buffer uploads.
- Measured (RTX 4070 SUPER, 1080p, `stretch=1` all meshes): `instances100k` GPU span `0.813–0.817` vs `0.815–0.820 ms`, CPU `2.13–2.23` vs `2.15–2.37 ms`; quality `CompareNormalStretch` agrees (`1.64/6.67` vs three.js, `2.57/6.17` vs Babylon).

### Per-instance UV transforms

`scene.setUvTransform(h, su, sv, ou, ov)` composes on the CPU into the existing 4 `uv0` words (`P ∘ fold ∘ range`) with zero shader, binding, or record-size changes. Both forward shading and mask shadow depth pick it up automatically. `DynamicSet.uvx` allocates lazily on first use. Measured (Node, i7-12700K): ~25 ns changed / ~9.5 ns unchanged per single-submesh instance; 10k changed instances = 0.25 ms CPU + 1.07 MiB upload.

## Shader architecture & 32-bit feature word (`shaders/`)

Every WGSL module (`shaders/*.wgsl.ts`) exports explicitly typed `: string` constants so declaration emit never embeds shader text.

### Variant space and feature word (`materials.ts`)

Base variants: `12` combinations (`{static, skinned} × {opaque, mask, blend} × {culled, double-sided}`).

| Bits | Feature | Notes |
| --- | --- | --- |
| `0–3` | `MAP_*` (base, normal, ORM, emissive) | 16 texture-slot sets |
| `4–6` | `UVX_NORMAL`, `UVX_ORM`, `UVX_EMISSIVE` | Per-slot 2×3 fragment UV transforms (`forward.placed`) |
| `7` | `UNLIT` | `KHR_materials_unlit` (`forward.extended`) |
| `8` | `VERTEX_COLOR` | Geometry flag |
| `9–11` | `SPECULAR_*` | 5 states: none, factors, weight tex, color tex, both (`forward.specular`) |
| `12` | `FEATURE_GLASS` | Engine glass: opaque/mask items take sort class 3, code 15; statics spawn into the dynamic set (§20 piece G1). No material sets it before G3 |
| `13–24` | Reserved | 13–16 glass textures, volume, dispersion; 17–23 second UV set; 24 animated base UV |
| `25` | `FEATURE_MORPH` | `vs_static_morph` / `vs_skinned_morph`, `shadow.depth.morph` |
| `26` | `FEATURE_FOG` | `FORWARD_FOG_EDITS` (scene fog minus opt-outs) |
| `27` | `FEATURE_ADDITIVE` | `fs_additive` piece appended last after fog |
| `28–29` | Reserved | Morph extensions |
| `30–31` | `FEATURE_STRETCH`, `FEATURE_MIRROR` | `shaders/stretch.wgsl.ts`; mirror sets `frontFace: 'cw'` |

- **Engine-life feature table (`ForwardPipelines.features`):** Low 12 bits map to identity indices `0–2,559` (30,720 variants). Any higher feature-word combination gets a stable index `2,560–5,439` (up to `2,880` words per engine life; 2,881st throws `EngineError`).
- **Pipeline array:** `variant = featureIndex * 12 + baseVariant` → engine variants `0–65,279`; custom pipelines `65,280–65,535`. Both forward and shadow depth tables pre-size to `65,536`. Spawn lookup uses an 8,192-slot open-addressed typed-array hash (zero allocation).
- **Material parameter regions (`material-layout.ts`):** Indexed as `region * N + materialSlot` (`N = frame.counts.w`): `0` base PBR params, `1–2` per-slot UV placements, `3` specular params, `4–5` reserved for glass.
- **Shadow depth pipelines:** 4 base (`{static, skinned} × {opaque, mask}`) + tile clear + 4 morph + 4 stretch + 4 morph+stretch. Casters render both faces regardless of material cull mode; opaque depth is vertex-only; mask depth ignores vertex colors.

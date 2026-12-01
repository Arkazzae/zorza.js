# Materials and textures

The PBR shading model, `MaterialDesc` fields, alpha and additive modes, samplers, texture transforms, `KHR_materials_specular`, unlit/vertex colors, and how `tools/pack.ts` maps glTF materials.

For creating textures in code (`OffscreenCanvas`, `ImageData`, raw pixel buffers, and `normalMapFromHeight`), see [Procedural textures](procedural-textures.md).

## Shading model

Zorza uses glTF 2.0 metallic-roughness PBR (GGX normal distribution, height-correlated Smith visibility, Schlick Fresnel, Lambert diffuse) with two built-in improvements:

- **Multiple-scattering compensation:** Analytic fit (no extra texture) so rough metals retain energy instead of darkening.
- **Specular anti-aliasing:** Convolves direct GGX highlights in slope space to stop sub-pixel normal-map shimmer. Always on across all tiers.

Roughness clamps to `≥ 0.045`. All shading runs in linear HDR; `baseColor`, `emissive`, and `specular` textures use `colorSpace: 'srgb'`, while `normal` and `orm` use `'linear'`. Normal maps are +Y (green up), UVs have top-left origin.

| Quantity | Formula |
| --- | --- |
| Base color | `baseColorFactor × baseColorTexture × instanceTint` (× vertex color if present) |
| Roughness | `max(0.045, roughnessFactor × ormTexture.g)` |
| Metallic | `metallicFactor × ormTexture.b` |
| Occlusion | `1 + occlusionStrength × (ormTexture.r - 1)` (applied to indirect lighting) |
| Emissive | `emissiveFactor × emissiveTexture` (HDR values > 1 allowed) |
| Normal | Tangent-space `xy` from `normalTexture`, Z reconstructed, tilted by `normalScale` |

## `MaterialDesc` fields

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Material name (used in error messages) |
| `baseColorFactor` | yes | Linear RGBA `[r, g, b, a]` |
| `emissiveFactor` | yes | Linear RGB `[r, g, b]` |
| `roughnessFactor`, `metallicFactor` | yes | Scalar factors in `[0, 1]` |
| `normalScale`, `occlusionStrength` | yes | Typically `1` and `1` |
| `alphaMode` | yes | `'opaque'`, `'mask'`, `'blend'`, or `'additive'` |
| `alphaCutoff` | yes | Discard threshold for `'mask'` (typically `0.5`) |
| `doubleSided` | yes | `true` disables back-face culling |
| `baseColorTexture`, `normalTexture`, `ormTexture`, `emissiveTexture` | no | Indices into `SceneContent.textures` |
| `unlit` | no | Draw `baseColor × baseColorTexture × vertexColor × tint` with no lighting or shadows |
| `specular` | no | `MaterialSpecular` (`KHR_materials_specular`) |
| `fog` | no | Set `false` to opt out of scene fog (for example, a sky dome) |
| `wrap` | no | `'repeat'` (default) or `'clamp'` for both axes |
| `sampler` | no | Explicit `MaterialSampler` overrides |
| `uvScaleOffset` | no | `[scaleU, scaleV, offsetU, offsetV]` applied to `uv0` at zero per-frame cost |
| `normalUv`, `ormUv`, `emissiveUv` | no | Per-slot 2×3 affine transform `[a, b, c, d, tx, ty]` in the fragment shader |

The `ormTexture` packs **o**cclusion in R, **r**oughness in G, and **m**etallic in B.

## Alpha and additive modes

| Mode | Depth write | Shadows | Use for |
| --- | --- | --- | --- |
| `'opaque'` | Yes | Yes | Solid geometry (alpha ignored) |
| `'mask'` | Yes | Yes (alpha-tested) | Foliage, grilles, sharp cutouts |
| `'blend'` | No (sorted far-to-near) | No | Glass panes, translucent UI cards, decals |
| `'additive'` | No (sorted with blend) | No | Fire, sparks, glow, light shafts |

### Additive blending notes

- Adds `color × alpha` to the destination without hiding anything behind it.
- Use `unlit: true` and HDR `baseColorFactor` values above `1` (for example `[2.2, 0.75, 0.18, 1]`) to drive bloom.
- Fade dynamic instances with `scene.setTint(handle, 1, 1, 1, alpha)`.
- Under fog, additive light multiplies by `(1 - f)` and fades out rather than tinting toward the fog color.

## Samplers

One sampler applies to all texture slots of a material. `MaterialSampler` fields (all optional):

| Field | Values | Default |
| --- | --- | --- |
| `addressModeU`, `addressModeV` | `'repeat'`, `'clamp-to-edge'`, `'mirror-repeat'` | `wrap` or `'repeat'` |
| `magFilter`, `minFilter` | `'linear'`, `'nearest'` | `'linear'` |
| `mipmapFilter` | `'linear'`, `'nearest'`, `'none'` | `'linear'` |

Anisotropy follows the engine tier (`1`, `4`, `8`, or `16`) whenever all three filters are `'linear'`. Materials sharing identical textures and sampler state share a GPU bind group and batch together.

## Texture transforms (`KHR_texture_transform`)

`tools/pack.ts` and the pack reader handle `KHR_texture_transform` automatically in three tiers:

1. **Baked at pack time:** Rotations, mirrors with normal maps, or `TEXCOORD_1` bake directly into mesh `uv0`.
2. **Folded at load time:** Remaining scale and offset fold into instance records at zero shader cost.
3. **Fragment placement:** If `normal`, `orm`, or `emissive` uses a different transform from `baseColor`, it receives its own 2×3 matrix (`normalUv`, `ormUv`, `emissiveUv`) in the fragment shader (uses a separate pipeline variant).

Per-instance `scene.setUvTransform()` composes on top of this placement so all slots move together.

## Specular (`KHR_materials_specular`)

`MaterialDesc.specular` controls dielectric specular strength and tint without affecting metals:

| Field | Default | Meaning |
| --- | --- | --- |
| `factor` | `1` | Scalar weight `s` (multiplied by `texture` alpha) |
| `colorFactor` | `[1, 1, 1]` | Linear RGB tint (values > 1 allowed; `d0 = min(0.04 × colorFactor × colorTexture.rgb, 1) × s`) |
| `texture` | none | Texture index (`usage: 'specular'`, `colorSpace: 'srgb'`); weight read from alpha |
| `colorTexture` | none | Texture index (`usage: 'specular'`, `colorSpace: 'srgb'`); color read from RGB (can share index with `texture`) |
| `uv` | none | Shared 2×3 placement `[a, b, c, d, tx, ty]` |

Scenes with no specular materials allocate no extra layouts or pipelines.

## Unlit and vertex colors

- **`unlit: true`** (`KHR_materials_unlit`) skips lighting and shadows while preserving alpha modes, fog, exposure, and tone mapping.
- **Vertex colors (`COLOR_0`)** store linear RGBA in `uv.zw` (`unorm8`) and multiply into `baseColor` and alpha like a tint. Vertex colors and lightmap UVs share `uv.zw` and are mutually exclusive.

## glTF material handling in `tools/pack.ts`

| glTF feature | Packer behavior |
| --- | --- |
| `pbrMetallicRoughness`, `normalTexture`, `occlusionTexture`, `emissiveTexture`, `alphaMode`, `alphaCutoff`, `doubleSided` | Preserved |
| Packed ORM (occlusion + metallicRoughness in one image) | Bound as `ormTexture` |
| Separate occlusion and metallicRoughness images | Binds metallicRoughness as ORM, drops occlusion with a warning (pack R=O, G=R, B=M before packing) |
| `KHR_materials_emissive_strength` | Multiplied into `emissiveFactor` |
| `KHR_materials_unlit` | Sets `unlit: true` |
| `KHR_materials_specular` | Maps to `MaterialDesc.specular` (dropped with warning if combined with `unlit`) |
| `KHR_texture_transform`, `EXT_texture_webp`, `KHR_mesh_quantization`, `EXT_mesh_gpu_instancing` | Supported (`EXT_texture_webp` preferred over fallback image) |
| Unrecognized optional extensions (clearcoat, sheen, transmission, etc.) | Ignored with a warning; falls back to plain PBR |
| Unrecognized `extensionsRequired`, external/data URIs, Draco, meshopt, KTX2/Basis, non-PNG/JPEG/WebP images | Fails packing with an error naming the file and feature |

Always inspect warnings from `tools/pack.ts` and `PackContent.warnings` so silent material fallbacks do not slip into a build.

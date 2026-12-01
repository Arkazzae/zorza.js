# Materials and textures

Zorza uses glTF 2.0 metallic-roughness PBR with two built-in additions: analytic multiple-scattering compensation (so rough metals don't darken) and closed-form specular anti-aliasing (so sub-pixel normal maps don't shimmer). Both are always on across every tier with no extra texture bindings.

If you're creating textures in code from canvases, `ImageData`, raw pixel buffers, or height maps, see [Procedural textures](procedural-textures.md).

## How shading combines factors and textures

Shading runs in linear HDR. `baseColor`, `emissive`, and `specular` textures use `colorSpace: 'srgb'`, while `normal` and `orm` use `'linear'`. Normal maps are +Y (green up), UVs start at the top-left, and roughness clamps at `0.045`.

| Property | Computed value |
| --- | --- |
| Base color | `baseColorFactor × baseColorTexture × instanceTint` (× vertex color if present) |
| Roughness | `max(0.045, roughnessFactor × ormTexture.g)` |
| Metallic | `metallicFactor × ormTexture.b` |
| Occlusion | `1 + occlusionStrength × (ormTexture.r - 1)` (applied to indirect light) |
| Emissive | `emissiveFactor × emissiveTexture` (HDR values > 1 allowed) |
| Normal | Tangent-space `xy` from `normalTexture`, Z reconstructed, scaled by `normalScale` |

`ormTexture` packs **o**cclusion in R, **r**oughness in G, and **m**etallic in B.

## `MaterialDesc` fields

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Material name (shown in errors) |
| `baseColorFactor` | yes | Linear RGBA `[r, g, b, a]` |
| `emissiveFactor` | yes | Linear RGB `[r, g, b]` |
| `roughnessFactor`, `metallicFactor` | yes | Scalar factors in `[0, 1]` |
| `normalScale`, `occlusionStrength` | yes | Typically `1` and `1` |
| `alphaMode` | yes | `'opaque'`, `'mask'`, `'blend'`, or `'additive'` |
| `alphaCutoff` | yes | Alpha discard threshold for `'mask'` (typically `0.5`) |
| `doubleSided` | yes | `true` disables back-face culling |
| `baseColorTexture`, `normalTexture`, `ormTexture`, `emissiveTexture` | no | Indices into `SceneContent.textures` |
| `unlit` | no | Draws `baseColor × baseColorTexture × vertexColor × tint` with no lighting or shadows |
| `specular` | no | `MaterialSpecular` (`KHR_materials_specular`) |
| `fog` | no | Set `false` to skip scene fog (for example, on a sky dome) |
| `wrap` | no | `'repeat'` (default) or `'clamp'` for both axes |
| `sampler` | no | Explicit `MaterialSampler` overrides |
| `uvScaleOffset` | no | `[scaleU, scaleV, offsetU, offsetV]` on `uv0` at zero per-frame cost |
| `normalUv`, `ormUv`, `emissiveUv` | no | Per-slot 2×3 affine transform `[a, b, c, d, tx, ty]` in the fragment shader |

## Alpha and additive modes

| Mode | Depth write | Shadows | Typical use |
| --- | --- | --- | --- |
| `'opaque'` | Yes | Yes | Solid surfaces (alpha ignored) |
| `'mask'` | Yes | Yes (alpha-tested) | Foliage, fences, sharp cutouts |
| `'blend'` | No (sorted far-to-near) | No | Glass panes, translucent decals |
| `'additive'` | No (sorted with blend) | No | Fire, sparks, glow, light shafts |

Additive materials add `color × alpha` onto whatever sits behind them without darkening anything. Pair `'additive'` with `unlit: true` and HDR `baseColorFactor` values above `1` (like `[2.2, 0.75, 0.18, 1]`) when you want bloom to pick up hot cores, and fade dynamic instances via `scene.setTint(h, 1, 1, 1, alpha)`. Under fog, additive surfaces scale by `(1 - f)` so distant sparks fade out instead of turning into fog-colored discs.

## Samplers and texture transforms

One sampler serves every texture on a material (`addressModeU`/`V`: `'repeat'`, `'clamp-to-edge'`, `'mirror-repeat'`; `magFilter`/`minFilter`: `'linear'`, `'nearest'`; `mipmapFilter`: `'linear'`, `'nearest'`, `'none'`). Anisotropy uses the active tier's level (`1`, `4`, `8`, or `16`) whenever all three filters are `'linear'`. Materials with matching textures and sampler state share a bind group and draw together.

For `KHR_texture_transform`, the packer and pack reader automatically pick the cheapest path: rotations, mirrored normal-mapped slots, or `TEXCOORD_1` bake into mesh `uv0` at pack time; remaining scale and offset fold into instance records at load time (zero shader cost); and only secondary slots (`normal`, `orm`, `emissive`, `specular`) with a different placement from `baseColor` apply a 2×3 transform in the fragment shader. Per-instance `scene.setUvTransform()` composes on top of this so every slot moves together.

## Specular (`KHR_materials_specular`), unlit, and vertex colors

`MaterialDesc.specular` adjusts dielectric specular strength and color without affecting metals (`factor` default `1`, `colorFactor` linear RGB default `[1, 1, 1]`, optional `texture` reading weight from alpha and `colorTexture` reading color from RGB, both `usage: 'specular'` in `'srgb'`, plus optional shared 2×3 `uv`). Scenes without specular materials compile no extra layouts or pipelines.

Setting `unlit: true` (`KHR_materials_unlit`) skips lighting and shadows while keeping alpha modes, fog, exposure, and tone mapping. Vertex colors (`COLOR_0`) live in `uv.zw` as linear `unorm8` RGBA and multiply into `baseColor` and alpha; they share storage with lightmap UVs, so a mesh can't have both.

## glTF material handling in `tools/pack.ts`

| glTF feature | Packer behavior |
| --- | --- |
| `pbrMetallicRoughness`, `normalTexture`, `occlusionTexture`, `emissiveTexture`, `alphaMode`, `alphaCutoff`, `doubleSided` | Kept |
| Packed ORM (occlusion + metallicRoughness in one image) | Bound as `ormTexture` |
| Separate occlusion and metallicRoughness images | Binds metallicRoughness as ORM and drops occlusion with a warning (pack R=O, G=R, B=M first) |
| `KHR_materials_emissive_strength` | Multiplied into `emissiveFactor` |
| `KHR_materials_unlit` | Sets `unlit: true` |
| `KHR_materials_specular` | Maps to `MaterialDesc.specular` (dropped with a warning if combined with `unlit`) |
| `KHR_texture_transform`, `EXT_texture_webp`, `KHR_mesh_quantization`, `EXT_mesh_gpu_instancing` | Supported (`EXT_texture_webp` preferred over fallback image) |
| Unrecognized optional extensions | Ignored with a warning; draws as plain PBR |
| Unrecognized `extensionsRequired`, external/data URIs, Draco, meshopt, KTX2/Basis, non-PNG/JPEG/WebP images | Fails packing, naming the file and feature |

Always check stderr warnings from `tools/pack.ts` and `PackContent.warnings` so you notice any degraded material right away.

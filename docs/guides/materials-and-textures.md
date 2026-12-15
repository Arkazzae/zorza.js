# Materials and textures

Zorza uses glTF 2.0 metallic-roughness PBR with two built-in additions: analytic multiple-scattering compensation (so rough metals don't darken) and closed-form specular anti-aliasing (so sub-pixel normal maps don't shimmer). Both are always on across every tier with no extra texture bindings.

If you're creating textures in code from canvases, `ImageData`, raw pixel buffers, or height maps, see [Procedural textures](procedural-textures.md).

## How shading combines factors and textures

Shading runs in linear HDR. Texture usage sets the default color space: `baseColor`, `emissive`, and `specular` use sRGB; `normal`, `orm`, `transmission`, and `thickness` use linear data. Normal maps are +Y (green up), UVs start at the top-left, and roughness clamps at `0.045`.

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

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | `material${index}` | Label shown in errors |
| `baseColorFactor` | `[1, 1, 1, 1]` | Linear RGBA |
| `emissiveFactor` | `[0, 0, 0]` | Linear RGB |
| `roughnessFactor`, `metallicFactor` | `1`, `0` | Scalar factors in `[0, 1]` |
| `normalScale`, `occlusionStrength` | `1`, `1` | Normal strength and indirect light occlusion |
| `alphaMode` | `'opaque'` | Also accepts `'mask'`, `'blend'` and `'additive'` |
| `alphaCutoff` | `0.5` | Alpha discard threshold for `'mask'` |
| `doubleSided` | False | Set to true to disable back-face culling |
| `baseColorTexture`, `normalTexture`, `ormTexture`, `emissiveTexture` | — | Indices into `SceneContent.textures` |
| `unlit` | — | Draws `baseColor × baseColorTexture × vertexColor × tint` without receiving lighting or shadows (opaque and masked surfaces still cast shadows) |
| `specular` | — | `MaterialSpecular` (`KHR_materials_specular`) |
| `ior` | `1.5` | Dielectric index of refraction for Fresnel reflectance and transmission (`KHR_materials_ior`) |
| `glass` | — | `MaterialGlass` (`KHR_materials_transmission`, `volume`, and `dispersion`) |
| `fog` | — | Set `false` to skip scene fog (for example, on a sky dome) |
| `wrap` | — | `'repeat'` (default) or `'clamp'` for both axes |
| `sampler` | — | Explicit `MaterialSampler` overrides |
| `uvScaleOffset` | — | `[scaleU, scaleV, offsetU, offsetV]` on `uv0` at zero per-frame cost |
| `normalUv`, `ormUv`, `emissiveUv` | — | Per-slot 2×3 affine transform `[a, b, c, d, tx, ty]` in the fragment shader |
| `animatedUv` | — | Slots `scene.setTextureTransform` may move: `'baseColor'`, `'normal'`, `'orm'`, `'emissive'`, `'specular'` ([animating a material](#animating-a-material)) |
| `baseColorUv` | — | Starting base-color placement `[a, b, c, d, tx, ty]` relative to the placed `uv0`; only with `'baseColor'` in `animatedUv` (the pack reader sets it when a moved transform rotates) |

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

For `KHR_texture_transform`, the packer and pack reader automatically pick the cheapest path: rotations, mirrored normal-mapped slots, or `TEXCOORD_1` bake into mesh `uv0` at pack time; remaining scale and offset fold into instance records at load time (zero shader cost); and only secondary slots (`normal`, `orm`, `emissive`, `specular`) with a different placement from `baseColor` apply a 2×3 transform in the fragment shader. Per-instance `scene.setUvTransform()` composes on top of this so every slot moves together, and a material can move its own placement every frame ([animating a material](#animating-a-material)).

## Specular (`KHR_materials_specular`), unlit, and vertex colors

`MaterialDesc.specular` adjusts dielectric specular strength and color without affecting metals (`factor` default `1`, `colorFactor` linear RGB default `[1, 1, 1]`, optional `texture` reading weight from alpha and `colorTexture` reading color from RGB, both `usage: 'specular'` in `'srgb'`, plus optional shared 2×3 `uv`). Scenes without specular materials compile no extra layouts or pipelines.

Setting `unlit: true` (`KHR_materials_unlit`) skips receiving lighting and shadows (opaque and masked surfaces still cast shadows) while keeping alpha modes, fog, exposure, and tone mapping. Vertex colors (`COLOR_0`) live in `uv.zw` as linear `unorm8` RGBA and multiply into `baseColor` and alpha; they share storage with lightmap UVs, so a mesh can't have both.

## Animating a material

A material's texture placement can move while the scene runs, for every instance and static drawn with it: flowing water, a conveyor belt, a scrolling sign, or a turning dial. List the slots in `animatedUv`, then set their transform every frame:

```ts
const WATER = 0; // index into content.materials
const scene = await engine.createScene({
  meshes,
  textures: [tWater, tWaves],
  materials: [
    {
      name: 'water',
      baseColorTexture: 0,
      normalTexture: 1,
      uvScaleOffset: [3, 3, 0, 0],          // starting placement: tiled ×3
      normalUv: [1.5, 0, 0, 1.5, 0, 0],     // waves tiled ×1.5 more
      animatedUv: ['baseColor', 'normal'],  // compiled with the scene
    },
  ],
  lights,
});

// Every frame: pass the slot's full transform from mesh UVs (offsetU, offsetV, rotation, scaleU, scaleV).
scene.setTextureTransform(WATER, 'baseColor', (0.06 * t) % 1, (0.025 * t) % 1, 0, 3, 3);
scene.setTextureTransform(WATER, 'normal', (-0.04 * t) % 1, (0.05 * t) % 1, 0.05 * t, 4.5, 4.5);
```

`setTextureTransform` uses `KHR_texture_transform`'s `T(offset) · R(rotation) · S(scale)` from the mesh UVs, with rotation in radians about the UV origin (to rotate about the center, use `offset = (0.5, 0.5) − R·S·(0.5, 0.5)`). Always pass the full transform rather than a delta, and wrap offsets with `% 1`. Every static and dynamic instance using that material moves together, unchanged slots write nothing, and the call allocates nothing.

> [!IMPORTANT]
> Only texture slots listed in `MaterialDesc.animatedUv` can be moved at runtime, because their pipelines compile during `createScene` (keeping `lateCompiles` at `0`). Passing an unlisted slot, an out-of-range material, or a non-finite number to `scene.setTextureTransform` throws an `EngineError`.

How animated slots interact with other features:

- **Per-pixel placement**: when the first textured slot (`baseColor`, then `normal`, `orm`, `emissive`, `specular`) is animated, nothing folds into instance records and every textured slot is placed per pixel. Materials without `animatedUv` are unaffected.
- **Composition with `setUvTransform`**: on an animated material, the instance transform applies first and the material transform second (`T ∘ P`, versus `P ∘ T` on static materials), so every instance moves by the same amount regardless of its own tiling. Calling `setMaterial` into or out of an animated material recomposes instance UVs automatically.
- **Alpha-tested shadows**: an alpha-tested material with an animated `baseColor` tests shadows at the mesh UVs (plus instance transform) without the material's animated placement, so keep its starting placement at identity if shadows must match cutouts.
- **Porting from three.js**: `texture.offset.set(x, y)` on `map` becomes `setTextureTransform(material, 'baseColor', x, 1 - repeat.y - y, 0, repeat.x, repeat.y)` for default `flipY` textures, or `x, y` for glTF textures (`flipY` false). Unlike three.js (which moves a shared `Texture` object and rotates before scaling), Zorza moves the material and rotates after scaling (`R · S`). To scroll a single instance, use `scene.setUvTransform`.

From glTF, `KHR_animation_pointer` tracks on the `offset`, `rotation`, or `scale` of a texture slot's `KHR_texture_transform` are packed with their animation's clip (other pointers are left out with a warning), and the reader lists the moved slots in `animatedUv`. Sample them at the time you play the clip:

```ts
import { createMaterialTracks, sampleMaterialTracks } from 'zorzajs/anim';

const entry = content.models.get('fountain')!;
const tracks = createMaterialTracks(await pack.clip(entry.clips[0]), entry.materials);  // load time
sampleMaterialTracks(tracks, time % tracks.duration, scene);                            // every frame
```

`entry.materials` maps the model's materials to `content.materials`; pass an offset as the third argument when the pack's materials don't start at 0 in your `SceneContent.materials`. Tracks interpolate as glTF does (step, linear, and cubic spline, holding the end keys), a property no track moves keeps the file's value, and `AnimWorld` does not sample them.

The viewer's `scene=water` shows water moving on static pools and spawned tiles (one tiled ×2 per instance, one swapping in and out of it), a scrolling alpha-tested grille, and an unlit falling sheet; `track=still|const`, `static=1`, and `tile=0` are its comparisons. For internals, see [assets and packs](../architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23).

## glTF material handling in `npx zorzajs pack`

See [glTF support](../reference/gltf-support.md) for all packer extension limits.

| glTF feature | Packer behavior |
| --- | --- |
| `pbrMetallicRoughness`, `normalTexture`, `occlusionTexture`, `emissiveTexture`, `alphaMode`, `alphaCutoff`, `doubleSided` | Kept |
| Packed ORM (occlusion + metallicRoughness in one image) | Bound as `ormTexture` |
| Separate occlusion and metallicRoughness images | Binds metallicRoughness as ORM and drops occlusion with a warning (pack R=O, G=R, B=M first) |
| `KHR_materials_emissive_strength` | Multiplied into `emissiveFactor` |
| `KHR_materials_unlit` | Sets `unlit: true` |
| `KHR_materials_specular` | Maps to `MaterialDesc.specular` (dropped with a warning if combined with `unlit`) |
| `KHR_materials_ior`, `KHR_materials_transmission`, `KHR_materials_volume` | Keep `MaterialDesc.ior` and the transmission, thickness, and attenuation data in `MaterialDesc.glass` |
| `KHR_texture_transform`, `EXT_texture_webp` | Keep each slot's texture transform and UV set. Prefer the WebP source when present. |
| `KHR_texture_basisu` | Decodes the KTX2 image (BasisLZ/ETC1S or UASTC) and stores it as a PNG, which gets variants as a PNG does. A PNG, JPEG, or WebP source beside it is preferred and stored as it is. |
| `KHR_animation_pointer` | Tracks on a texture slot's `KHR_texture_transform` offset, rotation, or scale are packed with their clip and mark the slot in `animatedUv`; other pointers are left out with a warning |
| Unrecognized optional extensions | Ignored with a warning; supported material properties still apply |
| Unrecognized `extensionsRequired`, external/data URIs, images other than PNG/JPEG/WebP/KTX2 | Fails packing, naming the file and feature |

Always check stderr warnings from `npx zorzajs pack` (or `tools/pack.ts` in a repo checkout) and `PackContent.warnings` so you notice any degraded material right away.

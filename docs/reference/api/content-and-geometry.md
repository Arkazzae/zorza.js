# Content, Geometry, Models, and Normal Maps API

Exported from `zorzajs` (with primitives under `geometry.*`) and `zorzajs/geometry` (bare primitive, curve, model, and builder names; runs under Node as well).

## Scene content (`SceneContent`)

```ts
interface SceneContent {
  meshes: readonly MeshDesc[];
  textures?: readonly TextureDesc[];
  materials?: readonly MaterialDesc[];
  statics?: readonly StaticInstanceDesc[];
  lights?: readonly LightDesc[];
  lightmaps?: LightmapSetDesc;
}
```

The array form above is one way to pass content to `engine.createScene`. Its argument, `SceneInput`, also accepts records keyed by name for `meshes`, `materials` and `lights`. Use the keys in `scene.add('crate')`, `scene.materials.paint` and `scene.lights.sun`. You can omit `meshes`, supply [packed models](scene.md#packed-models) in `models` and place a fixed model in `statics` with `{ model: 'room' }`.

In a record, a mesh key supplies its name. Give it a geometry, a geometry with options, or a mesh from `buildMesh`. The engine builds each geometry once when it creates the scene. The array form takes built meshes.

```ts
import { geometry } from 'zorzajs';

const scene = await engine.createScene({
  materials: { brass: { color: '#b88a35', metallic: 0.8 } },
  meshes: {
    tile: geometry.plane(),
    bell: { ...geometry.sphere(), material: 'brass', pick: true },
  },
});
scene.add('bell');
```

For custom geometry, supply `positions` and `indices`. Optional `normals` and `uvs` follow the [custom mesh format](../../guides/custom-meshes.md). The `material` key or index covers the whole geometry. Use `buildMesh` for submeshes or extra vertex attributes. Set `pick` or `stretch` when the object needs triangle picking or nonuniform scale.

Omit `materials` to use one default material at index 0. Omit `textures`, `statics` or `lights` to use an empty list. Omitting `lightmaps` gives the scene no baked lightmaps.

| Descriptor | Required | Defaults |
| --- | --- | --- |
| `StaticInstanceDesc` | `mesh` | `position` = `[0, 0, 0]`, `rotation` = `[0, 0, 0, 1]`, `scale` = `1`. Omit `materials` for the mesh's materials, `tint` for white, `user` for 0, 0, 0 (the values [hooks](shaders-and-hooks.md#portable-shader-hooks) read; a placement with them is never merged), `fields` for the defaults of the scene's instance fields (`SceneOptions.instanceFields`, by name; a placement with them is never merged), `lightmap` for unbaked lighting, `lightMask` for all channels, `castShadows` for true, `merge` for true (false [keeps a tile's border as built](../../guides/custom-meshes.md#tiles-that-meet)), and `morphWeights` for the mesh's defaults. |
| `MaterialDesc` | — | See material defaults below. |
| `TextureDesc` | `usage` and one of `image`, `bytes` with `mime`, `compressed` or `texels` | `name` = `texture${index}`, `mipmaps` = true (false for `texels`), `compress` = false ([compressed while it loads](#pictures-compressed-while-they-load)), `resize` = true ([kept at its own size](#textures-a-tier-must-not-shrink)). `colorSpace` is sRGB for base color, emissive and specular, or linear for normal, ORM, transmission and thickness. An explicit color space must match the usage. |
| `LightDesc` | `kind` and the fields for that kind | Linear white, intensity `1`, layer `0`, all channels, shadows off. |
| `MeshDesc` | Name, quantized vertex and index buffers, ranges and submeshes | Optional bounds, vertex colors, morph targets, secondary material UVs and verified indices. Use `buildMesh` to create the buffers from arrays. |

A static's scale can be a number or three axis scales. Each scale component must be non-zero. A decoded texture's `image` can be an `ImageBitmap`, canvas, `ImageData` or `TexturePixels`.

**Typed textures (`TextureTexels`).** From 0.9.0 [`texelTexture`](texels.md) of `zorzajs/texels` describes a 3D or 2D-array texture for [hooks](shaders-and-hooks.md#portable-shader-hooks) and screen passes.

**Block-compressed textures (`CompressedLevels`).** Supply a WebGPU block format, first-level dimensions in whole blocks, and pre-encoded mip levels largest first (no mips are generated; `mipmaps: false` keeps only level 0):

- **Formats ([variant formats](../pack-format.md#texture-variants)):** `'bc7-rgba-unorm-srgb'`, `'bc7-rgba-unorm'`, `'bc5-rg-unorm'`; `'astc-<W>x<H>-unorm-srgb'` / `'astc-<W>x<H>-unorm'` (all 14 footprints `4x4`–`12x12`); `'etc2-rgb8unorm-srgb'`, `'etc2-rgb8unorm'`, `'etc2-rgba8unorm-srgb'`, `'etc2-rgba8unorm'`, `'eac-rg11unorm'`.
- **Usage & limits:** sRGB formats serve `color`, `emissive`, and `specular`; linear formats serve `orm`, `transmission`, and `thickness`; BC5, linear ASTC (X in R, Y in G), or EAC RG11 serve normal maps. Levels exceeding the tier texture limit are dropped while remaining levels stay in whole blocks; `createScene` fails naming the texture if no valid level fits the device limit or the device lacks the format family (`engine.caps.bc`, `.astc`, `.etc2`).

### Textures a tier must not shrink

Each quality tier has a largest texture side, from 1024 texels on `low` to 4096 on `ultra`, and a larger picture is shrunk to it. That mixes neighbouring texels, which spoils a text atlas, a lookup or control map and any texture that holds data. `resize: false` keeps the size on every tier. From 0.9.0.

```ts
const atlas: TextureDesc = { usage: 'color', image, resize: false };
```

It holds for pictures and for block-compressed levels, such as a pack's variants. The device's own limit still applies: past it the texture is shrunk and one console warning names it. Mip levels are still made unless `mipmaps` is `false`, which a data texture usually wants.

### Pictures compressed while they load

`compress: true` on a `TextureDesc` encodes its picture into 4 × 4 blocks on the GPU, in `createScene` and in scene edits. The [guide](../../guides/assets-and-packs.md#compress-a-picture-while-it-loads) has an example with the memory, time and quality measured.

| Usage | Device samples BC | Device samples ASTC, not BC |
| --- | --- | --- |
| `color`, `emissive`, `specular` | `bc7-rgba-unorm-srgb` | `astc-4x4-unorm-srgb` |
| `orm`, `transmission`, `thickness` | `bc7-rgba-unorm` | `astc-4x4-unorm` |
| `normal` | `bc5-rg-unorm` | `astc-4x4-unorm`, X in R and Y in G |

A picture stays uncompressed when one of its sides is not a multiple of 4, or when the device samples neither family. On WebGPU it also stays uncompressed when its blocks exceed `maxStorageBufferBindingSize`. The engine names such pictures and the reason in one console warning per load.

A picture above the tier's texture limit is shrunk to sides that are multiples of 4. Levels given as `compressed` ignore the option. `createScene` and `commit()` reject with an `EngineError` when an editable texture or a view target asks for it, or when `compress` is not a boolean.

### Material defaults

<!-- members: zorzajs MaterialDesc -->
| Fields | When left out |
| --- | --- |
| `name` | `material${index}` for diagnostics |
| `color` | `[1, 1, 1]`. A hex string `'#rrggbb'` or `'#rgb'` (sRGB), or three linear numbers. |
| `alpha` | `1`. A number from `0` to `1`, multiplied with the color texture's alpha. |
| `emissive` | `[0, 0, 0]`. A hex string (sRGB) or three linear numbers, which may exceed `1`. |
| `roughness`, `metallic` | `1` and `0`. Packed materials retain the glTF values, including glTF's metallic default. |
| `normalScale`, `occlusionStrength` | `1` and `1` |
| `alphaMode`, `alphaCutoff` | `'opaque'` and `0.5`. Other modes are `'mask'`, `'blend'`, `'additive'`, `'multiply'` and `'premultiplied'`. The cutoff applies to masks. |
| `doubleSided`, `unlit`, `fog` | False, false and true |
| `reactive` | False. A hint for [`zorzajs/upscale`](upscale.md#reactive-surfaces): the brightness of this surface changes where it stands |
| `colorTexture`, `normalTexture`, `ormTexture`, `emissiveTexture`, `specular` | Neutral texture bindings and ordinary PBR specular |
| `ior`, `glass` | Index of refraction `1.5` and zero transmission |
| `wrap`, `sampler` | Repeat and linear filtering, including between mip levels. Sampler fields override wrapping and filtering. |
| `occlusion` | None: occlusion is the red channel of `ormTexture`. See [A separate occlusion map](#a-separate-occlusion-map). |
| `bump` | None. See [A height map](#a-height-map). |
| `clearcoat`, `sheen`, `anisotropy`, `iridescence`, `diffuseRoughness` | None. See [Material lobes](#material-lobes). |
| `impostor` | None. A baked view grid, a `MaterialImpostor` |
| `volumeFade` | False. Fades a blended surface through the volume before it. Experimental |
| `alphaToCoverage` | `false`. See [Softer cut edges](../../guides/materials.md#softer-cut-edges). |
| `alphaHash` | `false`. See [Hashed cut edges](../../guides/materials.md#hashed-cut-edges). |
| `depthBias` | `0`. A number or `{ constant, slope }`; positive draws in front. See [Paint and stamps](../../guides/materials.md#paint-and-stamps-that-lie-on-a-surface). |
| `depthTest`, `depthWrite` | As the alpha mode draws. See [Drawing through walls](../../guides/materials.md#drawing-through-walls). |
| `uvScaleOffset`, `normalUv`, `ormUv`, `emissiveUv`, `uvBaked` | Identity or no placement override |
| `secondaryUv` | All textures use the primary coordinates. List slots that use the mesh's optional independent UV stream. |
| `animatedUv`, `colorUv` | No animated slots or starting base-color transform. List the slots that `Material.setTextureTransform` can change at run time. |
| `hook` | None. The name of a portable shader hook the scene registers (`SceneOptions.hooks`); see [Portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) |
| `hookTextures` | None. The textures the hook samples (`HookDesc.textures`) by name, each an index into `SceneContent.textures` (any colour space); white where none is given. Materials with other textures draw with groups of their own |
| `hookParams` | None. Values of the hook's parameters (`HookDesc.params`) by name: a number for an `f32`, 2–4 numbers for a vector; 0 where unset. Change them with `Material.params` |
| `shader` | None. The name of a custom material definition the scene registers (`SceneOptions.shaders`), which draws the material with its own vertex and fragment programs; `hookParams` and `hookTextures` give its values. The material takes the definition's blend and cull, and no `hook`, engine textures or extensions. On WebGL 2 its `compat` stand-in draws it; see [Custom material definitions](shaders-and-hooks.md#custom-material-definitions) |

Set `glass.transmission` from 0 to 1 to enable transmission on a lit material. Increase `roughness` to blur the transmitted image when `ior` is greater than 1. `glass.thickness` measures thickness in mesh units and defaults to 0 for a thin surface. The optional linear `transmissionTexture` and `thicknessTexture` sample red and green respectively. Set `attenuationColor` in linear RGB and `attenuationDistance` in world units to model absorption. List either map in `animatedUv` to move it at run time. Set `glass.dispersion` to a non-negative strength to separate colors in a transmissive volume. It defaults to zero.

For water seen at a grazing angle, try `glass.refractionEdgeFade: 0.06`. This fades the transmitted color to the background directly behind the surface over the outer 6% of the shorter viewport dimension, measured at the projected ray exit. An exit outside the view or behind the camera uses the unrefracted sample. The transition takes a second color sample at the same roughness. Thickness and absorption still follow the full ray. The allowed range is 0 to 0.5. Zero (the default) keeps the previous clamp to the last texel. The blended glass fallback ignores this setting.

For moving ripples, list `'normal'` in `animatedUv` and scroll the material’s `normalTexture` with `scene.materials[material].setTextureTransform`. The same shading normal steers highlights and refraction. Keep physical depth in the thickness map. Glass does not infer thickness from scene depth.

### Parts of a material

`MaterialDesc.sampler`, `specular`, `clearcoat`, `glass` and `impostor` take these records. All fields are optional unless marked required.

<!-- members: zorzajs MaterialSampler -->
| `MaterialSampler` field | When left out | Meaning |
| --- | --- | --- |
| `addressModeU` | `wrap`, else `'repeat'` | `'repeat'`, `'clamp-to-edge'` or `'mirror-repeat'` along U |
| `addressModeV` | `wrap`, else `'repeat'` | The same along V |
| `magFilter` | `'linear'` | `'linear'` or `'nearest'` where the texture is magnified |
| `minFilter` | `'linear'` | `'linear'` or `'nearest'` inside a mip level when minified |
| `mipmapFilter` | `'linear'` | `'linear'` or `'nearest'` between levels; `'none'` samples the full-size level only |

One sampler serves all of a material's textures and the alpha test of its base color in the shadow pass.

<!-- members: zorzajs MaterialSpecular -->
| `MaterialSpecular` field | When left out | Meaning |
| --- | --- | --- |
| `strength` | `1` | Strength of the reflection, 0 to 1 |
| `color` | `[1, 1, 1]` | Reflection color, `'#rrggbb'` or linear RGB; it may exceed 1 |
| `strengthTexture` | weight 1 | Texture index, usage `'specular'`; the weight is read from alpha |
| `colorTexture` | white | Texture index, usage `'specular'`; the color is read from RGB. It may be the same texture |
| `uv` | primary placement | `[a, b, c, d, tx, ty]` for both textures, relative to the placed uv0 |
| `colorUv` | `uv` | Placement of the color texture when the material uses two UV sets |

<!-- members: zorzajs MaterialClearcoat -->
| `MaterialClearcoat` field | When left out | Meaning |
| --- | --- | --- |
| `strength` | `0` | Coat strength, 0 to 1. At 0 the material draws as without a coat |
| `roughness` | `0` | Coat roughness, 0 to 1 |
| `strengthTexture` | none | Index of a linear texture; the strength is read from red |
| `roughnessTexture` | none | Index of a linear texture; the roughness is read from green |
| `normalTexture` | geometry normal | Index of a `'normal'` texture for the coat alone |
| `normalScale` | `1` | Scale of the coat normal map |
| `uv` | primary placement | Placement of the three coat textures. The bumps of the normal map do not turn with a rotation or mirror in it |

<!-- members: zorzajs MaterialGlass -->
| `MaterialGlass` field | When left out | Meaning |
| --- | --- | --- |
| `transmission` | required | Share of light passed through, 0 to 1 |
| `thickness` | `0` | Distance across the volume in mesh units; 0 is a thin surface |
| `refractionEdgeFade` | `0` | Fade to the unrefracted background near screen edges, 0 to 0.5 of the shorter side |
| `dispersion` | `0` | Color separation, 0 or more (20 divided by the Abbe number) |
| `attenuationDistance` | `Infinity` | World distance at which light takes on `attenuationColor` |
| `attenuationColor` | `[1, 1, 1]` | `'#rrggbb'` (sRGB) or linear RGB in 0 to 1 |
| `transmissionTexture` | none | Index of a linear texture; red is read |
| `thicknessTexture` | none | Index of a linear texture; green is read |
| `transmissionUv` | primary placement | Placement of the transmission texture, as `normalUv` |
| `thicknessUv` | primary placement | Placement of the thickness texture, as `normalUv` |
| `thicknessScale` | `[1, 1, 1]` | Axis lengths, 0 or more, baked into packed geometry; the pack reader sets it |

<!-- members: zorzajs MaterialImpostor -->
| `MaterialImpostor` field | When left out | Meaning |
| --- | --- | --- |
| `grid` | required | Tiles along each side of the atlas, a whole number from 1 to 64 |
| `kind` | `'sphere'` | `'sphere'` for every direction or `'hemisphere'` for those above the horizon |

### A separate occlusion map

`MaterialDesc.occlusion` gives the material an ambient occlusion texture of its own, for one that does not share the ORM texture's UVs, placement or sampler. From 0.9.0.

```ts
const wall: MaterialDesc = {
  name: 'wall', colorTexture: 0, ormTexture: 1,
  occlusion: { texture: 2 }, occlusionStrength: 0.8,
  secondaryUv: ['occlusion'], // the map reads MeshDesc.secondaryUv
};
```

<!-- members: zorzajs MaterialOcclusion -->
| `MaterialOcclusion` | Default | Contents |
| --- | --- | --- |
| `texture` | required | A linear texture whose red channel is the occlusion. |
| `uv` | identity | The map's placement, `[a, b, c, d, tx, ty]`. On the first UV set it applies after `uvScaleOffset`. |
| `sampler` | the material's | Wrapping and filtering of this map. |

Its red channel replaces that of `ormTexture`, scaled by `occlusionStrength`, and darkens ambient and environment light only. It costs one texture and one sampler.

A material with glass, a hook, a shader definition or an impostor is drawn without it, in `createScene` and in a scene edit, and the console says so once, naming the materials. `createScene` refuses the map on a mesh without the second UV set when `secondaryUv` lists `'occlusion'`. Its placement cannot be animated, and an unlit material ignores it.

A material with a hook or a shader definition draws a mesh with a second UV set: its program reads none, and the other materials of the mesh keep their maps. A hooked material that itself names a map in `secondaryUv` is refused on such a mesh.

An edit and a streamed level can bring this map, or a height map, to any editable scene. They add no mesh with a second UV set. An added mesh loses its set where nothing on it needs it, and an added material that read the set for these maps alone is drawn without them, with a warning. Over a stage's texture limit, this map goes first and a height map next, before any lobe map. `createScene` and edits warn.

### A height map

`MaterialDesc.bump` bends the shading normal by a height texture, as the draft glTF extension `EXT_materials_bump` describes it (KhronosGroup/glTF 1901df9). No geometry moves. From 0.9.0. **Experimental**: the extension is not ratified, and the field follows it.

```ts
const material: MaterialDesc = {
  name: 'wall', roughness: 0.6,
  bump: { texture: 4, factor: 0.01 }, // 1 cm between a texel of 0 and a texel of 1
};
```

<!-- members: zorzajs MaterialBump -->
| `MaterialBump` | Default | Contents |
|---|---|---|
| `texture` | required | A linear texture whose red channel is the height. |
| `factor` | required | The height of a texel of 1, in metres of `heightSpace`. May be negative. |
| `heightSpace` | `'object'` | `'object'`: the height scales with the object. `'world'`: it does not. |
| `uv` | identity | `[a, b, c, d, tx, ty]`, as `normalUv`. |
| `sampler` | the material's | Its own sampler. |

The height is right under a scale that differs by axis. Statics of a material with an object-space height are drawn instanced, not merged. Where the material also has a normal map, the two are blended by reoriented normal mapping.

The slope is read from four taps one texel apart, or a pixel apart where that is more, and costs one texture and one sampler. A material with glass, a hook, a shader definition or an impostor is drawn without it, and the console says so. `createScene` refuses the field on a mesh without the second UV set when `secondaryUv` lists `'bump'`. Its placement cannot be animated, and an unlit material ignores it.

### Material lobes

`MaterialDesc.sheen` adds a soft lobe that shows at grazing angles, as on cloth, over the material and under its clear coat ([KHR_materials_sheen](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_sheen)). It works on both backends, and a packed glTF file with the extension fills it in.

```ts
const velvet: MaterialDesc = {
  name: 'velvet', color: [0.1, 0.02, 0.03], roughness: 0.9,
  sheen: { color: '#ff8899', roughness: 0.5 },
};
```

<!-- members: zorzajs MaterialSheen -->
| `MaterialSheen` | Default | Contents |
| --- | --- | --- |
| `color` | black | Linear RGB or `'#rrggbb'`. Black turns the lobe off, and the material draws as without it. |
| `roughness` | 0 | In [0, 1]. Values under 0.07 draw as 0.07. |
| `colorTexture` | none | A `color` texture that multiplies `color`. |
| `roughnessTexture` | none | A texture whose alpha multiplies `roughness`. It can be `colorTexture`. |
| `uv` | identity | One placement for both textures, `[a, b, c, d, tx, ty]`. |

The material under the sheen is dimmed by what the sheen reflects. That amount comes from a 16 by 16 table, within 0.014 of the exact integral for a roughness of 0.3 or more and within 0.12 below that. The environment has no levels filtered for this lobe, so sheen reflects the diffuse irradiance, which is exact only under a uniform environment.

`MaterialDesc.diffuseRoughness` makes the diffuse surface rough, as unglazed clay, plaster or felt is: less light comes back toward the viewer from the lit middle and more from the edges ([KHR_materials_diffuse_roughness](https://github.com/KhronosGroup/glTF/pull/2481), a Khronos draft). The model is the energy-preserving Oren-Nayar lobe of Portsmouth, Kutz and Hill (2025), for direct light and for the light of the environment.

<!-- members: zorzajs MaterialDiffuseRoughness -->
| `MaterialDiffuseRoughness` | Default | Contents |
| --- | --- | --- |
| `roughness` | 0 | In [0, 1]. 0 is off, and the material draws as without it. |
| `texture` | none | A linear texture whose red channel multiplies `roughness`. |
| `uv` | identity | The texture's placement, `[a, b, c, d, tx, ty]`. |

`MaterialDesc.iridescence` lays a thin film over the surface whose interference tints what it reflects, as on a soap bubble or heat-tinted steel ([KHR_materials_iridescence](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_iridescence)).

<!-- members: zorzajs MaterialIridescence -->
| `MaterialIridescence` | Default | Contents |
| --- | --- | --- |
| `strength` | 0 | In [0, 1]. 0 is off, and the material draws as without it. |
| `ior` | 1.3 | The film's index of refraction, at least 1. |
| `thicknessMinimum` | 100 | Thickness in nanometres where the thickness texture is 0. |
| `thicknessMaximum` | 400 | Thickness in nanometres where the texture is 1, and without a texture. |
| `strengthTexture` | none | A linear texture whose red channel multiplies `strength`. |
| `thicknessTexture` | none | A linear texture whose green channel picks the thickness. It can be `strengthTexture`. |
| `uv` | identity | One placement for both textures, `[a, b, c, d, tx, ty]`. |

The film's colour follows the angle of view and the thickness, and is the same for every light. A film of thickness 0 is no film.

`MaterialDesc.anisotropy` stretches the highlight along a direction of the surface, as on brushed or turned metal ([KHR_materials_anisotropy](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_anisotropy)). The direction is in the frame of the mesh's tangents, which `buildMesh` and the packer generate where a mesh has none.

<!-- members: zorzajs MaterialAnisotropy -->
| `MaterialAnisotropy` | Default | Contents |
| --- | --- | --- |
| `strength` | 0 | In [0, 1]. 0 is off, and the material draws as without it. |
| `rotation` | 0 | Turn of the direction from the tangent toward the bitangent, in radians. |
| `texture` | none | A linear texture: the direction in red and green, and blue multiplying `strength`. |
| `uv` | identity | The texture's placement, `[a, b, c, d, tx, ty]`. It does not turn the direction. |

The environment is read once, about a normal bent along the direction. So its reflection leans the right way but is not smeared along the highlight.

The textures of one material's lobes share one placement, and `createScene` refuses two different ones by name. A material with glass, a hook, a shader definition or an impostor is drawn without its lobes, and the console says so. An unlit material ignores them.

Where the material's textures are more than a shader stage samples, it draws without some of them, and the console says so. They go in this order: the diffuse roughness map, the sheen roughness map, the iridescence thickness map, the whole iridescence, the whole anisotropy, the whole sheen.

### Light kinds

| Kind | Required fields in addition to `kind` |
| --- | --- |
| `'directional'` | `direction` in the direction the light travels |
| `'point'` | `position` and `range` in meters |
| `'spot'` | `position`, `range`, `direction`, `innerAngle` and `outerAngle`. The angles are cone half-angles in radians. |

A point or spot light also takes `radius`, the size of the lamp in metres, which [volumes read](volumes-and-atmosphere.md#lights-with-a-size).

Set `castShadows: true` at scene build and optionally provide `shadow` settings for the light's kind. See [Lights and shadows](../../guides/lights-and-shadows.md#shadows).

The fields every light takes are those of `LightOptions`:

<!-- members: zorzajs LightOptions -->
| `LightOptions` field | When left out | Meaning |
| --- | --- | --- |
| `visible` | `true` | Whether the light starts on; a hidden light keeps its intensity |
| `name` | the record key | Name in `scene.lights`: not empty, not an index, not a list member such as `map` |
| `color` | `[1, 1, 1]` | Linear RGB |
| `intensity` | `1` | Luminous intensity; point and spot lights fall off as 1/d² |
| `layer` | `0` | Light layer, 0 to 7; the frame carries one intensity per layer |
| `channels` | every channel | Bit mask matched against an instance's `lightMask` |
| `castShadows` | `false` | Asks for shadow maps; views are assigned at scene build, in light order |

## Mesh descriptors

`MeshDesc` is the built form of a mesh. `buildMesh`, the pack reader and the other builders make it, so a game seldom writes one by hand.

<!-- members: zorzajs MeshDesc -->
| `MeshDesc` field | Meaning |
| --- | --- |
| `name` | Name of the mesh, used by `scene.add` and in errors |
| `layout` | `'static'` (24 bytes a vertex) or `'skinned'` (32 bytes) |
| `vertexCount` | Number of vertices |
| `vertices` | `vertexCount` × stride bytes in the engine's vertex layout |
| `indices` | Little-endian indices |
| `indexFormat` | `'uint16'` up to 65,535 vertices, else `'uint32'` |
| `submeshes` | Index ranges, each with its material |
| `aabbMin` | Lower corner of the box that positions are quantized against |
| `aabbMax` | Upper corner of that box |
| `uvMin` | Lower end of the uv0 quantization range |
| `uvMax` | Upper end of that range |
| `positionStep` | From 0.9.0. The positions are multiples of this step; `aabbMin` to `aabbMax` is 65,535 steps, and the mesh is culled by its bounds |
| `boundsMin` | Optional culling box where it is not the box above: a skinned or morphed mesh, or one with `positionStep`. Give it with `boundsMax` |
| `boundsMax` | Upper corner of the culling box. Widen it when joints go beyond the clips |
| `vertexColors` | The second UV of every vertex holds linear RGBA color. Such a mesh takes no lightmap |
| `secondaryUv` | Optional second material UV set, two float32 a vertex |
| `attributes` | The mesh's own vertex attributes, read by name by hooks and materials |
| `morph` | Morph targets (`MorphDesc`). Such a mesh is never merged |
| `pick` | `true` copies the triangles for `scene.pick` and pointer events; `'posed'`, from 0.9.0, also takes deforming meshes |
| `stretch` | Lets its instances take a scale per axis and mirrors. Default `false` |
| `instanceSources` | From 0.9.0. Index ranges that are copies of an instanced glTF node, so a pick names the node and instance |
| `placements` | From 0.9.0. Where the copies of a shared mesh stand, as a pack wrote them |
| `clusterLod` | Cluster cuts from `buildClusterMesh` of `zorzajs/cluster-lod` |
| `clusterStream` | Marks a fixed cut that waits for a streamed hierarchy |
| `indicesChecked` | Says every index is below `vertexCount`, so the load check is skipped. The pack reader and `buildMesh` set it |

<!-- members: zorzajs SubmeshDesc -->
| `SubmeshDesc` field | When left out | Meaning |
| --- | --- | --- |
| `firstIndex` | required | First index of the range, counted in indices |
| `indexCount` | required | Number of indices |
| `baseVertex` | `0` | Added to every index of the range |
| `material` | required | Index into the content's materials |

<!-- members: zorzajs VertexAttributeDesc -->
| `VertexAttributeDesc` field | When left out | Meaning |
| --- | --- | --- |
| `name` | required | Name that hooks and materials read |
| `size` | required | Values a vertex, 1 to 4 |
| `format` | `'float32'` | From 0.9.0. A compact format takes one whole element a vertex, whatever `size` |
| `data` | required | Little-endian bytes in vertex order |

<!-- members: zorzajs MorphDesc -->
| `MorphDesc` field | When left out | Meaning |
| --- | --- | --- |
| `targetCount` | required | Number of targets |
| `attributes` | required | 1 for position, 2 with normals, 3 with tangents |
| `deltas` | required | snorm16 deltas in the pack's layout |
| `scales` | required | Three per target: the scales of its position, normal and tangent deltas |
| `weights` | all 0 | Default weight of each target |

From 0.9.0, a mesh from a pack can name the copies of an instanced node:

<!-- members: zorzajs InstanceSourceDesc -->
| `InstanceSourceDesc` field | Meaning |
| --- | --- |
| `firstIndex` | First index of the range |
| `indexCount` | Number of indices |
| `node` | glTF node index |
| `instance` | Instance within the node, from 0 |

<!-- members: zorzajs LightmapSetDesc -->
| `LightmapSetDesc` field | Meaning |
| --- | --- |
| `width` | Width of an atlas in texels |
| `height` | Height of an atlas in texels |
| `layersPerAtlas` | Light layers stored for each atlas, 1 to 8 |
| `atlasCount` | Number of atlases |
| `data` | `rgba16float` half bits, array layers first, rows top to bottom |

<!-- members: zorzajs TextureOptions -->
| `TextureOptions` field | When left out | Meaning |
| --- | --- | --- |
| `name` | by texture index | Label for diagnostics |
| `usage` | required | What the texture is sampled as: `'color'`, `'emissive'`, `'normal'`, `'orm'` and the others |
| `colorSpace` | by `usage` | `'srgb'` for color, emissive and specular, else `'linear'` |
| `mipmaps` | `true` | Makes a full mip chain on the GPU |
| `compress` | `false` | From 0.9.0. See [Pictures compressed while they load](#pictures-compressed-while-they-load) |
| `resize` | `true` | From 0.9.0. See [Textures a tier must not shrink](#textures-a-tier-must-not-shrink) |

## Mesh builders (`buildMesh`, `buildMeshes`)

| Export | Signature | Behavior |
| --- | --- | --- |
| `buildMesh` | `(input: MeshInput) => MeshDesc` | Encodes static/skinned mesh (`uint16` ≤ 65,535 verts; set `wideIndices: true` for `uint32`). Preserves vertex/triangle order. |
| `buildAlignedMesh` | `(input: MeshInput, positionStep: number) => MeshDesc` | From 0.9.0, in `zorzajs/geometry`. `buildMesh` on a grid that separate meshes share ([rules](packer.md#a-grid-that-meshes-share)). Not skinned |
| `buildAlignedMeshes` | `(input: MeshInput, positionStep: number) => MeshDesc[]` | From 0.9.0. `buildMeshes` on the same grid; each part is culled by its own vertices |
| `buildMeshes` | `(input: MeshInput) => MeshDesc[]` | Splits > 65,535 vertices into `<name>/0`, `<name>/1`, ... sharing one quantization box and UV range. |

### `MeshInput`

<!-- members: zorzajs MeshInput -->
| Field | Type / Length | When left out | Notes |
| --- | --- | --- | --- |
| `name` | `string` | required | Used in errors and `scene.add(name)` |
| `pick` | `boolean ∣ 'posed'` | `false` | Include triangles in ray picks and pointer events. `true` needs a static or rigid mesh without morph targets; `'posed'`, from 0.9.0, also takes [deforming ones](scene.md#mesh-picking). |
| `stretch` | `boolean` | `false` | Allow unequal or negative axis scales on dynamic instances. |
| `positions` | `ArrayLike<number>` (`3n`) | required | Meters |
| `indices` | `ArrayLike<number>` (`3k`) | required | CCW triangles |
| `normals` | `3n` | auto smooth | Normalized; zero normal throws |
| `uvs` | `2n` | `0` | Top-left origin |
| `tangents` | `4n` | generated | `(x, y, z, sign)`; splits mirrored UV seams when auto-generated |
| `lightmapUvs` | `2n` | `0` | In `[0, 1]`; not with `colors` |
| `colors` | `4n` | none | Linear RGBA (`Uint8Array` `0..255` or floats `[0, 1]`); not with `lightmapUvs` |
| `joints`, `weights` | `4n` each | none | Both required for skinned layout; joints `0..255` |
| `submeshes` | `readonly SubmeshInput[]` | single range | `{ firstIndex, indexCount, material }`; not with `material` |
| `material` | `number` | `0` | Single-submesh material index |
| `attributes` | `VertexAttributeInput[]` | none | The mesh's own vertex attributes, read by name by hooks and materials |
| `ranges` | `MeshRanges` | the input's own | Pins the quantization boxes; a value outside them fails. A mesh may be passed as its own ranges |
| `mutable` | `boolean` | `false` | Lets a scene edit update the vertices in place (`SceneEdit.updateMesh`) |
| `wideIndices` | `boolean` | `false` | `buildMesh` only |

### Tessellation and height displacement

`tessellate(input, options)` in `zorzajs/geometry` returns fresh `MeshInput` arrays. It runs once at preparation time on the CPU, also in a worker. The new shape participates in depth, lighting, shadows, culling and picking on both renderers. Camera-dependent updates are opt-in. Use [the ridge test](../../../examples/tessellation-check/main.ts) to compare silhouettes.

```ts
import { plane, tessellate, buildMesh } from 'zorzajs/geometry';

const ridge = tessellate({ name: 'ridge', ...plane(3, 2) }, {
  levels: 5,
  maxTriangles: 4096,
  displacement: {
    width: 5, height: 1, data: Uint8Array.of(0, 0, 255, 0, 0),
    scale: 0.8, reference: 0, address: 'clamp',
  },
});
const mesh = buildMesh(ridge);
```

- Each round splits eligible edges at the midpoint. The two sides share the decision even across material ranges. `levels` defaults to 1 and accepts 0–8. Unrestricted subdivision multiplies the triangle count by four per round. `maxTriangles` defaults to 1,048,576. Static builds fail before emitting an oversized level.
- Set `maxEdgeLength` in local units to leave shorter edges alone. `region` is an optional local box `[minX, minY, minZ, maxX, maxY, maxZ]`. Edges whose bounds miss that box stay intact. The test precedes displacement. The height field still applies across the entire mesh.
- Use one **linear** height sample per texel, top row first. Byte arrays encode 0–1, `Float32Array` supplies raw values. Bilinear sampling uses UV0 with `repeat` by default. Motion along the unit normal is `(height - reference) * scale`, with reference 0.5 by default. Split UVs keep independent coordinates. Coincident positions share the average offset unless `stitch: false` is set. Use that option for a continuous chart or coincident surfaces that should separate. Matching input normals at a stitched position share an area-weighted geometric normal across UV seams. Hard edges keep separate normals.
- Start with matching edge endpoints in float32 and a conforming mesh. Existing T-junctions and nearly coincident seams require repair before subdivision. If a midpoint rounds to an endpoint or a child triangle collapses or reverses in float32, recenter the mesh locally or reduce `levels`. Every float height must be finite.
- Static meshes retain UVs, lightmap UVs, colors, custom fields and draw ranges. Displacement recomputes geometric normals. The builder regenerates tangents and bounds. If supplying pinned `ranges`, enclose the displaced shape. Skinning is unsupported. For a large result pass `wideIndices: true` to `buildMesh` or use `buildMeshes` for 16-bit sections.

### Camera-adaptive subdivision

Pass a `projection` containing `clipFromLocal`, `width`, `height` and `maxEdgePixels` to `tessellate`. For a mesh in local space use the column-major product `camera.viewProj × localToWorld`. For a mesh already in world space use `camera.viewProj` directly. Update the camera first and give the viewport dimensions in physical pixels. Perspective and orthographic matrices both use the Zorza clip interval `0 ≤ z ≤ w`.

Eligible edges are split when their projected length exceeds the pixel threshold. The test clips each edge against the depth planes before the perspective divide. It measures the undisplaced surface and still applies the local length and region filters. It does not cull off-screen edges or bound the final silhouette error. Every projected length is clamped to the viewport diagonal, so the visible part of an edge that crosses the near plane counts as at most one edge across the whole view.

If a round would exceed `maxTriangles`, a projected build considers its eligible edges longest first and skips any group of coincident half-edges that exceeds the remaining budget. Equal-length groups go in order of position. The result can leave unused capacity when every remaining edge costs more triangles than are available. Several coincident charts can give one edge more than two half-edges. Input above the budget still fails.

For repeated updates, keep the source mesh and options immutable. The following controller prepares packed meshes for a world-space ridge. In a scene, the preparation callback can instead return a fresh resource that has finished uploading. Provide `release` to retire each obsolete resource. The [GPU example](../../../examples/tessellation-check/main.ts) shows this with complete scenes.

```ts
import { updateCamera } from 'zorzajs';
import { buildMesh, createTessellationController, plane } from 'zorzajs/geometry';

const source = { name: 'ridge', ...plane(3, 2) };
const controller = createTessellationController(source, {
  levels: 5, maxTriangles: 2048, hysteresis: 0.1,
  displacement: {
    width: 5, height: 1, data: Uint8Array.of(0, 0, 255, 0, 0),
    scale: 0.8, reference: 0,
  },
  prepare: mesh => buildMesh(mesh),
});

updateCamera(camera, width, height);
await controller.update({ clipFromLocal: camera.viewProj, width, height, maxEdgePixels: 7 });
const ready = controller.current;
// Reuse the controller for later views. At teardown call controller.destroy().
```

- Call `update` outside submission. A moving view can reuse the surface through a conservative projected-length bound. If a band check reaches its half-edge budget, the current surface stays visible while later updates finish the check. Once the view and answer have settled, unchanged updates return the same promise without allocating.
- At most one `prepare(mesh, signal)` runs at a time. The newest view supersedes an older queued view. A finished resource may publish if it fits the latest view or moves the detail in the direction that view needs. Stale resources go to `release`. A failed attempt rejects its request and keeps the published surface. A later call can retry the same view. `destroy()` aborts the preparation and releases any result that arrives after teardown.
- With `hysteresis: 0.1` (the default), a previously split edge can shrink to 90% of the requested threshold and an unsplit edge can grow to 110%. For a small camera reversal, a rebuild can use the crossed edge of the band as its threshold to avoid alternating between two plans. At the cap, the check also accounts for a previously unsplit edge overtaking a split edge. An unchanged set of splits reuses the surface. `triangles` reports the published geometry. `buildMesh` needs `wideIndices: true` above 65,535 vertices.
- Shared edge decisions apply within a single input. Separate terrain tiles need a common boundary policy, and [the same quantisation box](../../guides/custom-meshes.md#tiles-that-meet). Use static tessellation when CPU preparation or temporary memory would exceed the available budget.

## Primitives and curves (`geometry.*` / `zorzajs/geometry`)

Every primitive accepts named options using the parameter names below. For `tube(path, options)`, `lathe(points, options)` and `polyhedron(vertices, indices, options)`, pass the source data first. `cylinder({ radius, height })` sets both end radii, with optional `radiusTop` and `radiusBottom` overrides.

Positional parameters, order, and defaults match Three.js r187 (with `v = 1 - three.v`). Every primitive returns `Geometry` (`{ positions, normals, uvs, indices, groups }`).

| Export | Signature |
| --- | --- |
| `box` | `(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)` |
| `sphere` | `(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)` |
| `cylinder` | `(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `cone` | `(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `capsule` | `(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)` |
| `plane` | `(width = 1, height = 1, widthSegments = 1, heightSegments = 1)` (XY plane facing `+Z`) |
| `circle` | `(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π)` |
| `ring` | `(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π)` |
| `torus` | `(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)` |
| `torusKnot` | `(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)` |
| `lathe` | `(points: Vec2Like[] = [[0, -0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)` |
| `tube` | `(path: Curve, tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)` |
| `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron` | `(radius = 1, detail = 0)` |
| `polyhedron` | `(vertices, indices, radius = 1, detail = 0)` |
| `catmullRomCurve` | `(points: Vec3Like[], closed = false, curveType = 'centripetal', tension = 0.5)` |
| `quadraticBezierCurve`, `cubicBezierCurve` | `(v0, v1, v2)`, `(v0, v1, v2, v3)` |

### Rounded boxes and edges

| Export | Signature | Result |
| --- | --- | --- |
| `roundedBox` | `(options?: RoundedBoxOptions) => Geometry` | A closed box with smooth rounds, centred at the origin, with box's six groups. uv runs by distance over each face. |
| `edges` | `(mesh: GeometryInput, angle = π/180) => Float32Array` | Six numbers per segment: the edges whose faces meet at more than `angle` radians, and the borders. |

`RoundedBoxOptions` has `size` (one number or `[width, height, depth]` in metres, default 1), `radius` (metres, default 0.1, clamped to half the smallest side; 0 gives `box`) and `segments` (rows across each face's half of a round, default 2, at most 256). A size that is not positive, a negative radius or a bad segment count throws `EngineError`.

`edges` welds vertices by position, within a hundred-thousandth of the mesh's size, and ignores triangles with no area. It throws `EngineError` on arrays that are not triangles or an angle outside 0 to π. Both allocate, so call them while loading.

### Projected decals

`decal(mesh: GeometryInput, options: DecalOptions) => Geometry | null` clips the triangles that face a box to it. uv runs 0 to 1 across the box with v down, and normals are the mesh's. It returns `null` when the box holds nothing of the mesh. It allocates.

| Option | Meaning |
| --- | --- |
| `position` | Centre of the box in metres, in the space of the mesh's positions. |
| `size` | Width, height and depth in metres, or one number. |
| `rotation` or `quaternion` | Turns the box. It projects along its −z onto faces that look towards its +z. |
| `offset` | Metres the surface is lifted along its normal, default 0.002. |

Bad arrays or options, and a mesh with joints, weights or morph targets, throw `EngineError`. The mesh is a `Geometry` or the arrays given to `buildMesh`, not a built `MeshDesc`.

### Drawn outlines and extrusion

| Export | Signature | Result |
| --- | --- | --- |
| `path` | `(points?: readonly Vec2Like[]) => Path` | A chainable drawing of one ring. |
| `shape` | `(points?: readonly Vec2Like[]) => OutlineShape` | A path with a `holes` array. Use `shape.holes.push(path(...))` or pass a ring of points. |
| `outline` | `(outer: OutlineInput, options?: OutlineOptions) => Geometry` | A flat mesh in the XY plane facing `+Z`. One vertex per point, outer ring first, followed by holes, with closing points omitted. For `n` points and `h` holes, the mesh has `n + 2h - 2` counter-clockwise triangles and no material groups. |
| `extrude` | `(outer: OutlineInput, options?: ExtrudeOptions) => Geometry` | A closed solid. Group 0 holds the front cap followed by the back cap. Group 1 holds the walls and any bevels. |

`Path` supports `moveTo`, `lineTo`, `quadraticCurveTo`, `bezierCurveTo`, `arc`, `absarc`, `ellipse`, `absellipse`, `closePath` and `getPoints(divisions)`. Arc angles are in radians and run counter-clockwise by default. Relative `arc` and `ellipse` add the current point to the center. A path describes a single ring. Set its starting point before adding segments.

`OutlineInput` accepts a ring or an object with `extractPoints(divisions)` that returns `{ shape, holes }`. A `RingInput` is an array of 2D points or an object with `getPoints(divisions)`. `OutlineOptions.holes` adds rings after those returned by `extractPoints`. `curveSegments` defaults to 12 and counts the samples per Bézier segment. Circular and elliptic arcs take twice that many, and each straight segment contributes its endpoint.

A ring has at least three points in either winding. An optional closing point repeats the first. Holes lie strictly inside the outer ring and outside each other. Crossed or touching edges and rings that double back produce an `EngineError` that identifies the offending ring or point.

| Extrusion option | Default and behavior |
| --- | --- |
| `depth` | 1. Extrudes along `+Z` and must be positive. Omit it when supplying `extrudePath`. |
| `steps` | 1. Divides the walls into equal bands along the extrusion. |
| `extrudePath` | Omit for a straight extrusion. Accepts a `Curve` with `getPoint(t)` and samples it at equal distances. The cross-section's X and Y follow the curve frame's normal and binormal. |
| `bevelEnabled` | `false`. Set it to `true` to shape both cap rims. |
| `bevelThickness` | 0.2. Positive distance the bevel extends beyond each end, along the end tangent on a path. |
| `bevelSize` | `bevelThickness - 0.1`. Amount the wall outline moves outward from the cap outline. |
| `bevelOffset` | 0. Outward offset of the cap outline. |
| `bevelSegments` | 3. Number of bands in each bevel. |

Cap UVs are `(x, 1 - y)` in outline units. Wall U follows the ring from its first point, and V is one minus the distance along the extrusion, including the bevel profile. Sharp corners receive separate normals on each wall. Ring validation and triangulation run in float64 under Node or in the browser, then geometry is stored in float32. Prepare large outlines at load time because the triangulation cost grows with the square of the point count.

## SVG outlines (`zorzajs/svg`)

| Export | Signature | Result |
| --- | --- | --- |
| `svgPathShapes` | `(d: string, options?: SvgPathOptions) => OutlineShape[]` | The shapes a path fills: one for each outer boundary, with its holes. Open subpaths are closed. |
| `svgShapes` | `(svg: string, options?: SvgOptions) => SvgDocument` | `{ elements, skipped }` for a whole document, read without a DOM. |

`SvgOptions` has `tolerance` (default 0.1, output units) and `flipY` (default true). `SvgPathOptions` adds `fillRule`, a `FillRule`: `'nonzero'` (default) or `'evenodd'`. All path commands are read, in absolute and relative form, with implicit repeats and arcs.

An `SvgElement` is `{ element, id, fill, fillRule, shapes }`. It covers `path`, `rect` (rounded corners too), `circle`, `ellipse` and `polygon`. Nested `transform` attributes apply. `fill` and `fill-rule` are inherited from attributes or `style`.

An `SvgSkipped` is `{ element, id, reason }`. Other elements, `fill="none"`, hidden elements, shapes without area and elements placed by a CSS `transform` in `style` (only the `transform` attribute is read) are listed there. A skipped element's children are not listed again. CSS style sheets, `viewBox`, strokes, text and references are not applied.

Contours are taken not to cross. `extrude` refuses crossed or touching edges. A malformed path or document throws an `EngineError`.

## TrueType outlines (`zorzajs/font`)

| Export | Signature | Result |
| --- | --- | --- |
| `parseFont` | `(input: ArrayBuffer \| Uint8Array) => Font` | A font read from the bytes of a `.ttf` file. |
| `textShapes` | `(font: Font, text: string, options?: TextShapesOptions) => TextShapes` | One line of text as placed glyph outlines. |

`TextShapesOptions` has `size` (em square in output units, default 1), `tracking` (extra space between glyphs, default 0), `kerning` (default true) and `tolerance` (default `size / 500`).

`TextShapes` is `{ glyphs, width, missing }`. Each `TextGlyph` is `{ char, glyph, x, advance, shapes }`, with `shapes` already placed at `x` on the baseline `y = 0`.

`Font` has `unitsPerEm`, `ascender`, `descender`, `lineGap`, `glyphCount`, `glyphIndex(codePoint)`, `advanceWidth(glyph)`, `kerning(left, right)` and `glyphShapes(glyph, scale?, tolerance?)`. Metrics are in font units.

The reader takes `cmap` formats 4 and 12, and simple and composite `glyf` glyphs. Kerning comes from the `GPOS` pair lookups of the `kern` feature, else from a format 0 `kern` table. CFF outlines, collections and WOFF are refused. There is no shaping beyond kerning.

A damaged file throws an `EngineError`. So does kerning past the limits: 65536 `GPOS` lookup indices, 16384 pair subtables, or 524288 pairs in a `kern` table, which must hold them all.

## OpenEXR images (`zorzajs/exr`)

`parseExr(input: ArrayBuffer | Uint8Array) => Promise<RgbeImage>` resolves to `{ width, height, data }`: linear RGB floats, rows from the top. This is the shape `parseRgbe` returns, so `engine.createEnvironment` accepts it. It is asynchronous because ZIP chunks go through `DecompressionStream`. It loads only when you import it.

| Topic | Behavior |
| --- | --- |
| Files | Single-part scanline or tiled. A mipmap or ripmap file gives its full-resolution level. Multi-part and deep files are refused. |
| Compression | NONE, RLE, ZIPS, ZIP and PIZ. PXR24, B44, B44A, DWAA and DWAB are refused by name. |
| Channels | `R`, `G` and `B` as half, float or uint. A missing one is 0. `Y` without colour is grey. |
| Other channels | Alpha and layered names such as `diffuse.R` are ignored. Subsampled colour and luminance-chroma are refused. |
| Windows | The image is the display window. Data outside it is cut, and pixels without data are black. |
| Values | An environment takes finite radiance. Negative values and NaN become 0, and infinity becomes 65504. |
| Limits | 64 Mi pixels for each window and 128 channels |
| Checked against the file | At most 16384 pixels of data window for each byte of file. A display window may have 8 Mi pixels (4096 × 2048) more than that |

A bad file rejects with an `EngineError` that names the problem.

## Models (`createModel`)

- `createModel() => Model`
- `Model.add(part: GeometryInput | Model, options?: PartOptions) => Model` (chainable)
- `Model.group(options?: Transform) => Model`
- `Model.toMeshInput(name, options?: BuildOptions) => BakedMeshInput`
- `Model.build(name, options?: BuildOptions) => MeshDesc`

`Transform` accepts `position`, `rotation` (`[x, y, z]` or `[x, y, z, order]`), `quaternion` (`[x, y, z, w]`), and `scale` (number or `[sx, sy, sz]`, non-zero). `PartOptions` extends `Transform` with `material` (`number | number[]`), `color` (`0xRRGGBB | '#rrggbb' | '#rgb' | [r,g,b,a?]`), and `flat`. `BuildOptions` accepts `flat` (`false`), `colors` (auto-enabled if any part is colored), and `wideIndices` (`false`).

For distant billboard LODs baked with `npx zorzajs pack --impostor`, `impostorQuad(name, center, radius, material = 0)` (exported from `zorzajs`) builds the unit billboard quad `MeshDesc` enclosing the sphere at `center` with `radius`.

## Normal maps (`normalMapFromHeight`)

```ts
normalMapFromHeight(height: HeightSource, options: NormalMapOptions): TexturePixels
```

At load time the CPU estimates the height gradient with a 3×3 Sobel filter divided by eight. It converts the result to a tangent-space normal map.

`HeightSource` accepts `{ width, height, data }` (`Float32Array` 1/texel, `Uint8Array` 1/texel or 4/texel RGBA), `ImageData`, `HTMLCanvasElement`, `OffscreenCanvas`, or `ImageBitmap`. `NormalMapOptions` takes `strength` (required relief depth as a fraction of texture width), `wrap` (`'repeat' | 'clamp'`, default `'repeat'`), `channel` (`'r' | 'g' | 'b' | 'a'`, default `'r'`), and `invertY` (`false`, keeping +Y green up).

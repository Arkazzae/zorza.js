# Materials and textures

The material model the renderer draws, the fields of a material, how textures are sampled and placed, and what the packer does with the glTF materials it is given, including what it ignores and what it refuses. For someone preparing art for the engine or building content by hand.

Colour is linear and scene-referred through the whole shading path; base colour and emissive textures are sRGB, and everything else is linear. UVs follow glTF (origin top-left, no flip). Normal maps are +Y (green up), as in glTF. See [conventions](../../ARCHITECTURE.md#2-conventions).

## The model

One metallic-roughness PBR model, [glTF 2.0 appendix B](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#appendix-b-brdf-implementation): GGX distribution, height-correlated Smith visibility, Schlick Fresnel with `f0 = mix(0.04, base colour, metallic)`, and Lambert diffuse. Two additions that you will see in the picture:

- A **multiple-scattering compensation** brightens rough metals so a white metal does not lose light between microfacets. It costs no texture and no binding.
- **Specular anti-aliasing** averages the highlight over the normals each pixel holds, so a highlight narrower than a pixel does not flicker as it moves. There is no knob; it is on for every tier.

Deliberate departures from the glTF text, all in [ARCHITECTURE.md §7](../../ARCHITECTURE.md#7-rendering-srcrender): roughness is clamped to at least 0.045 (glTF forbids zero and leaves the floor to the renderer), and N·V is clamped against division by zero.

How a texture and a factor combine:

| Quantity | Value |
| --- | --- |
| Base colour | `baseColorFactor` × base colour texture × instance tint (× vertex colour, when the mesh has them). |
| Roughness | `roughnessFactor` × ORM green, at least 0.045. |
| Metallic | `metallicFactor` × ORM blue. |
| Occlusion | `1 + occlusionStrength × (ORM red - 1)`. Applied to the indirect (environment and lightmap) light only. |
| Emissive | `emissiveFactor` × emissive texture. May exceed 1 (HDR). Not affected by lights or shadows. |
| Normal | Read from the normal map's `xy` and reconstructed `z`; `normalScale` scales the tilt. Without a normal map the interpolated normal is used. |

## Material fields

A `MaterialDesc` is a plain record. A pack gives you complete ones; building one by hand needs every required field (`examples/shared/content.ts` has an `addMaterial` helper that fills the defaults shown below).

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | |
| `baseColorFactor` | yes | Linear RGBA. |
| `emissiveFactor` | yes | Linear RGB. |
| `roughnessFactor`, `metallicFactor` | yes | The pack uses the glTF defaults, 1 and 1; `addMaterial` uses 0.5 and 0. |
| `normalScale`, `occlusionStrength` | yes | 1 and 1 by default. |
| `alphaMode` | yes | `'opaque'`, `'mask'`, `'blend'` or `'additive'`. See [alpha modes](#alpha-modes). |
| `alphaCutoff` | yes | Used when `alphaMode` is `'mask'` (0.5 by default). |
| `doubleSided` | yes | Draw both faces. Otherwise back faces are culled. |
| `baseColorTexture`, `normalTexture`, `ormTexture`, `emissiveTexture` | no | Indices into `SceneContent.textures`. A missing slot is not sampled. The pipelines for the combinations your content uses are compiled while the scene loads. |
| `unlit` | no | See [unlit](#unlit-and-vertex-colours). |
| `specular` | no | A `MaterialSpecular` record: see [specular](#specular-khr_materials_specular). |
| `fog` | no | `false` keeps the material out of the scene's fog (a sky dome); ignored in a scene without fog. See [fog](fog.md#keeping-things-out-of-the-fog). |
| `wrap` | no | `'repeat'` (default) or `'clamp'`, for both axes. |
| `sampler` | no | A `MaterialSampler`: see [samplers](#samplers). |
| `uvScaleOffset` | no | `[scaleU, scaleV, offsetU, offsetV]`: `uv = uv0 × scale + offset`. Tiling a texture costs nothing per frame. Fixed for the material; a dynamic instance adds its own on top with `scene.setUvTransform` (sprite sheets, scrolling: [scenes and instances](scenes-and-instances.md#animated-textures-sprite-sheets-and-scrolling)). |
| `normalUv`, `ormUv`, `emissiveUv` | no | `[a, b, c, d, tx, ty]`: `u' = a·u + b·v + tx`, `v' = c·u + d·v + ty`, a placement of that texture relative to the others, applied in the fragment shader. The base colour texture always samples uv0 itself. |
| `uvBaked` | no | Set by the pack reader; see [texture transforms](#texture-transforms). |

Textures (`TextureDesc`) carry a `usage` (`'baseColor'`, `'emissive'`, `'normal'`, `'orm'`, `'specular'`), a `colorSpace` (`'srgb'` for base colour, emissive and specular, `'linear'` for normal and ORM), and either an `image` or encoded `bytes` with a `mime` type (PNG, WebP, AVIF or JPEG, which the browser decodes). An `image` is an `ImageBitmap` (decoded with `premultiplyAlpha` and `colorSpaceConversion` set to `'none'`), a canvas, `ImageData` or pixels in memory: see [procedural textures](#procedural-textures). Mip maps are generated on the GPU unless `mipmaps` is `false`. A tier's `textureMaxSize` (1024 on low, 2048 on medium and high, 4096 on ultra) drops the top mip levels of larger textures.

The ORM texture packs **o**cclusion in red, **r**oughness in green and **m**etallic in blue, as glTF's separate textures do when packed into one image.

## Procedural textures

A texture made in code needs no encoding. Besides an `ImageBitmap`, `TextureDesc.image` takes:

- **A canvas**, `HTMLCanvasElement` or `OffscreenCanvas`. The engine reads it with `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`, which is the conversion you would otherwise write yourself, and the picture is the same to the pixel (the viewer's `scene=procedural` with `source=bitmap` compares the two). A 2D canvas stores colour multiplied by alpha, so where it is semi-transparent its colour comes back coarser: at alpha 0.5 a channel keeps about 128 of its 256 values, at alpha 10/255 about 10, at alpha 0 none. When colour under low alpha matters, use pixels.
- **`ImageData`**, or **pixels in memory**: `{ width, height, data }`, `data` a `Uint8Array` or `Uint8ClampedArray` of `width × height × 4` bytes, RGBA, rows top to bottom, alpha not premultiplied (`ImageData`'s own layout). These are written to the texture byte for byte, so every value arrives exactly: the form for data computed in code. An `ImageData` must be in the `'srgb'` colour space (the default; `getImageData(x, y, w, h, { colorSpace: 'srgb' })` from a display-p3 canvas).

```ts
const canvas = new OffscreenCanvas(512, 512);
const ctx = canvas.getContext('2d')!;
ctx.fillStyle = 'rgb(96, 140, 60)';                              // sRGB, as everything a canvas draws
ctx.fillRect(0, 0, 512, 512);
textures.push({ name: 'grass', usage: 'baseColor', colorSpace: 'srgb', image: canvas });

const orm = new Uint8Array(256 * 256 * 4);                       // R occlusion, G roughness, B metallic, A unused
for (let i = 0; i < 256 * 256; i++) { orm[i * 4] = 255; orm[i * 4 + 1] = 200; orm[i * 4 + 2] = 0; }
textures.push({ name: 'grass.orm', usage: 'orm', colorSpace: 'linear', image: { width: 256, height: 256, data: orm } });
```

The colour space is the usage's, whatever the source: the bytes of a base colour, emissive or specular texture are sRGB-encoded colour, as a canvas's colours and an image's bytes are (`'rgb(128, 128, 128)'` is sRGB mid-grey, about 0.22 in linear light), and the bytes of a normal or ORM texture are the data itself. A normal texture keeps R and G (the engine reconstructs z). Every source is read when `createScene` runs; drawing on the canvas afterwards changes nothing. A source larger than the tier's `textureMaxSize` is shrunk as an image is. A wrong colour space, a missing or doubled source, a size below 1 × 1 or a `data` length that does not match fails at `createScene` with an `EngineError` naming the texture, before anything is decoded.

### Normal maps from heights

The engine has no bump-map slot. `normalMapFromHeight` turns a height map into the normal map the material already reads, once, on the CPU, while you build the content:

```ts
import { normalMapFromHeight } from 'zorzajs';

const height = new OffscreenCanvas(512, 512);                    // grey levels: white is high
// … draw the height …
textures.push({ name: 'stone.normal', usage: 'normal', colorSpace: 'linear', image: normalMapFromHeight(height, { strength: 0.01 }) });
materials.push({ ...stone, normalTexture: textures.length - 1 });
```

- **The height** is pixels in memory (one `Float32Array` value per texel, used as it is; one byte per texel, ÷ 255; or RGBA bytes, of which `channel` picks one, default `'r'`), `ImageData`, or a canvas or `ImageBitmap`, read through a 2D canvas, so keep that image opaque or put the height in alpha. The byte is the height: a canvas grey is not decoded from sRGB (three.js reads a bump map the same way unless its texture is marked sRGB). Heights drawn in 8 bits are terraced, and a gentle slope then shows faint steps; compute smooth heights as floats instead of drawing them.
- **The result** is RGBA pixels for a `'normal'` texture in `'linear'`: tangent space, x right along u, **y (green) up**, towards the top of the image, as glTF and the shaders read normal maps, z towards the viewer. It draws on any mesh with tangents; [`buildMesh`](geometry-in-code.md) generates them from uv0.
- **`strength`** is the depth of the relief, from height 0 to height 1, as a fraction of the texture's width. A texture spread over 2 m of a surface (by the mesh's UVs and `uvScaleOffset`) at strength 0.01 has 2 cm bumps. It does not depend on the resolution: the same height drawn at 256 or 2048 texels gives the same normals. A negative strength sinks the relief.
- **`wrap`**: `'repeat'` (the default, as a material samples) reads across to the opposite edge, so a tiling height gives a tiling normal map without a seam. `'clamp'`, for a texture that does not tile (a panel, a decal), takes one-sided differences at the edges, so a ramp stays exact up to the border.
- **`invertY`** stores green down (the DirectX convention), for a map meant for another tool. Leave it off for this engine.
- The slope is the 3 × 3 Sobel derivative: exact on a ramp, as central differences are, with a gradient direction much closer to isotropic (a diagonal edge reads as an axis-aligned one does) and the rounding of 8-bit heights averaged over three rows. It costs about 15 ms for 1024 × 1024 and 60 ms for 2048 × 2048 (i7-12700K, Node 26).
- **Precision.** The map has 8 bits per component, so a slope below about 1/255 rounds to flat and very steep slopes lose direction; keep the steepest slopes under about 60° (strength × width × the largest height step per texel below about 1.7). `normalScale` on the material multiplies the slope exactly (the shaders reconstruct z first and scale x and y after), so a map made at strength s and drawn with `normalScale` k looks like one made at k × s, up to that rounding: make the map once and tune with `normalScale`.

**Coming from three.js `bumpMap` and `bumpScale`.** three.js (r187) perturbs the normal per pixel by `bumpScale` × the difference in the bump map's red channel between neighbouring screen pixels (Mikkelsen's method, with the screen-space position derivatives normalised). Its relief therefore depends on how many texels a screen pixel covers: it flattens as the camera comes closer, steepens with distance and aliases when the texture is minified. A normal map keeps one relief on the surface, filtered by the mip maps, as a three.js `normalMap` does. The two agree where one texel covers one screen pixel when `strength = bumpScale / width`, `width` the bump texture's width in texels; where a texel covers n pixels at the distance that matters most, `strength = bumpScale / (n × width)`. For example `bumpScale: 0.4` on a 512-texel canvas, mostly seen at about two pixels per texel, starts at strength 0.4 / 1024 ≈ 0.0004; adjust by eye with `normalScale`. A three.js material with both a `normalMap` and a `bumpMap` uses the normal map alone; here, too, a material has one normal texture.

There is no `MaterialDesc.bumpTexture`. One call does the conversion and keeps visible that a CPU pass runs and a texture is made; a material field would need a fifth texture usage that no shader reads, a rule for a material with both a normal and a bump map, and the conversion hidden inside `createScene`. The viewer's `scene=procedural` draws canvas, `ImageData` and pixel textures, a semi-transparent canvas blended and opaque, and normal maps made from canvas, float and alpha-channel heights, raised and sunk.

## Alpha modes

| Mode | Behaviour |
| --- | --- |
| `opaque` | Drawn first, depth-written. Alpha is ignored. |
| `mask` | Drawn with the opaque items; a fragment with alpha below `alphaCutoff` is discarded. Casts shadows through the same alpha test. |
| `blend` | Drawn after the opaque and mask items, far to near, without depth writes. Instances are sorted by distance; the order of equal distances is stable. **Never casts a shadow.** |
| `additive` | Drawn as `blend` is, in the same far-to-near list, but its colour is **added** to what lies behind it and hides none of it. Alpha scales what it adds. **Never casts a shadow.** For fire, sparks, glow, magic and light shafts. |

Each instance's tint multiplies base colour and alpha, so fading a blended instance is `scene.setTint(h, 1, 1, 1, alpha)`. Each dynamic instance can also move its material's textures on its own, `scene.setUvTransform(h, scaleU, scaleV, offsetU, offsetV)`, to show another cell of a sprite sheet or to scroll ([scenes and instances](scenes-and-instances.md#animated-textures-sprite-sheets-and-scrolling)).

### Additive

An additive material adds `colour × alpha` to the pixel, where the colour is what the material shades to (lit, or base colour × texture × vertex colour × tint when `unlit`) and alpha is `baseColorFactor` alpha × base colour texture alpha × tint alpha × vertex colour alpha. So:

- Overlapping puffs add up, in any order: two half-bright layers make one full-bright one, and red, green and blue overlap to white. With `'blend'` each puff covers part of the one behind it instead.
- It never darkens anything: a black additive surface draws nothing, and over a bright background it only brightens.
- A soft round texture whose alpha falls to 0 at the rim gives a soft puff with no visible edge, and fading a spark out is `scene.setTint(h, 1, 1, 1, alpha)`.
- `unlit: true` is the usual choice for fire and sparks. A lit additive material adds the light it reflects, emissive included, and is useful for glowing glass or a light-catching haze.
- Colours above 1 are allowed (`baseColorFactor` is linear and HDR): a fire core of `[2.2, 0.75, 0.18, 1]` saturates where puffs overlap, and bloom, when it is on, spreads it. Under the default tone mapper a colour keeps its hue while it stays under about 0.76 after exposure ([post-processing](post-processing-and-quality.md)).
- It is depth-tested, so walls hide it, and writes no depth, so it never hides anything. Among additive items the order does not matter. Against blended ones it is drawn as a blended item would be: spawned instances are sorted by distance with the other spawned blended ones, so a puff behind a spawned glass pane is seen through the pane and a spark in front of it is drawn over it; statics are drawn before the spawned items, chunk by chunk far to near, and inside a chunk in state order, so a static puff and a static pane in one chunk are not sorted by distance.
- In [fog](fog.md) the light it adds fades with the fog factor, to nothing far away; it does not turn into the fog colour.
- `alphaCutoff` is not used. `doubleSided: true` suits camera-facing quads.

This is the colour that three.js's `blending: AdditiveBlending` (with its default `premultipliedAlpha: false`) and Babylon.js's `alphaMode = Engine.ALPHA_ADD` add: source colour × source alpha. One deliberate difference: both of them mix a surface's colour towards the fog colour before blending, whatever the blend mode, so in their fog an additive puff adds fog colour × alpha and a distant one shows as a fog-coloured disc (there, `fog: false` on such a material avoids it, at the cost of no fog at all); here it fades out. glTF has no additive mode, so the packer never writes one: set it in code, on your own materials or on a pack's (`{ ...m, alphaMode: 'additive' }`). An additive material draws with pipelines of its own, compiled while the scene loads; it does not share a bind group with a blended material on the same textures, so the two draw as separate calls. The viewer's `scene=additive` shows overlapping unlit and lit additive materials over a bright and a dark backdrop, among blended ones, static and spawned; add `fog=1` to see them in fog. Details: [ARCHITECTURE.md §7](../../ARCHITECTURE.md#7-rendering-srcrender).

## Samplers

One sampler serves all of a material's textures. `MaterialSampler` fields, all optional:

| Field | Values | Default |
| --- | --- | --- |
| `addressModeU`, `addressModeV` | `'repeat'`, `'clamp-to-edge'`, `'mirror-repeat'` | `wrap`, else `'repeat'` |
| `magFilter`, `minFilter` | `'linear'`, `'nearest'` | `'linear'` |
| `mipmapFilter` | `'linear'`, `'nearest'`, `'none'` | `'linear'` |

`'none'` samples the full-size level only, which is how glTF's `NEAREST` and `LINEAR` minification filters are drawn. Materials whose textures and sampler state are equal share a bind group, so instances that differ only in factors draw together. Anisotropy is the tier's (1, 4, 8 or 16) and is applied only to samplers whose three filters are linear, as WebGPU requires.

If a glTF material's textures ask for different samplers, the engine uses the sampler of the first textured slot (base colour, then normal, ORM, emissive, then the specular textures) for all of them and says so in a warning that names the material and both samplers. The pack stores each texture reference's sampler as the file gives it.

## Texture transforms

`KHR_texture_transform` is honoured: `uv' = T(offset) · R(rotation) · S(scale) · uv`, with the rotation sign that three.js, Babylon.js and the Khronos test model agree on. Three mechanisms, chosen by the packer and the reader so you do not have to:

1. **Baked when packing.** What a scale and an offset cannot express (a rotation, a mirror on a material with a normal map, `TEXCOORD_1` as the UV set) is written into the vertices' uv0 of every part drawn with the material.
2. **Folded at load.** The remaining scale and offset are composed into the instance records: nothing per frame and no shader change.
3. **Placed in the fragment shader.** A normal, ORM or emissive texture placed differently from uv0 gets a 2×3 placement of its own (`normalUv`, `ormUv`, `emissiveUv`), and a normal map the turn of its tangent frame. Only this costs per pixel, and such materials use pipelines of their own, so they do not share draws with otherwise equal materials.

A dynamic instance's own transform (`scene.setUvTransform`) is composed after all of this, into the same instance records as step 2: it acts in the texture space of the material's first textured slot as placed (base colour, then normal, ORM, emissive), so a sprite-sheet cell or a scroll works on top of what the file specified, whatever it baked or folded, and a texture placed on its own keeps its placement relative to that slot, so the material moves as one.

Refused, and never silently: textures of one material on different UV sets (a warning at pack time and again at load; all are sampled with the set of uv0), a part without the UV set its material's textures use (a warning; the part shows one texel), a rotation with a zero scale (a warning), and a `texCoord` above 1 (packing fails). A material whose UVs were written for its transform cannot replace a material packed without that transform on a mesh, nor the reverse; `createScene` and `spawn` fail, naming both. The 16-bit uv0 grid spans the mesh's UV range, so a very large tiling multiplies its quantisation error: `--stats` prints the largest error per model, and the packer warns when a transform pushes it past half a texel.

## Specular (`KHR_materials_specular`)

`MaterialDesc.specular` changes the strength and the colour of the dielectric's specular reflection. The metal is not affected. In words, per colour channel:

- The **weight** `s` is `specularFactor` times the alpha of the weight texture.
- The dielectric's reflectance at normal incidence, `d0`, is `0.04 × specularColorFactor × the colour texture's RGB`, clamped to at most 1, then multiplied by `s`. The 0.04 is the dielectric's usual value (an index of refraction of 1.5), baked into the colour at load; `KHR_materials_ior` is not read.
- The Fresnel term uses `f0 = mix(d0, base colour, metallic)` and a grazing reflectance `f90 = mix(s, 1, metallic)`.
- The **diffuse part** is weighted by 1 minus the largest channel of the dielectric's Fresnel term, so a coloured specular takes from the diffuse part what its strongest channel reflects, instead of tinting it with the complementary colour. At weight 0 only the Lambert diffuse remains.
- The multiple-scattering compensation uses that `f0`, and the environment term keeps `f0` and scales its grazing share by `f90`.

With the defaults (`factor` 1, `colorFactor` `[1, 1, 1]`, no textures) the arithmetic is the plain BRDF's, to rounding. A colour factor above 1 is allowed (`10` gives an `f0` of 0.4); past the clamp the dielectric becomes a white mirror with no diffuse part.

| `MaterialSpecular` field | Meaning |
| --- | --- |
| `factor` | `specularFactor`, default 1. |
| `colorFactor` | `specularColorFactor`, linear RGB, may exceed 1, default `[1, 1, 1]`. |
| `texture` | Index into `SceneContent.textures`, usage `'specular'`: the weight, read in the alpha channel. |
| `colorTexture` | The same kind of texture: the colour, read in RGB. It may be the same index as `texture`; one GPU texture then serves both, as an image that holds colour in RGB and weight in alpha is the extension's own suggestion. |
| `uv` | `[a, b, c, d, tx, ty]`, the placement both textures share, as `normalUv`. |

Both textures are `'srgb'`; an sRGB texture leaves alpha linear, so the weight is exact. One placement serves both textures: when the packer's file places them differently, the reader warns (naming the material) and samples both with the colour texture's. A material with the extension on an unlit material is not drawn specular: the extension excludes unlit, so the packer drops it with a warning, and the reader gives an unlit material none.

Cost: a scene that has no material with the extension creates nothing for it. A scene that has one makes a material layout of its own with two more texture bindings, four more specular states of pipeline variants (factors only, a weight texture, a colour texture, or both), and a plain twin of each such bind group for the shadow pass; a material without the extension in the same scene pays nothing. The viewer's `scene=specular` draws every state. See ARCHITECTURE.md [§5](../../ARCHITECTURE.md#5-gpu-layer-srcgpu), [§6](../../ARCHITECTURE.md#6-shaders-shaders) and [§7](../../ARCHITECTURE.md#7-rendering-srcrender).

## Unlit and vertex colours

`unlit: true` (from `KHR_materials_unlit`) draws base colour × base colour texture × vertex colour × tint, with no lighting, shadows, environment or emissive. Alpha, the mask test, blending and sidedness work as usual, and the colour still goes through exposure, tone mapping and the rest of the output pass. An unlit material receives no shadows and casts them like any material of its alpha mode. Only the base colour texture of such a material is read; its other slots are fallbacks for viewers without the extension, and the reader drops them without a warning.

Vertex colours (`COLOR_0`) are carried by the mesh (`MeshDesc.vertexColors`) as linear RGBA in unorm8, multiplied into the base colour and alpha like a tint, at no cost in attributes or bandwidth. The packer accepts `COLOR_0` as float or normalised unsigned byte or short, `VEC3` or `VEC4`, rounds it to eight bits, and clamps to [0, 1] with a warning. A mesh has a lightmap UV or vertex colours, not both: a mesh with colours that gets a lightmap fails at `createScene`. Because a spawn may put any material on any mesh, a scene with coloured meshes compiles each of its materials for them as well. Shadow depth does not read vertex colours, so a mask material on a mesh with vertex alpha alpha-tests its shadow with the texture, factor and tint alpha only.

## What the packer does with glTF materials

| glTF feature | Result |
| --- | --- |
| `pbrMetallicRoughness`, `normalTexture`, `occlusionTexture`, `emissiveTexture`, `alphaMode`, `alphaCutoff`, `doubleSided` | Kept. |
| Occlusion and metallic-roughness in one image | Bound as the ORM texture. |
| Occlusion and metallic-roughness in separate images | Metallic-roughness is bound as ORM and occlusion is dropped, with a warning. A texture with occlusion only is dropped with a warning too. Pack them into one image (R occlusion, G roughness, B metallic) before packing. |
| `KHR_materials_emissive_strength` | Multiplied into `emissiveFactor`. |
| `KHR_materials_unlit` | `unlit`. |
| `KHR_materials_specular` | `MaterialDesc.specular`: the factor, the colour factor, the two textures (with their samplers and transforms) and the extension's defaults filled in. Accepted as required. On a material that is also unlit, dropped with a warning. |
| `KHR_texture_transform` | As above. |
| `EXT_texture_webp` | The WebP source is preferred over the fallback image. |
| `KHR_mesh_quantization`, `EXT_mesh_gpu_instancing` | Accepted; instancing is [expanded when packing](assets-and-packs.md#instancing). |
| Any other material extension (clearcoat, transmission, volume, ior, sheen, and so on) | **Ignored**, with a warning that names the material and the extension. The material draws as plain PBR. |
| Any other extension listed in `extensionsUsed` | Ignored with a warning (`ignores extension X`). |
| Morph targets | Kept: see [morph targets](assets-and-packs.md#morph-targets). |
| `KHR_animation_pointer` | Ignored with a warning. |
| An extension listed in `extensionsRequired` that the packer does not know | Packing fails (a file that requires `KHR_materials_transmission` is refused, for example `PotOfCoalsAnimationPointer`, which requires it beside `KHR_materials_specular`). So does `KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_meshopt_compression` and `KHR_texture_basisu`. |
| External buffers or images (a URI), data URIs | Packing fails. Embed everything in the GLB. |
| Images that are not PNG, JPEG or WebP | Packing fails. The packer never decodes an image; it stores the encoded bytes. |

Warnings from the packer and from the reader (`PackContent.warnings`) are how you find out what degraded. Read them: a model that "loads" can still lack the glass you wanted.

Planned, not built: a second UV set (some textures on `TEXCOORD_1`), animated texture transforms through `KHR_animation_pointer`, and glass with real refraction from transmission, volume and ior. They are described in [ARCHITECTURE.md §8](../../ARCHITECTURE.md#8-assets) and [§20](../../ARCHITECTURE.md#20-custom-shaders-srcrender-shaders) and are marked there as not built.

## Checking a material against other engines

The quality suite draws public Khronos glTF sample models in Zorza, three.js and Babylon.js under the same conditions and compares the pictures; a rendering or material feature counts as done when its models agree. See [benchmarks and quality](../development/benchmarks-and-quality.md).

# Materials and textures

Zorza.js uses glTF 2.0 metallic-roughness PBR with built-in analytic multiple-scattering compensation (so rough metals don't darken) and closed-form specular anti-aliasing (so fine normal maps don't shimmer). Both are always on across every tier with no extra texture bindings.

For procedural images, see [Procedural textures](procedural-textures.md). The [content reference](../reference/api/content-and-geometry.md#material-defaults) lists material defaults.

## The material object

A material is a plain object in `SceneContent.materials`. Every field is optional. A mesh selects its material by index (`buildMesh({ material: 1, ... })`, default `0`), and a static or spawned instance can override it (`materials: [2]`). Content without `materials` receives one default material.

```ts
const scene = await engine.createScene({
  meshes: [crate],
  materials: [{ name: 'painted', color: [0.8, 0.2, 0.1], roughness: 0.6 }],
  statics: [{ mesh: 0, position: [0, 0, 0] }],
});
```

Shading runs in linear HDR. Texture usage sets the default color space: `color`, `emissive`, and `specular` use sRGB; `normal`, `orm`, `transmission`, and `thickness` use linear data. Normal maps are `+Y` (green up), UVs start at the top-left, and roughness clamps at `0.045`.

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | `material0`, `material1`, ... | Shown in error messages |
| `color` | `[1, 1, 1]` | A hex string `'#rrggbb'` or `'#rgb'` (sRGB), or three linear numbers; multiplied with `colorTexture`, the vertex color, and the tint (`object.tint`) |
| `alpha` | `1` | Opacity from `0` to `1`, multiplied with `colorTexture`'s alpha; read by `'mask'`, `'blend'` and `'additive'` |
| `roughness` | `1` | Multiplied by `ormTexture.g`, clamped to `>= 0.045` |
| `metallic` | `0` | Multiplied by `ormTexture.b` (`0` dielectric, `1` metal) |
| `emissive` | `[0, 0, 0]` | A hex string (sRGB) or three linear numbers, multiplied by `emissiveTexture` (linear values `> 1` allowed) |
| `normalScale`, `occlusionStrength` | `1`, `1` | Normal map intensity and indirect-light occlusion (`1 + occlusionStrength × (ormTexture.r - 1)`) |
| `occlusion` | none | [A separate occlusion map](../reference/api/content-and-geometry.md#a-separate-occlusion-map), whose red channel replaces `ormTexture.r` |
| `bump` | none | [A height map](../reference/api/content-and-geometry.md#a-height-map) that bends the normal (experimental) |
| `alphaMode`, `alphaCutoff` | `'opaque'`, `0.5` | Transparency mode and `'mask'` discard threshold (see [Alpha modes](#alpha-modes)) |
| `doubleSided` | `false` | Set `true` to disable back-face culling |
| `unlit` | `false` | Draws `color × colorTexture × vertexColor × tint` without receiving lighting or shadows (opaque/masked surfaces still cast shadows; fog and tone mapping still apply) |
| `fog` | `true` | Set `false` to skip scene fog (for example, on a sky dome) |

A material with a hook, a shader definition, glass or an impostor is drawn without `occlusion`, `bump` and the lobes (`sheen`, `iridescence`, `anisotropy`, `diffuseRoughness`), and the console names it once. A glTF file or a pack can give a material any of them, so adding a hook or glass to a loaded material keeps working.

## Alpha modes

| Mode | What it does | Writes depth | Casts shadows |
| --- | --- | --- | --- |
| `'opaque'` | Ignores alpha | Yes | Yes |
| `'mask'` | Draws where alpha `>= alphaCutoff` and discards elsewhere | Yes | Yes (alpha-tested) |
| `'blend'` | Mixes the surface with what sits behind it by alpha | No (sorted far-to-near) | Only with [`shadowOpacity`](../reference/api/shaders-and-hooks.md#partial-shadows) |
| `'additive'` | Adds `color × alpha` without darkening anything | No (sorted with blend) | No |
| `'multiply'` | Scales what lies behind by the colour. See [Multiply and premultiplied](#multiply-and-premultiplied). | No (sorted with blend) | No |
| `'premultiplied'` | As `'blend'`, with a colour already multiplied by alpha | No (sorted with blend) | No |

The sort places a whole object at one point. For an instance that is its `position`, so build a blended mesh about its own middle. On WebGL 2, a static whose mesh lies far from its origin is placed by the middle of the mesh.

Use `'mask'` for leaves and fences, `'blend'` for translucent panels and fading objects, and `'additive'` with `unlit: true` and HDR `color` values (`> 1`) for fire, sparks, and bloom cores. Under fog, additive surfaces scale by `(1 - f)` so distant sparks fade out naturally.

### Softer cut edges

A `'mask'` material draws each pixel whole or not at all, so its cut edge stays hard under multisampling. `alphaToCoverage: true` sharpens the alpha to about one pixel around `alphaCutoff` and covers that share of the pixel's samples. From 0.9.0. **Experimental**.

```ts
const leaf: MaterialDesc = { name: 'leaf', alphaMode: 'mask', alphaToCoverage: true, colorTexture: 0 };
```

It works on the tiers that multisample (`medium` and up). On `low`, which has one sample, the edge is the plain cut-off. Shadows, the depth passes and outlines keep the plain cut-off. On WebGL 2 over a transparent canvas, the pixels of the edge also let more of the page through than their coverage alone would.

`createScene` refuses the field in another mode, on glass, and on a hooked, shader-definition or impostor material. An edit can add such a material to any editable scene.

### Hashed cut edges

`alphaHash: true` cuts a `'mask'` material against a 4 × 4 ordered dither of the screen in place of `alphaCutoff`. About as many pixels remain as the alpha says, in sixteen steps, so hair and fading foliage keep their density far away. The pattern stays on the screen, so it does not flicker, and a surface slides under it as it moves. From 0.9.0. **Experimental**.

```ts
const hair: MaterialDesc = { name: 'hair', alphaMode: 'mask', alphaHash: true, colorTexture: 0 };
```

It works on every tier. Shadows, the depth passes and outlines keep the plain cut-off. Under a fading [cutoff](../reference/api/scene-options.md#cutoffs) a surface keeps the smaller of the two shares.

`createScene` refuses the field together with `alphaToCoverage`, and everywhere that field is refused. `Scene.edit` takes it on the same terms.

### Paint and stamps that lie on a surface

Two surfaces at the same place flicker: the depth test picks either. `depthBias` moves one of them in that test only. From 0.9.0. **Experimental**.

```ts
const stamp: MaterialDesc = { name: 'stamp', colorTexture: 0, depthBias: 4 };
```

Positive draws in front. A number counts steps of the depth buffer, each about 1.2e-7 of the distance: 1000 steps are 0.5 mm seen from 4 m. `{ constant, slope }` adds `slope` times the depth change of the triangle over a pixel, which helps on surfaces seen at a grazing angle. Use the smallest value that works, as a large one shows the surface through things just in front of it.

Shadows do not move. CPU picking counts `constant`, not `slope`, and reads the materials of a mesh and of a static: an override given to `Scene.add` and a later material edit do not change it. A page takes 31 distinct values in all, and `createScene` refuses the next one.

### Drawing through walls

`depthTest: false` on a `'blend'` or `'additive'` material draws it over whatever stands in front, as a marker seen through walls does. `depthWrite: true` on one writes its depth, so that a blended surface behind it and drawn later is hidden. From 0.9.0. **Experimental**.

```ts
const marker: MaterialDesc = { name: 'marker', unlit: true, alphaMode: 'blend', depthTest: false };
```

A surface without a depth test keeps its place in the far to near order of the blended surfaces, and those drawn after it cover it. Picking ignores `depthTest`. `createScene` refuses `false` for either field on an opaque or mask material: what draws after such a surface would cover it. Each combination counts among the 31 values of `depthBias`.

### Multiply and premultiplied

`alphaMode: 'multiply'` scales what lies behind by the surface's colour, by as much as its alpha says: stains, soot, tinted film. Use it with `unlit`, or the light on the surface scales as well. `'premultiplied'` takes the colour as already multiplied by the alpha, so a colour brighter than its alpha glows. From 0.9.0. **Experimental**.

```ts
const soot: MaterialDesc = { name: 'soot', unlit: true, alphaMode: 'multiply', colorTexture: 0 };
```

Both sort with the blended surfaces and cast no shadow. Fog fades a multiplier to nothing. Neither goes with glass, `volumeFade`, a shader definition or an impostor. A glTF export writes them as `BLEND`.

## Textures, samplers, and placement

Textures go in `SceneContent.textures`, referenced by index from materials. Each texture declares its `usage`:

```ts
const content = {
  meshes: [wall],
  textures: [
    { usage: 'color', image: bricksBitmap },
    { usage: 'normal', image: bricksNormalBitmap },
  ],
  materials: [{ name: 'bricks', colorTexture: 0, normalTexture: 1, uvScaleOffset: [4, 2, 0, 0] }],
};
```

| Slot | Usage | Format & channels |
| --- | --- | --- |
| `colorTexture` | `'color'` | sRGB color, alpha coverage |
| `normalTexture` | `'normal'` | Linear tangent-space XY (green up), Z reconstructed |
| `ormTexture` | `'orm'` | Linear: **R** occlusion, **G** roughness, **B** metallic |
| `emissiveTexture` | `'emissive'` | sRGB emission |

A texture's source can be an `ImageBitmap`, canvas, `ImageData`, raw pixels (`{ width, height, data }`), encoded bytes (`bytes`, `mime`), or pre-compressed levels (`compressed`). The engine generates a full mip chain for image sources unless `mipmaps: false`. With `compress: true` it also [compresses the picture on the GPU](assets-and-packs.md#compress-a-picture-while-it-loads).

- **Samplers.** One sampler serves every texture on a material (`wrap: 'repeat' | 'clamp'`, or explicit `sampler` with `addressModeU`/`V`, `magFilter`, `minFilter`, `mipmapFilter`). Anisotropy uses the tier level (`1`, `4`, `8`, or `16`) when all filters are `'linear'`. Materials with matching textures and sampler state share a bind group.
- **Static placement.** `uvScaleOffset: [scaleU, scaleV, offsetU, offsetV]` tiles and offsets all slots at zero per-frame cost. `normalUv`, `ormUv`, and `emissiveUv` place individual slots as a 2×3 affine transform `[a, b, c, d, tx, ty]`.
- **Per-instance UVs.** `object.uvScale` and `object.uvOffset` move scale and offset for a single instance.
- **Per-material animated UVs.** List slots in `animatedUv` to drive transforms with `scene.materials[material].setTextureTransform` (see [Animating a material](#animating-a-material)).

## Video textures

From 0.9.0 a video can fill a color or emissive texture. Create the scene with a picture of the size you want, then point the video at it.

```ts
import { createVideoTexture } from 'zorzajs/video';

const video = document.createElement('video');
video.crossOrigin = 'anonymous';
video.muted = true;
video.src = 'screen.webm';
await video.play();

const screen = createVideoTexture(engine, scene, 0, video);
screen.status; // 'waiting' until the scene is drawn
```

Each drawn frame copies the newest picture the video has presented. See [Video textures](../reference/api/video.md) for pushed frames, sizes and other origins.

## Volume and array textures

From 0.9.0 a texture can be a 3D block or a list of 2D layers that your hooks and screen passes sample. Describe it with `texelTexture` from `zorzajs/texels`.

```ts
import { texelTexture, writeTextureLayer } from 'zorzajs/texels';

const side = 16;
const data = new Uint8Array(side * side * side * 4);
// Fill data: x runs first, then y, then z.
const content = {
  meshes: [wall],
  textures: [texelTexture({ dimension: '3d', width: side, height: side, depth: side, data })],
  materials: [{ name: 'tinted', hook: 'volume', hookTextures: { grade: 0 } }],
};
const volume = {
  name: 'volume', textures: ['grade'], textureTypes: { grade: '3d' as const },
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
    var o = s;
    o.base = textureSample(grade, hookSampler, s.base).rgb;
    return o;
  }`,
};
const scene = await engine.createScene(content, { hooks: [volume] });
writeTextureLayer(scene, 0, 3, new Uint8Array(side * side * 4));
```

`writeTextureLayer` replaces one layer of an array, or one slice of a volume. A layer of a mipmapped array gets new mips. A volume with mipmaps takes no writes. See [Typed textures](../reference/api/texels.md).

> [!NOTE]
> Mips are off unless you set `mipmaps: true`. A material's own slots, such as `colorTexture`, take 2D textures only.

## Glass, specular, clearcoat, and vertex colors

These stock features draw on both WebGPU and WebGL 2:

- **Glass (`glass`, `ior`).** `transmission` (`0–1`) enables real background refraction reading the opaque scene capture, with `ior` (default `1.5`), `thickness`, `attenuationColor`, `attenuationDistance`, `dispersion`, and roughness blur.
- **Specular (`specular`).** Adjusts dielectric reflection strength (`strength`, default `1`) and tint (`color`, default `[1, 1, 1]`), with optional `strengthTexture` (alpha) and `colorTexture` (RGB), both `usage: 'specular'`. Metals are unaffected.
- **Clearcoat (`clearcoat`).** Adds a clear coat layer with its own roughness and normal map. Over `glass`, the coat dims everything beneath it by its Fresnel term: the refracted background, the volume's color and the glass's own reflection.
- **Clearcoat over glass with many maps.** A shader stage samples a limited number of textures: often 16 on WebGL 2, and what the device offers on WebGPU. When a coat over glass needs more, it is drawn without its normal map, then also without its roughness map, then without the coat. The console shows one `[zorza]` warning for each such material.
- **What a coat over glass keeps.** The strength map is never dropped alone, because the coat would then cover what the map leaves bare. Volumetric glass is never turned off to make room for a coat. On WebGL 2 the count includes the material's own textures and a custom environment.
- **Fewer than 16 textures.** On a WebGL 2 context that samples fewer, the engine counts every material, not only a coat over glass. Maps give way in one fixed order, with one report to `onError` in place of the warning, and volumetric glass turns off where its textures do not fit ([Texture units on WebGL 2](../start/requirements.md#texture-units-on-webgl-2)).
- **Vertex colors (`COLOR_0`).** Stored in `uv.zw` as linear `unorm8` RGBA and multiplied into base color and alpha. They share storage with lightmap UVs, so a mesh cannot use both.

## Change a material while the game runs

Set a value on `scene.materials` to change every surface that shares the material, in every view.

```ts
const paint = scene.materials.painted;
paint.color = '#2e6fd0';
paint.emissive = [0, 0, 0];
paint.metallic = 0.8;
paint.roughness = 0.3;
```

`color`, `alpha`, `emissive`, `metallic`, `roughness`, `normalScale` and `occlusionStrength` are writable. An instance's `tint` stays its own and still multiplies the color. A frame uploads 48 bytes for each material you changed, and nothing when a value stays the same.

An `'opaque'` material refuses a new `alpha`: seeing through it needs another pipeline, so create it with `'mask'` or `'blend'`. An unlit material takes `color` and `alpha` only. A change to the alpha of a `'mask'` material redraws the cached shadows.

> [!NOTE]
> Baked light keeps the values it was built from. An irradiance grid or a lightmap does not follow a new `emissive` or `color`.

## Animating a material

A material's texture placement can move while the scene runs for every static and dynamic instance drawn with it (flowing water, conveyor belts, scrolling signs). List the slots in `animatedUv`, then update them every frame:

```ts
const WATER = 0; // index into content.materials
const scene = await engine.createScene({
  meshes,
  textures: [tWater, tWaves],
  materials: [
    {
      name: 'water',
      colorTexture: 0,
      normalTexture: 1,
      uvScaleOffset: [3, 3, 0, 0],
      normalUv: [1.5, 0, 0, 1.5, 0, 0],
      animatedUv: ['color', 'normal'],
    },
  ],
  lights,
});

// Every frame: pass the full transform from mesh UVs (offsetU, offsetV, rotation, scaleU, scaleV).
scene.materials[WATER].setTextureTransform('color', (0.06 * t) % 1, (0.025 * t) % 1, 0, 3, 3);
scene.materials[WATER].setTextureTransform('normal', (-0.04 * t) % 1, (0.05 * t) % 1, 0.05 * t, 4.5, 4.5);
```

`setTextureTransform` applies `T(offset) · R(rotation) · S(scale)` from mesh UVs (rotation in radians about the UV origin; wrap offsets with `% 1`). Pass the full transform on every call. Unchanged slots write nothing, and the call allocates nothing.

> [!IMPORTANT]
> Only slots listed in `MaterialDesc.animatedUv` can be moved at runtime so pipelines compile during `createScene` (`lateCompiles === 0`). Passing an unlisted slot throws an `EngineError`.

- **Composition with instance UVs.** On animated materials, instance UVs apply before the material transform so every instance scrolls by the same amount regardless of its own tiling.
- **Alpha-tested shadows.** An alpha-tested material with an animated `'color'` slot evaluates shadows at mesh UVs without the animated offset.
- **glTF `KHR_animation_pointer`.** Packed texture-transform clips are sampled via `zorzajs/anim`:

```ts
import { createMaterialTracks, sampleMaterialTracks } from 'zorzajs/anim';

const entry = content.models.get('fountain')!;
const tracks = createMaterialTracks(await pack.clip(entry.clips[0]), entry.materials); // load time
sampleMaterialTracks(tracks, time % tracks.duration, scene);                           // every frame
```

## Customizing shading: hooks, looks, and definitions

### Portable shader hooks

A hook injects a short WGSL function (`vertex`, `surface`, or `light`) into the stock shader while keeping lighting, shadows, instancing, and batching. Hooks are translated to GLSL automatically so they draw identically on WebGPU and WebGL 2.

```ts
const bands = {
  name: 'bands',
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
    var o = s;
    o.base = s.base * select(0.4, 1.0, fract(s.world.y * 4.0) > 0.5);
    return o;
  }`,
};
const scene = await engine.createScene(
  { ...content, materials: [{ name: 'wall', hook: 'bands' }] },
  { hooks: [bands] },
);
```

To receive [diffuse GI](../reference/api/gi.md#rendering-the-grid) on a lit opaque or masked material, set `receiveIrradianceGrid: true` on the hook. The default is `false`.

Hooks cannot be placed on glass materials or on meshes with morph targets. On a mesh with a second UV set a hooked material draws without the set, and one that itself names a map in `secondaryUv` is refused. See [portable shader hooks](../reference/api/shaders-and-hooks.md#portable-shader-hooks).

### Cutting a surface at planes

A material has no clip planes. A surface hook on a `'mask'` material can cut the picture at world planes by clearing the alpha beyond them. Each plane `[nx, ny, nz, d]` keeps `n·p + d >= 0`; a plane left unset cuts nothing.

```ts
const clip = {
  name: 'clip',
  params: { plane0: 'vec4f', plane1: 'vec4f', plane2: 'vec4f' },
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
    var o = s;
    let p = vec4f(s.world, 1.0);
    if (dot(s.params.plane0, p) < 0.0 || dot(s.params.plane1, p) < 0.0 || dot(s.params.plane2, p) < 0.0) { o.alpha = 0.0; }
    return o;
  }`,
} as const;
const scene = await engine.createScene(
  { ...content, materials: [{ name: 'pipe', hook: 'clip', alphaMode: 'mask', doubleSided: true, hookParams: { plane0: [-1, 0, 0, 0] } }] },
  { hooks: [clip] },
);
scene.materials.pipe.params.plane0 = [-1, 0, 0, 2]; // move the cut
```

A hook has twelve parameter numbers, so three planes. For the six faces of a box along the world's axes, give two `vec3f`, the corners, and clear the alpha where `any(s.world < s.params.lo) || any(s.world > s.params.hi)`. Cut solids are hollow: no cap is drawn.

**The cut is in the picture only.** Compared with a mesh that was really cut at the plane:

| What | As a really cut mesh? | What a game can do |
| --- | --- | --- |
| The picture | Yes | |
| Sun and lamp shadows | **No.** The whole mesh casts | `object.castShadows = false`, or cut the mesh itself where the plane does not move |
| Motion under TAA and the upscaler of a mover cut open | **No.** The part cut away still gives motion to what shows through it | Cut the mesh itself, or accept the smear behind fast movers |
| Outline | **No.** It goes round the whole mesh | Leave cut objects without one |
| Picking | **No.** The part cut away is hit | Pick again from just past such a hit |
| Occlusion culling | The picture stays right, but the material hides nothing, as no mask material does | |

```ts
let found = scene.pick(ray, hit);
while (found && cutAway(hit.point)) {
  for (let k = 0; k < 3; k++) ray[k] = hit.point[k] + ray[3 + k] * 1e-3;
  found = scene.pick(ray, hit);
}
```

[`examples/clip-hook-check`](../../examples/clip-hook-check/main.ts) checks these rows on both backends; occlusion is in `examples/occlusion-check`. To cut all that a camera draws into a texture, as for a mirror, use [`CameraView.clip`](../reference/api/camera-and-views.md#clip-a-view-at-a-plane) instead.

### Ready-made looks (`zorzajs/materials`)

`zorzajs/materials` (experimental) ships three portable hook presets: `matcap`, `toon`, and `rim`.

```ts
import { toon } from 'zorzajs/materials';

const scene = await engine.createScene(
  {
    ...content,
    materials: [{ name: 'hero', color: [0.9, 0.4, 0.2], hook: 'toon', hookParams: { fill: [0.1, 0.1, 0.15] } }],
  },
  { hooks: [toon({ bands: 3 })] },
);
```

See the [Material looks API](../reference/api/materials.md).

### Custom material definitions

A custom definition replaces the material's vertex and fragment shaders on WebGPU while keeping engine instancing, culling, fog, and `shade(...)` lighting. On WebGL 2, the engine draws the required `compat` fallback (a hook name or `'omit'`).

```ts
const flat = {
  name: 'flat',
  maxDisplacement: 0,
  compat: 'omit',
  params: { color: 'vec3f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let world = toWorld(v.position);
    return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    return vec4f(shade(f, MaterialSurface(f.params.color, f.normal, 0.5, 0.0, 1.0, vec3f(0.0))), 1.0);
  }`,
} as const;
const scene = await engine.createScene(
  { ...content, materials: [{ name: 'pillar', shader: 'flat', hookParams: { color: [1, 0.6, 0.2] } }] },
  { shaders: [flat] },
);
```

Custom definitions take their textures through `hookTextures` rather than stock texture slots. See [custom material definitions](../reference/api/shaders-and-hooks.md#custom-material-definitions).

## glTF material handling in `npx zorzajs pack`

See [glTF support](../reference/gltf-support.md) for all packer extension limits. Always check stderr warnings and `PackContent.warnings` for degraded materials.

| glTF feature | Packer behavior |
| --- | --- |
| `pbrMetallicRoughness`, `normalTexture`, `emissiveTexture`, `alphaMode`, `alphaCutoff`, `doubleSided` | Kept |
| Packed ORM (occlusion + metallicRoughness in one image) | Bound as `ormTexture` |
| Separate occlusion and metallicRoughness images | PNGs of one size, UV set, transform and sampler are merged into one `ormTexture`. Otherwise kept as `MaterialDesc.occlusion` |
| Occlusion texture alone | Kept as `MaterialDesc.occlusion` |
| `KHR_materials_emissive_strength`, `KHR_materials_unlit`, `KHR_materials_specular`, `KHR_materials_clearcoat` | Mapped directly to `MaterialDesc` |
| `KHR_materials_ior`, `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_dispersion` | Mapped to `MaterialDesc.ior` and `MaterialDesc.glass` |
| `KHR_texture_transform`, `EXT_texture_webp`, `EXT_texture_avif`, `KHR_texture_basisu` | Transforms, UV sets, WebP, AVIF and KTX2/Basis Universal decoded and preserved |
| `KHR_animation_pointer` | Texture-transform tracks packed into clips and listed in `animatedUv` |
| Unrecognized `extensionsRequired` or external/data URIs | Fails packing, naming the file and feature |

### Separate occlusion maps

From 0.9.0 a separate occlusion map is drawn. Where the two images cannot be merged, it takes a texture and a sampler of its own. On a transmissive material, or where it names a UV set the mesh lacks, the packer drops it with a warning.

#### Keep a separate occlusion map

For a hand-built material, set [`occlusion`](../reference/api/content-and-geometry.md#a-separate-occlusion-map) to the texture that supplies ambient occlusion in its red channel. Use the second UV set if the occlusion map follows a different layout.

#### Merge compatible maps

The packer merges compatible maps automatically. Where you want the merged GLB for another tool, the [offline converter](../../tools/pack/prepare-orm.ts) writes one. It needs a repository checkout with Node 26, takes PNG sources of up to 8 bits per channel that match in size, UV set and transform, and leaves the original GLB untouched.

```sh
node tools/pack/prepare-orm.ts source.glb prepared.glb
node tools/pack.ts prepared.glb --out prepared.bin
```

The converter accepts up to 256 MiB per file, 16,777,216 pixels per image and 67,108,864 decoded pixels in total. Check the packer’s warnings after conversion.

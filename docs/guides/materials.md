# Materials

A material says how a surface looks: its colour, how rough or metallic it is, which textures it uses, and how it handles transparency. This guide covers the material object and its options, then the three ways to go further: hooks, ready-made looks, and custom definitions.

For the formulas behind each factor, the sampler options and packing glTF materials, see [Materials and textures](materials-and-textures.md). For every field, see the [content reference](../reference/api/content-and-geometry.md#material-defaults).

![Rows of spheres showing varying metalness and roughness values in Zorza.js](../assets/gallery/materials.png)

## The material object

A material is a plain object in `SceneContent.materials`. Every field is optional. A mesh names its material by index (`buildMesh({ material: 1, … })`, default 0), and a static or a spawned instance can replace it (`materials: [2]`).

```ts
const scene = await engine.createScene({
  meshes: [crate],
  materials: [{ name: 'painted', baseColorFactor: [0.8, 0.2, 0.1, 1], roughnessFactor: 0.6 }],
  statics: [{ mesh: 0, position: [0, 0, 0] }],
});
```

Content without `materials` gets one material with every default.

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | `material0`, `material1`, … | Shown in error messages |
| `baseColorFactor` | `[1, 1, 1, 1]` | Linear RGBA. Multiplies the base colour texture |
| `roughnessFactor` | `1` | 0 is smooth and shiny, 1 is fully rough. Values below 0.045 shade as 0.045 |
| `metallicFactor` | `0` | 0 is a non-metal, 1 a metal |
| `emissiveFactor` | `[0, 0, 0]` | Linear RGB light the surface gives off. Values above 1 are allowed |
| `normalScale` | `1` | Strength of the normal map |
| `occlusionStrength` | `1` | Strength of the occlusion texture |
| `alphaMode` | `'opaque'` | See [alpha modes](#alpha-modes) |
| `alphaCutoff` | `0.5` | The threshold of `'mask'` |
| `doubleSided` | `false` | `true` draws back faces too |
| `unlit` | `false` | `true` draws the base colour with no lighting |
| `fog` | `true` | `false` keeps the scene's fog off this material, for a sky dome |

The base colour is `baseColorFactor` × the base colour texture × the vertex colour × the instance's tint (`scene.setTint`). Alpha is the product of their fourth components.

An unlit material draws that colour with no lighting: no lights, shadows, environment or emissive light reach it. Fog and tone mapping still apply, and it still casts shadows.

## Alpha modes

| Mode | What it does | Writes depth | Casts shadows |
| --- | --- | --- | --- |
| `'opaque'` | Ignores alpha | Yes | Yes |
| `'mask'` | Draws where alpha is at least `alphaCutoff` and leaves a hole elsewhere | Yes | Yes, with the same holes |
| `'blend'` | Mixes the surface with what is behind it by alpha | No | No |
| `'additive'` | Adds colour × alpha to what is behind it, darkening nothing | No | No |

Blended and additive materials draw after the solid ones, sorted far to near. Use `'mask'` for leaves and fences, `'blend'` for glass panes and fading objects, and `'additive'` with `unlit: true` for fire and sparks.

## Textures and their placement

Textures go in `SceneContent.textures`. A material points to them by index. Each texture names its `usage`, which decides how it is read:

```ts
const content = {
  meshes: [wall],
  textures: [
    { usage: 'baseColor', image: bricksBitmap },
    { usage: 'normal', image: bricksNormalBitmap },
  ],
  materials: [{ name: 'bricks', baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [4, 2, 0, 0] }],
};
```

| Slot | Usage | Read as |
| --- | --- | --- |
| `baseColorTexture` | `'baseColor'` | sRGB colour, with coverage in alpha |
| `normalTexture` | `'normal'` | Linear. Red and green hold the tangent-space normal, green up |
| `ormTexture` | `'orm'` | Linear. Red is occlusion, green roughness, blue metallic |
| `emissiveTexture` | `'emissive'` | sRGB colour |

A texture's `image` is an `ImageBitmap`, a canvas, an `ImageData` or raw pixels (`{ width, height, data }`). It can also be encoded bytes with their MIME type (`bytes`, `mime`), or compressed levels. The engine makes a full mip chain for an image unless the texture says `mipmaps: false`; compressed levels are used as given. [Procedural textures](procedural-textures.md) shows how to make one in code.

Placement:

- `uvScaleOffset: [scaleU, scaleV, offsetU, offsetV]` tiles and shifts all of a material's textures. It costs nothing per frame.
- `normalUv`, `ormUv` and `emissiveUv` place one texture relative to the others, as `[a, b, c, d, tx, ty]`.
- `wrap: 'clamp'` stops textures repeating, and `sampler` sets each axis and filter on its own. One sampler serves all of a material's textures.
- `animatedUv` lists the textures `scene.setTextureTransform` may move while the scene runs: flowing water, a scrolling sign. See [animating a material](materials-and-textures.md#animating-a-material).
- `scene.setUvTransform` moves the textures of one instance only.

## Glass, specular and the other options

These options are part of the stock material. Each draws on WebGPU and WebGL 2.

- `glass` makes a lit material let light through. `transmissionFactor` (0 to 1) is how much. `thicknessFactor`, `attenuationColor` and `attenuationDistance` make it a coloured volume, `dispersion` splits colours, and `roughnessFactor` blurs what is seen through it when `ior` is above 1. See the [glass options](../reference/api/content-and-geometry.md#material-defaults).
- `ior` is the index of refraction, default 1.5. It sets how strongly a non-metal reflects.
- `specular` changes the strength (`factor`) and colour (`colorFactor`) of a non-metal's reflection, with optional textures. Metals keep theirs.
- `clearcoat` adds a clear layer over the material, with its own roughness and normal map. A material cannot have both `clearcoat` and `glass`.
- Vertex colours from the mesh multiply the base colour and alpha.

## Going further

The stock material covers physically based surfaces. For other looks there are three ways, from the smallest change to the largest.

### Hooks: change the stock material

A hook is a short WGSL function the engine adds to its own shader for the materials that name it. The material keeps its lighting, shadows, instancing and batching. A hook can move vertices (`vertex`), change the surface before lighting (`surface`), or replace how each light lights it (`light`).

```ts
const bands = {
  name: 'bands',
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
    var o = s;
    o.base = s.base * select(0.4, 1.0, fract(s.world.y * 4.0) > 0.5);
    return o;
  }`,
};
const scene = await engine.createScene({ ...content, materials: [{ name: 'wall', hook: 'bands' }] }, { hooks: [bands] });
```

Hooks draw the same on WebGPU and WebGL 2. The engine translates them to GLSL for WebGL 2, so they must keep to a portable part of WGSL; `createScene` names the line and column of anything outside it. A hook cannot go on an additive or glass material, or on a mesh with morph targets or a second UV set. See [portable shader hooks](../reference/api/engine-and-scene.md#portable-shader-hooks).

### Ready-made looks: `zorzajs/materials`

`zorzajs/materials` has three looks built as hooks: `matcap` (the colour from one image of a lit sphere), `toon` (flat tones per light, with an optional hard highlight and rim) and `rim` (a glow at the silhouette).

```ts
import { toon } from 'zorzajs/materials';

const scene = await engine.createScene({
  ...content,
  materials: [{ name: 'hero', baseColorFactor: [0.9, 0.4, 0.2, 1], hook: 'toon', hookParams: { fill: [0.1, 0.1, 0.15] } }],
}, { hooks: [toon({ bands: 3 })] });
```

Being hooks, they draw the same on WebGPU and WebGL 2, with the same limits. The entry is experimental. See the [material looks reference](../reference/api/materials.md).

### Custom definitions: your own program

A definition replaces the material's shader with your own vertex and fragment programs. It keeps the engine's instancing, batching, draw order, culling and fog, and `shade` lights a surface you describe with the engine's lights, shadows and environment.

```ts
const flat = {
  name: 'flat', maxDisplacement: 0, compat: 'omit',
  params: { color: 'vec3f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let world = toWorld(v.position);
    return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    return vec4f(shade(f, MaterialSurface(f.params.color, f.normal, 0.5, 0.0, 1.0, vec3f(0.0))), 1.0);
  }`,
};
const scene = await engine.createScene({ ...content, materials: [{ name: 'pillar', shader: 'flat', hookParams: { color: [1, 0.6, 0.2] } }] }, { shaders: [flat] });
```

Custom definitions run on WebGPU only. On WebGL 2 the engine draws `compat` instead: the name of a hook that stands in for the definition, or `'omit'`, which draws nothing there. A material with a definition takes its blending and culling from the definition. It takes no stock textures, no `unlit`, and none of `specular`, `glass` or `clearcoat`; its textures come through `hookTextures`. See [custom material definitions](../reference/api/engine-and-scene.md#custom-material-definitions).

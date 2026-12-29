# Material looks

> [!WARNING]
> `zorzajs/materials` is experimental in 0.7.2. Its names and options may change in a later minor release.

Import `matcap`, `toon` and `rim` from `zorzajs/materials` (`src/materials/index.ts`). Each returns a [shader hook](shaders-and-hooks.md#portable-shader-hooks) description (`HookDesc`). A scene registers it in `SceneOptions.hooks`, and a material names it in `MaterialDesc.hook`:

```ts
import { toon } from 'zorzajs/materials';

const scene = await engine.createScene({
  ...content,
  materials: [{ name: 'hero', color: [0.9, 0.4, 0.2], hook: 'toon', hookParams: { fill: [0.1, 0.1, 0.15] } }],
}, { hooks: [toon({ bands: 3 })] });
```

The looks use only the surface and light functions of the hooks' portable subset. They draw the same on WebGPU and WebGL 2. Nothing of them is in the engine's own shaders: a scene that registers none pays nothing for them.

What a function's options set is fixed in the hook's code. What a material varies is a hook parameter: `MaterialDesc.hookParams` gives it, and `scene.materials[material].params[name] = value` changes it. An unset parameter is 0, and every parameter here adds nothing at 0. Materials that differ only in their parameters share pipelines and draws. The material's base color (factor, texture, vertex colour and instance tint) colors each look.

The `name` option renames the hook, so one scene can register two versions with different options: `toon({ name: 'toon2', bands: 2 })`. Hook names stay registered for the engine's life, and a later scene may register a name again only with the same options.

## Exports

| Export | Signature | Meaning |
| --- | --- | --- |
| `matcap` | `(options?: MatcapOptions) => HookDesc` | The color comes from one image, read at the normal as the camera sees it |
| `toon` | `(options?: ToonOptions) => HookDesc` | Each light lights the surface in flat tones, with an optional hard highlight and rim |
| `rim` | `(options?: RimOptions) => HookDesc` | A glow at the silhouette, over the material's own lighting |
| `MatcapOptions`, `ToonOptions`, `RimOptions` | interfaces | Their options (below) |

Every option is checked when the function runs: a value out of range throws an `EngineError` that names the look, the option and the value.

## `matcap`

The color is the base color times one texture, given as the material's `hookTextures.matcap`. The texture is a picture of a lit sphere. It holds the whole look, so use the hook on an unlit material:

```ts
import type { SceneContent } from 'zorzajs';
import { matcap } from 'zorzajs/materials';

const content: SceneContent = {
  meshes,
  textures: [{ usage: 'color', image: clayBitmap }],
  materials: [{ name: 'clay', unlit: true, wrap: 'clamp', hook: 'matcap', hookTextures: { matcap: 0 } }],
};
const scene = await engine.createScene(content, { hooks: [matcap()] });
```

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | `'matcap'` | The hook's name |
| `castShadows` | `true` | Whether its meshes cast shadows |

- The texture is read at `0.5 + 0.495 × (N·across, −N·up)`. `across` and `up` make a frame square to the direction from the surface to the eye, built from the camera's up axis. At the center of the view that is the normal's view-space x and y. Elsewhere it is the usual perspective-corrected matcap: a sphere reads the same texels wherever it is on the screen. The texture's top row is up.
- A lit material can name it too, but the scene's lights then add to an image that already shows light. An unlit material draws no emissive light.
- `wrap: 'clamp'` keeps texels from the opposite edge out of the outline. The texture takes the material's sampler, like the material's own textures.
- The image is read as its usage reads it: a `baseColor` texture is sRGB, so a painted matcap draws as painted.

## `toon`

Each light reaching the surface lights it in `bands` flat tones instead of a smooth falloff. A sphere under one directional light shows exactly `bands` tones, from the side facing the light to the side facing away.

```ts
import { toon } from 'zorzajs/materials';

const look = toon({ bands: 4 });
const material = { name: 'hero', color: [0.9, 0.4, 0.2], hook: 'toon', hookParams: { fill: [0.08, 0.08, 0.12], rim: 0.4 } };
```

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | `'toon'` | The hook's name |
| `bands` | `3` | Tones per light, a whole number from 2 to 16 |
| `rimWidth` | `0.3` | Where the rim lies: where N·V is at most this, in (0, 1] |
| `highlightSize` | `0.02` | Where the highlight lies: where N·H is at least 1 − this, in (0, 1] |
| `castShadows` | `true` | Whether its meshes cast shadows |

| Parameter | Type | Meaning |
| --- | --- | --- |
| `fill` | `vec3f` | Light under every tone, times the base color: the color of the darkest tone. 0 is black |
| `rim` | `f32` | A hard bright edge where N·V is at most `rimWidth`, times the light |
| `highlight` | `f32` | A hard highlight where N·H is at least 1 − `highlightSize`, times the light |

- For each light, x = N·L × the light's shadow is cut into `bands` equal steps. Step k (counting from 0) adds k / (bands − 1) × the base color × the light / π. The darkest step adds nothing, and the top step adds the base color × the light / π.
- Shadow counts as facing away: a surface fully in a light's shadow takes that light's darkest tone. The mesh casts shadows unless `castShadows` is false.
- A point or spot light still gets weaker with distance, and a spot light towards the edge of its cone. Within each tone its light changes smoothly, so the tones are not flat under such a light.
- Several lights each add their own banded term. Where two lights overlap you see the sum, so more than `bands` levels.
- The rim and the highlight need the light, as the tones above the darkest do. They do not appear in shadow, in the darkest tone, or with no light.
- The look replaces the scene's environment, ambient and lightmap light with `fill`: it sets the surface's occlusion to 0. An occlusion (ORM red) texture therefore does nothing on it. The material's metallic and roughness values do not change the look either.
- A normal map still bends the normal, and the tones follow it. Emissive light and the alpha modes `'opaque'`, `'mask'` and `'blend'` work as on any material.
- The light function needs lights: `createScene` refuses a `toon` material that is also `unlit`.

## `rim`

A glow at the silhouette, over the material's own lighting. It adds `color` × (1 − N·V)^`power` to the material's emissive light, where N·V is the cosine between the normal and the direction to the eye.

```ts
import { rim } from 'zorzajs/materials';

const look = rim({ power: 2 });
const material = { name: 'ghost', color: [0.2, 0.3, 0.4], hook: 'rim', hookParams: { color: [0.4, 0.8, 1.6] } };
```

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | `'rim'` | The hook's name |
| `power` | `3` | How fast the glow falls off from the edge, from 0.5 to 16. Higher is thinner |
| `castShadows` | `true` | Whether its meshes cast shadows |

| Parameter | Type | Meaning |
| --- | --- | --- |
| `color` | `vec3f` | The glow's color at the very edge, linear RGB, may exceed 1. 0 is no glow |

- The glow is emissive light: bloom picks it up, and shadows and lights do not change it.
- An unlit material draws no emissive light, so `rim` does nothing on an unlit material.

## What the hooks share

The looks are ordinary hooks, so the rules for [portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) apply: a hooked material draws with pipelines of its own, compiled while the scene loads, and `createScene` refuses a hook on a glass material, or on a mesh with morph targets. A material names one hook, so two looks do not combine on one material.

The check page `examples/material-presets-check` draws each look on both backends and compares every pixel with these definitions.

## Interior lighting

These helpers from `zorzajs/materials` run on both renderers. The [interior checks](../../../examples/cluster-gi-check/main.ts) show the complete setup.

- `planarReflection()` projects a view texture onto a mirror. Call `reflectCamera(camera, mirror, [nx, ny, nz, d])` with a separate camera for the plane `n·x + d = 0`. Update that camera's matrices for the target size. Call `reflectionProjection(material.params, mirror.viewProj)`. Render the reflected view into the mirror's `colorTexture` before the main view. Use visibility masks to exclude the mirror and objects behind it.
- `localReflection()` samples a linear equirectangular texture named `localRadiance`. Set `boxMin` to the lower XYZ corner and intensity, `boxMax` to the upper XYZ corner and maximum mip, and `capture` to the probe position and edge fade in world units. The hook corrects parallax inside the box. Roughness selects the mip.

  The probe adds to environment specular light. Reduce `scene.envIntensity` or the probe gain if both contain the same reflection. Longitude is arbitrary at the poles. Use constant rows there and match the left and right edges of the panorama.
- `wetSurface()` shapes the normal and roughness of tiled walls and floors. Set `tile` to repetitions in U and V, bevel width in cells and slope. Set `water` to the waterline, height of the damp band, wetness from zero to one and caustic gain. The animated caustics approximate two crossing wave families. Set gain to zero to disable them.
- `contactLighting()` is a depth-reading `SceneOptions.screen` hook. Set `screenParams.contact` to pixel radius, world-space cutoff, obscurance and incoming colour gain. Start with `[8, 0.3, 0.8, 0.4]`. It takes eight taps from the current HDR view. Objects outside the view need a separate source of indirect light. Water already occupies this screen hook slot.

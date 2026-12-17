# Fog

Fog fades surfaces toward a color with distance from the camera. It is exponential squared fog, as in three.js `FogExp2` and Babylon.js `FOGMODE_EXP2`.

```ts
const scene = await engine.createScene(content, {
  fog: { color: [0.43, 0.51, 0.61], density: 0.0125 }, // linear RGB, density in 1/m
});
scene.clearColor.set(scene.fog!.color); // match the background where nothing draws

// Per frame, zero allocations:
scene.fog!.density = 0.02 + 0.01 * Math.sin(time * 0.1);
scene.fog!.color[0] = 0.5;
```

Pass `fog` in `SceneOptions` so that `createScene` compiles the fog variants of the pipelines. After that, write `scene.fog.density` and the components of `scene.fog.color` at any time; the next frame applies them. A scene built without `fog` pays nothing for it.

## Fog options

<!-- members: zorzajs FogDesc -->
| `SceneOptions.fog` field | Default | Range and effect |
| --- | --- | --- |
| `space` | `'hdr'` | `'hdr'` mixes fog in linear light before tone mapping. `'srgb'` mixes it in display RGB, after tone mapping, as three.js `WebGLRenderer` does |
| `color` | the default clear color | Three numbers. In `'hdr'`, linear RGB, each 0 or more. In `'srgb'`, display sRGB, each 0 to 1 |
| `density` | `0` | Per metre, 0 or more. `0` draws no fog |

The default color is the engine's default clear color, (0.012, 0.010, 0.009) in linear RGB. In `'srgb'` the engine converts it to display RGB with the `'neutral'` tone mapper at exposure 1. The space is fixed when the scene is built; `scene.fog.space` reads it.

A bad value throws `EngineError` with the field's name, for example `SceneOptions.fog.density must be a finite number ≥ 0`. A `space` other than the two throws `SceneOptions.fog.space must be 'hdr' or 'srgb'`.

## Fade fog in for weather

Without `SceneOptions.fog`, `scene.fog` is `null`, and fog cannot be turned on later: that would compile more pipelines. For a level that only sometimes has fog, build the scene with `fog: { density: 0 }` and raise the density when the weather turns:

```ts
const target = 0.02; // 1/m: about 90 % fogged at 76 m
// In your update(dt), dt in seconds: reach the target in about 4 s.
scene.fog!.density = Math.min(target, scene.fog!.density + 0.005 * dt);
```

## Picking a density

A point at view depth `d` metres is fogged by the fraction `f = 1 - exp(-(density * d)²)`. To reach a fraction `f` at distance `d`, use `density = sqrt(-ln(1 - f)) / d`:

| Target visibility | Formula | Example (`d = 100 m`) |
| --- | --- | --- |
| 50% fogged at `d` | `0.833 / d` | `0.00833` |
| 90% fogged at `d` | `1.517 / d` | `0.01517` |
| 98% fogged at `d` (visual horizon) | `1.978 / d` | `0.01978` |

Distance `d` is depth along the camera's view axis, as in three.js `FogExp2`.

## Keep the sky out of the fog

Set `MaterialDesc.fog: false` on the material of a sky dome or backdrop. Paint its horizon in the fog color, so the ground meets it without a seam.

The clear color is never fogged. In `'hdr'` fog, copy `scene.fog.color` into `scene.clearColor`, as the first example does.

## Transparent and additive materials

Blended materials (`'blend'`) mix toward the fog color before premultiplication, so distant glass fades like an opaque wall. Additive materials (`'additive'`) scale by `(1 - f)` instead, so distant fire and sparks fade out instead of turning into fog-colored discs.

## Match three.js fog

Three.js mixes fog in one of two orders, depending on the renderer. Pick the Zorza fog space that matches yours:

- `WebGLRenderer` mixes fog after tone mapping. `space: 'srgb'` does the same and matches it at every distance. It turns off bloom, auto exposure, volumes and `post.directOutput`. It throws for view targets, grade hooks and shader materials.
- `WebGPURenderer` and Babylon.js mix fog before tone mapping, as the default `'hdr'` does; it keeps bloom.

A scene cannot have both bloom and fog that matches `WebGLRenderer` at every distance.

### Match `WebGLRenderer` with `'srgb'` fog

Build the scene with `space: 'srgb'` and give the color in display sRGB, each channel 0 to 1:

```ts
import { sceneColorForDisplay } from 'zorzajs';

const fogColor = [0xa0 / 255, 0xb8 / 255, 0xd0 / 255]; // three.js color 0xa0b8d0
const scene = await engine.createScene(content, {
  fog: { space: 'srgb', color: fogColor, density: 0.01 },
});
// scene.clearColor stays linear: convert the display color for it.
sceneColorForDisplay(scene.clearColor, fogColor, engine.post.toneMapper, scene.exposure);
```

A scene with `'srgb'` fog draws without these:

- bloom and auto exposure, which the engine skips;
- volumes (`SceneOptions.volumes`), which do not draw;
- drawing straight into the canvas (`post.directOutput`).

These throw `EngineError` in such a scene:

- the scene itself, on WebGL 2 without `EXT_color_buffer_float`;
- camera views that draw into a view target;
- a screen hook with a `grade` function;
- a material with a `shader` definition.

### Match `WebGPURenderer` with `'hdr'` fog

`THREE.Color` stores a hex color as linear RGB, and `WebGPURenderer` mixes that color before tone mapping. Pass the same linear color, and set the tone mapper and exposure as in the table below:

```ts
engine.post.toneMapper = 'aces';
// sRGB to linear, as THREE.Color.setHex converts it.
const lin = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const hex = 0xa0b8d0;
const fogColor = [lin((hex >> 16 & 255) / 255), lin((hex >> 8 & 255) / 255), lin((hex & 255) / 255)];

const scene = await engine.createScene(content, { fog: { color: fogColor, density: 0.01 } });
scene.exposure = 1 / 0.6; // three.js toneMappingExposure 1
```

The order and the inputs are the same, so the fog matches at every distance. Only the two ACES fits differ, by at most 1.88/255 per display channel. That figure compares three.js 0.187's `ACESFilmicToneMapping` shader with Zorza's `'aces'` over 1,206 colors from 0.01 to 16, at four `toneMappingExposure` values from 0.5 to 2, run in Node on h3.

### Keep bloom and the `WebGLRenderer` colors

Keep the default `'hdr'` fog and convert the three.js color with `sceneColorForDisplay`. The fully fogged distance and the sky then show the color as `WebGLRenderer` draws it, exactly while bloom, the color LUT, vignette and grain are off. This example ports a three.js scene with `ACESFilmicToneMapping` at `toneMappingExposure` 1:

```ts
import { sceneColorForDisplay } from 'zorzajs';

engine.post.toneMapper = 'aces';
const exposure = 1 / 0.6; // three.js toneMappingExposure 1
const hex = 0xa0b8d0;
const srgb = [(hex >> 16 & 255) / 255, (hex >> 8 & 255) / 255, (hex & 255) / 255];
const fogColor = sceneColorForDisplay(
  new Float64Array(3),
  srgb,
  engine.post.toneMapper,
  exposure,
);

const scene = await engine.createScene(content, { fog: { color: fogColor, density: 0.01 } });
scene.exposure = exposure;
scene.clearColor.set(fogColor);
```

Pass the same `exposure` to `sceneColorForDisplay` and to `scene.exposure`. Zorza then mixes fog in linear light, before exposure and tone mapping. Mid-distances look lighter than in `WebGLRenderer`. No single density fixes that, because the difference depends on the distance and the color; for an exact match, use `'srgb'`.

| three.js or Babylon.js | Zorza |
| --- | --- |
| `ACESFilmicToneMapping` at `toneMappingExposure` `e` | `toneMapper = 'aces'`, `scene.exposure = e / 0.6` |
| `NeutralToneMapping` at `toneMappingExposure` `e` | `toneMapper = 'neutral'`, `scene.exposure = e` |
| Babylon.js `FOGMODE_EXP2` density `ρ` | `density = 1.483 * ρ` |

Babylon.js raises visibility to the power `2.2`, which gives the factor 1.483.

## More

- Layered ground fog, volumetric clouds, moving weather fronts and smoke boxes: [Water, atmosphere, and volumetric media](water-and-atmosphere.md#shared-atmosphere-and-weather).
- How the shader computes fog: [Fog and particles internals](../architecture/fog-and-particles.md).
- `SceneOptions.fog`: [Scene options](../reference/api/scene-options.md). `sceneColorForDisplay`: [Post-processing API](../reference/api/post-processing.md#scenecolorfordisplay).
- Interactive scenes on [zorzajs.vercel.app/examples](https://zorzajs.vercel.app/examples/), and the [Playground](https://zorzajs.vercel.app/playground/).

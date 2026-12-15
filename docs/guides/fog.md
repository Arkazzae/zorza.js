# Fog

Zorza supports exponential squared distance fog (`f = 1 - exp(-(density * d)²)`), matching three.js's `FogExp2` and Babylon.js's `FOGMODE_EXP2`.

## Turning fog on

Pass `fog` in `SceneOptions` so `createScene` compiles the fog pipeline variants ahead of time. Once the scene is built, you can change `scene.fog` every frame with zero allocations:

```ts
const scene = await engine.createScene(content, {
  fog: { color: [0.43, 0.51, 0.61], density: 0.0125 }, // linear RGB, density in 1/m
});
scene.clearColor.set(scene.fog!.color); // match the background where nothing draws

// Per frame, zero allocations:
scene.fog!.density = 0.02 + 0.01 * Math.sin(time * 0.1);
scene.fog!.color[0] = 0.5;
```

> [!TIP]
> Without `SceneOptions.fog`, `scene.fog` is `null` and you can't turn fog on mid-game (that would require compiling new pipelines). If a level only needs fog occasionally, pass `fog: { density: 0 }` at scene build and raise `scene.fog.density` when weather rolls in.

`FogDesc.color` defaults to the clear color `(0.012, 0.010, 0.009)` in linear HDR RGB, and `density` defaults to `0`.

## Picking a density

To hit a fog fraction `f` at distance `d` (meters), use `density = sqrt(-ln(1 - f)) / d`:

| Target visibility | Formula | Example (`d = 100 m`) |
| --- | --- | --- |
| 50% fogged at `d` | `0.833 / d` | `0.00833` |
| 90% fogged at `d` | `1.517 / d` | `0.01517` |
| 98% fogged at `d` (visual horizon) | `1.978 / d` | `0.01978` |

## Distance, sky opt-out, and translucency

Distance `d` is camera view-axis depth (the same measure as three.js `FogExp2`), read straight from fragment depth without an extra interpolant.

To keep a sky dome or backdrop out of the fog, set `MaterialDesc.fog: false` on its material and paint its horizon in the fog color so the ground meets it cleanly. The clear color is never fogged, so copy `scene.fog.color` into `scene.clearColor`.

Blended materials (`'blend'`) mix toward the fog color before premultiplication so distant glass fades like an opaque wall. Additive materials (`'additive'`) scale by `(1 - f)` instead, so distant fire and sparks fade out rather than turning into fog-colored discs.

## Tone mapping and porting colors

Zorza mixes fog in **linear HDR** before exposure and tone mapping (like three.js `WebGPURenderer` and Babylon.js). Three.js `WebGLRenderer` mixes fog after tone mapping in display sRGB.

If you're porting a horizon hex color from `WebGLRenderer`, invert the display curve with `sceneColorForDisplay`:

```ts
import { sceneColorForDisplay } from 'zorzajs';

const exposure = 1;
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

Three.js `ACESFilmicToneMapping` matches Zorza `'aces'` at `scene.exposure = toneMappingExposure / 0.6`, and `NeutralToneMapping` matches `'neutral'`. Because `WebGLRenderer` blends in sRGB while Zorza blends in linear light, dark objects at mid-range look slightly brighter here; dialing density down a notch brings mid-distances closer. Porting from Babylon.js is simpler: Babylon raises visibility to `2.2`, so a Babylon density `ρ` equals `1.483 * ρ` in Zorza.

Scenes without `SceneOptions.fog` pay zero cost; fogged scenes add one `exp()` per fogged fragment and 16 bytes to the frame uniform. Try interactive 3D scenes on [zorzajs.vercel.app/examples](https://zorzajs.vercel.app/examples/) or experiment in the [Playground](https://zorzajs.vercel.app/playground/).

For layered ground fog, volumetric clouds, moving weather fronts, or localized smoke boxes, see [Water, atmosphere, and volumetric media](water-and-atmosphere.md#shared-atmosphere-and-weather).

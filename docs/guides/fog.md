# Fog

Exponential squared distance fog (`f = 1 - exp(-(density * d)²)`), density tuning, sky opt-out, and color conversion from three.js or Babylon.js.

## Enabling fog

Pass `fog` in `SceneOptions` so `createScene` compiles the fog pipeline variants up front. Afterwards, mutate `scene.fog` at any time with zero allocations:

```ts
const scene = await engine.createScene(content, {
  fog: { color: [0.43, 0.51, 0.61], density: 0.0125 }, // linear RGB, density in 1/m
});
scene.clearColor.set(scene.fog!.color); // match background where nothing draws

// Per frame, zero allocations:
scene.fog!.density = 0.02 + 0.01 * Math.sin(time * 0.1);
scene.fog!.color[0] = 0.5;
```

- `FogDesc.color` defaults to the clear color `(0.012, 0.010, 0.009)` in linear HDR RGB.
- `FogDesc.density` defaults to `0` (per meter).
- Without `SceneOptions.fog`, `scene.fog` is `null` and fog cannot be enabled later (to avoid runtime shader compilation). If a level uses fog intermittently, pass `fog: { density: 0 }` at scene build and raise `density` when needed.

## Choosing a density

Use `density = sqrt(-ln(1 - f)) / d` to hit target fog share `f` at distance `d` (meters):

| Target visibility | Formula | Example (`d = 100 m`) |
| --- | --- | --- |
| 50% fogged at `d` | `0.833 / d` | `0.00833` |
| 90% fogged at `d` | `1.517 / d` | `0.01517` |
| 98% fogged at `d` (visual horizon) | `1.978 / d` | `0.01978` |

## Distance and sky opt-out

- **View depth:** `d` is camera view-axis depth (matching three.js `FogExp2`), read directly from fragment depth at no extra interpolant cost.
- **Sky domes:** Set `MaterialDesc.fog: false` on sky domes or distant backdrops so they skip fog. Paint the dome's horizon in the fog color so the ground blends into it without a visible edge.
- **Clear color:** Never fogged; set `scene.clearColor.set(scene.fog!.color)`.
- **Translucent surfaces:** `'blend'` materials fade toward the fog color before premultiplication. `'additive'` materials scale by `(1 - f)` so distant fire and sparks fade out instead of turning into fog-colored discs.

## Tone mapping and porting from three.js / Babylon.js

Zorza mixes fog in **linear HDR** before exposure and tone mapping (matching three.js `WebGPURenderer` and Babylon.js). Three.js `WebGLRenderer` mixes fog *after* tone mapping in display sRGB.

To match a `WebGLRenderer` horizon color in Zorza, invert the display color with `sceneColorForDisplay`:

```ts
import { sceneColorForDisplay } from 'zorzajs';

const hex = 0xa0b8d0;
const srgb = [(hex >> 16 & 255) / 255, (hex >> 8 & 255) / 255, (hex & 255) / 255];
const fogColor = sceneColorForDisplay(
  new Float64Array(3),
  srgb,
  engine.post.toneMapper,
  scene.exposure,
);

const scene = await engine.createScene(content, { fog: { color: fogColor, density: 0.01 } });
scene.clearColor.set(fogColor);
```

- **Three.js ACES note:** `ACESFilmicToneMapping` matches Zorza `'aces'` when `scene.exposure = toneMappingExposure / 0.6`. `NeutralToneMapping` matches `'neutral'`.
- **Mid-distance difference:** Because `WebGLRenderer` mixes in sRGB while Zorza mixes in linear light, dark objects at mid-range look slightly brighter in Zorza; lowering density slightly brings mid-distances closer.
- **Babylon.js:** Babylon raises visibility `exp(-(ρd)²)` to the power `2.2`, so a Babylon density `ρ` corresponds to `1.483 * ρ` in Zorza.

## Cost and viewer

Scenes without `SceneOptions.fog` pay zero cost. Fogged scenes add one `exp()` per fogged fragment and 16 bytes to the frame uniform.

Try `examples/viewer/index.html?scene=fog` (or add `&fog=1&fogdensity=0.03&fogcolor=0.35,0.38,0.42` to any scene).

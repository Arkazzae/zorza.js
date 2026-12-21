# Water, atmosphere, and volumetric media

> [!WARNING]
> `createWater`, `createAtmosphere`, and `SceneOptions.volumes` are experimental. Their options, defaults, and visuals may change in a minor release.

Zorza.js provides three opt-in ways to draw environmental effects that interact with scene depth: screen-space water over an opaque bed, a shared weather/cloud atmosphere, and custom 3D volumetric density boxes. Scenes that don't enable them allocate no extra targets and run no extra passes.

## Water over an opaque bed

`createWater` makes water over an opaque bed and returns at once; its shader loads with the scene. Give it to `engine.createScene` beside `meshes`. Supply the riverbed, banks and underwater obstacles as ordinary opaque geometry.

```ts
import { createWater } from 'zorzajs';

const river = createWater({
  bounds: [-3, -18, 3, 10], // [minX, minZ, maxX, maxZ] in world units
  height: 0.4,
  reach: 18,
  absorption: [0.58, 0.16, 0.09], // absorption of red, green and blue per metre
  sky: '#9ab8db',                 // colour reflected where a ray finds no surface
  foam: 0.12,                     // depth over which shore foam fades (0 turns it off)
  waves: 0.035,                   // tilt of the waves (0 gives a flat mirror)
});

const scene = await engine.createScene({ meshes, materials, statics, water: river });
```

### Change the water while the game runs

Write any field of the `Water`; the next frame draws it.

```ts
river.height = 0.4 + 0.05 * Math.sin(time); // the tide
river.refraction = 0.3;                     // bend the bed less
river.reflectance = 0.1;                    // mirror more of the sky and the banks
```

The fields, their ranges and defaults are in the [water reference](../reference/api/shaders-and-hooks.md#water-over-an-opaque-bed). `refraction` (default 0.65) moves the bed seen through the surface towards where the bent ray meets it, and `reflectance` (default 0.0204, air to water) is the share of light reflected when you look straight down.

### How it behaves and its limits

- **Beside other screen effects.** From 0.9.0 water works with a [list of screen passes](../reference/api/shaders-and-hooks.md#screen-pass-lists), or one hook that reads depth such as `contactLighting()`. It runs after them, in scene-linear color before temporal resolve, depth of field, and bloom.
- **Cheaper water.** `reflections: false` reflects the sky color alone and skips the screen search.
- **Screen-space reflections.** Reflected rays march against resolved opaque depth up to `reach` metres and fade to `sky` at screen edges or misses. For reflections of objects outside the main camera view, render a separate [view target](views-portals-and-temporal.md#portals-and-view-targets).
- **Ordering with transparency.** Blended surfaces, particles, and volumes draw before the water hook, so the water refracts and tints them as if they lay at the bed depth behind them.
- **No water depth write.** Depth of field blurs the water surface using the depth of the bed underneath.
- **Single horizontal plane.** The shader assumes a camera looking down onto a horizontal water surface; it does not handle underwater cameras or curved waterfall sheets.

## Depth in custom screen hooks

`createWater` is built on depth-reading screen hooks. You can write your own by setting `depth: true` on `ScreenHookDesc`.

When `depth: true` is set, the hook runs at render size right after the forward pass and before TAA, depth of field, bloom, and tone mapping:

- `grade` receives scene-linear radiance.
- `distort` remaps the UV sampled from the scene color copy.
- `display` cannot be declared (display colour does not exist yet at this stage).

Three WGSL helpers become available inside the hook:

| Helper | Purpose |
| --- | --- |
| `sceneDepthAt(uv: vec2f) -> f32` | Nearest reverse-Z depth texel (`1` at near plane, `0` at clear). Top-left UV. |
| `sceneWorldAt(uv: vec2f, depth: f32) -> vec3f` | Unprojects to world space with the active view's inverse view-projection. Check `depth > 0.0` first. |
| `sceneProject(world: vec3f) -> vec4f` | Projects world coordinates; reject `w <= 0`, then divide `xyz / w` for top-left UV and reverse-Z. |

See [Depth in a screen hook](../reference/api/shaders-and-hooks.md#depth-in-a-screen-hook) for MSAA and target-allocation details.

## Shared atmosphere and weather

`createAtmosphere` drives a single world-aligned volumetric density box that combines ground fog, a cloud layer, moving fronts, a sun directional light, and an optional lightning flash.

```ts
import { createAtmosphere } from 'zorzajs';

const weather = createAtmosphere({
  position: [0, 40, 0],
  halfSize: [100, 50, 100],
  size: { width: 48, height: 32, depth: 48 },
  medium: { scattering: [1, 0.98, 0.95], extinction: 0.06, anisotropy: 0.3 },
  cloudBase: 22,
  cloudTop: 80,
  fog: 0.06,
  detailSize: 36,
  coverage: 0.12,
  wind: [1.5, 0],
  fronts: [
    { center: [-50, 0], radius: 65, velocity: [2, 0], coverage: 0.8 },
  ],
  sun: { kind: 'directional', direction: [0.4, -1, 0], intensity: 4, castShadows: true },
  flash: {
    start: 25,
    duration: 0.3,
    velocity: [8, 0, 0],
    light: { kind: 'point', position: [18, 40, 0], range: 25, intensity: 600 },
  },
  budget: true, // cap per-frame CPU regeneration to 12,288 cells
});

const scene = await engine.createScene(
  { ...content, lights: [...weather.lights, ...(content.lights ?? [])] },
  { volumes: [weather.volume] },
);

// Call before engine.frame(), passing absolute time in seconds:
weather.update(seconds, scene);
```

### Practical notes

- **Keep `weather.lights` first.** The volume pass lights scattering from the first directional light and drives the optional flash in the supplied point light slot.
- **Bound CPU work with `budget: true`.** Without `budget`, every time change regenerates the entire 3D grid on the CPU. With `budget: true` (or an explicit cell count), work is spread across frames into a staging buffer and published atomically when complete (`weather.fieldTime` and `weather.pendingCells` report progress).
- **CPU queries.** Use `weather.coverageAt(x, z)`, `weather.densityAt(x, y, z)`, and `weather.transmittance(from, to)` for gameplay logic such as visibility or weather audio.

## Custom volumetric density boxes

For localized smoke, mist, or light shafts, declare oriented boxes directly in `SceneOptions.volumes` and update their R8 texels at runtime:

```ts
const scene = await engine.createScene(content, {
  volumes: [{
    position: [0, 3, 0],
    halfSize: [8, 3, 8],
    size: { width: 32, height: 16, depth: 32 },
    medium: { scattering: [0.9, 0.92, 0.95], extinction: 0.12, anisotropy: 0.4 },
    receiveShadows: true,
    localLights: true,
    localLightSteps: 24,
  }],
});

// Replace the whole grid or a sub-box:
scene.volumes[0].write(fullDensityUint8Array);
scene.volumes[0].write(patchBytes, { x: 0, y: 0, z: 0, width: 8, height: 8, depth: 8 });
scene.volumes[0].set({ position: [2, 3, 0] });
scene.volumes[0].medium = { scattering: [0.9, 0.92, 0.95], extinction: 0.08 };
```

Check `scene.volumeCaps` after `createScene` to see whether the active backend and tier support HDR volume compositing, directional shadow maps, glass transport (`glass: true`), and transparent-surface fading (`volumeFade: true` on materials or particles).

See the [Volumetric media API](../reference/api/volumes-and-atmosphere.md#volumetric-media) and [Shared atmosphere API](../reference/api/volumes-and-atmosphere.md#shared-atmosphere) for every option and limit.

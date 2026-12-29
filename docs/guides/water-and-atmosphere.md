# Water, atmosphere, and volumetric media

> [!WARNING]
> `zorzajs/water`, `createAtmosphere`, and `SceneOptions.volumes` are experimental. Their options, defaults, and visuals may change in a minor release.

Zorza.js provides three opt-in ways to draw environmental effects that interact with scene depth: screen-space water over an opaque bed, a shared weather/cloud atmosphere, and custom 3D volumetric density boxes. Scenes that don't enable them allocate no extra targets and run no extra passes.

## Water over an opaque bed

`createWaters` from `zorzajs/water` puts flat waters into a scene: rectangles or polygons, each at its height. Supply the riverbed, banks and underwater obstacles as ordinary opaque geometry. It compiles, so await it while loading.

```ts
import { createWaters } from 'zorzajs/water';

const scene = await engine.createScene({ meshes, materials, statics });
const waters = await createWaters(scene, [{
  bounds: [-3, -18, 3, 10], // [minX, minZ, maxX, maxZ] in world units
  height: 0.4,
  reach: 18,
  absorption: [0.58, 0.16, 0.09], // absorption of red, green and blue per metre
  foam: 0.12,                     // depth over which shore foam fades (0 turns it off)
  waves: 0.035,                   // tilt of the waves (0 gives a flat mirror)
}]);
const river = waters.list[0];
```

### Change the water while the game runs

Write any field of a water; the next frame draws it.

```ts
river.height = 0.4 + 0.05 * Math.sin(time); // the tide
river.refraction = 0.3;                     // bend the bed less
river.reflectance = 0.1;                    // mirror more of the surroundings
river.ripple(1, -4);                        // a ring where a drop falls
```

Foam is full where the water ends and fades out to a depth of `foam`, 0.12 world units by default. A puddle of 0.05 is half foam and draws as a pale sheet: set `foam: 0` for it.

The fields, their ranges and defaults are in the [water reference](../reference/api/water.md).

### How it behaves and its limits

- **Reflections.** A reflected ray searches the screen first, then the [mirror view](../reference/api/water.md#what-a-water-reflects) the water names, then the sky colour or the scene's environment.
- **Cheaper water.** `reflections: false` skips the screen search.
- **Ordering.** Waters are drawn after the opaque surfaces and before volumes, glass and blended surfaces. The water reflects and refracts none of those.
- **Depth.** The surface writes depth. What lies under it and is drawn later does not cover it.
- **Fog.** A water in a fogged scene fades to the fog colour as the ground beside it does.
- **Under water.** A camera below a surface sees what lies behind it absorbed and tinted; the surface is not drawn from below.
- **Flat.** The surface is a horizontal polygon. It draws no waterfall or displaced wave.

## Depth in custom screen hooks

A screen hook can read the scene's depth: set `depth: true` on `ScreenHookDesc`.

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

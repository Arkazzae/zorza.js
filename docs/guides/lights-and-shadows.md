# Lights and shadows

The three kinds of light, how they are grouped into layers and channels, how shadow maps are assigned and cached, and how a scene with hundreds of lights stays cheap. For someone setting up the lighting of a level.

## Light kinds

A light is a `LightDesc`. Put the lights a scene starts with in `SceneContent.lights`, and change them later with `scene.setLight`, `setLightPosition` and `setLightDirection`.

| Kind | Fields that matter | Falloff |
| --- | --- | --- |
| `'point'` | `position`, `color`, `intensity`, `range` | `color × intensity × (1 - (d / range)^4)^2 / d²`, the falloff `KHR_lights_punctual` recommends, with d² at least 10⁻⁴ m². Zero at `range`. |
| `'spot'` | as a point light, plus `direction` (the axis, pointing away from the light), `innerAngle`, `outerAngle` | The point falloff times `clamp(cos θ · scale + offset, 0, 1)²`: 1 inside the inner cone and 0 outside the outer one. Angles are half-angles in radians (outer 45 degrees by default, inner 0.8 times the outer). |
| `'directional'` | `direction` (the way its light travels), `color`, `intensity` | None. `position` and `range` are required by the type and ignored. |

`color` is linear RGB. `intensity` is in arbitrary scene units: the example scenes use about 3 for a sun and tens to hundreds for a lamp, scaled with the size of the scene. A point or spot light needs a positive `range`. A scene lists up to three directional lights for shading; shadows go to the first shadowed one.

```ts
import type { LightDesc } from '../../src/engine.ts';

const sun: LightDesc = {
  kind: 'directional', position: [0, 0, 0], range: 0, direction: [-0.45, -0.72, -0.53],
  color: [1, 0.95, 0.85], intensity: 3, layer: 0,
  castShadows: true, shadow: { cascades: 3, distance: 45 },
};
const lamp: LightDesc = {
  kind: 'spot', position: [0, 4, 0], direction: [0, -1, 0], color: [1, 0.8, 0.6],
  intensity: 60, range: 20, innerAngle: 0.4, outerAngle: 0.7, layer: 1,
  castShadows: true, shadow: { moveThreshold: 0.2 },
};
// content.lights = [sun, lamp]  ...  then, per frame, allocation-free:
scene.setLightPosition(1, x, 4, z);
scene.setLayerIntensity(1, 0.85 + 0.15 * Math.sin(time * 23));   // flicker
```

The light list is sized at scene build: `SceneOptions.maxLights` (default 64, raised to the number of lights in the content when that is larger). `setLight(i, light)` with an `i` beyond it fails. Rewriting a light costs an upload of that light only.

## Layers and channels

- **Layers.** Every light belongs to one of eight light layers (0 to 7). The frame carries one intensity multiplier per layer, `scene.setLayerIntensity(layer, value)`, applied to direct light and to baked light alike. A flickering lamp, a switched-off room or a day and night mix is one float per layer per frame, not a rewrite of lights.
- **Channels.** A light's `channels` is a bit mask (default all). An instance's `lightMask` (in `SpawnOptions` and `StaticInstanceDesc`, default all) says which channels it receives. A light affects an instance when the masks share a bit: use channels to keep a lamp in one room from lighting the next, or a character's rim light from lighting the level.
- **Baked light.** `SceneContent.lightmaps` is a provisional hook for baked indirect light stored per layer; the bake pipeline does not exist yet, so a game cannot produce lightmaps with the engine today.

## Shadows

Set `castShadows: true` on a light and optionally a `shadow` record.

| Quality tier | Atlas page (side) | Shadowed spot and point lights | Cascades |
| --- | --- | --- | --- |
| `low` | none | 0 | 0 |
| `medium` | 512 | 2 | 2 |
| `high` | 1024 | 4 | 4 |
| `ultra` | 2048 | 4 | 4 |

Views are assigned **at scene build**, to the lights with `castShadows` in light order, up to the tier's limits and at most 32 in all. A spot light takes one view, a point light six (the faces of a cube), and the first shadowed directional light one per cascade. A light keeps its views for the scene's lifetime: `setLight` may turn its shadows off and on again, but cannot give shadows to a light that had none at build, nor change the kind of a shadowed light. Views go to the lights that ask for them in light order, so when more lights ask than the tier allows, the first ones in the list get them.

`ShadowDesc` fields, all optional:

| Field | Default | Meaning |
| --- | --- | --- |
| `resolution` | 1 for spot lights and cascades, 0.5 per cube face of a point light | Side of the view as a fraction of the tier's page, in (0, 1], rounded down to a power of two. `0.5` quarters the memory of a view. |
| `normalBias` | 1.5 | Receiver offset along the surface normal, in shadow-map texels. Removes acne on slopes. |
| `depthBias` | 0.5 | Receiver offset towards the light, in texels. Larger values detach shadows from contacts. |
| `near` | 0.05 | Spot and point lights: near plane in metres. Casters nearer the light are clipped. |
| `moveThreshold` | 0 | Spot and point lights: how far the light may move, in metres, before static casters are re-rendered. |
| `cascades` | 4, capped by the tier | Directional lights: 1 to 4. |
| `distance` | 60 | Directional lights: shadowed distance from the camera, in metres. Shadows fade out at its end. |
| `split` | 0.75 | Directional lights: 0 is uniform, 1 logarithmic. |
| `blend` | 0.15 | Directional lights: the fraction of each cascade cross-faded into the next. |

What casts: static and spawned instances cast unless `castShadows: false`; **blended materials never cast**; mask materials alpha-test; casters draw both faces whatever the material's cull mode, so a single-sided wall seen from behind still blocks light. Unlit materials cast and do not receive.

Filtering is a 5×5 tent-weighted PCF. Cascades are fitted to the camera's frustum slices and snapped to the texel grid, so the shadow does not shimmer as the camera moves.

### The static cache

A second atlas holds the depth of static casters. A view's static depth is re-rendered only when the view moves (any move of the light, or more than `moveThreshold` metres; a cascade re-fit when the camera moves far enough) and is otherwise kept. Each frame a view is refreshed only when its static depth changed or a dynamic caster in its volume moved, appeared, disappeared, animated or changed tint alpha; a view that did not change encodes no pass at all. Consequences for game code:

- Moving a shadowed light every frame defeats the cache for its views. A `moveThreshold` keeps shadows at the last pose until the light has moved that far: 0.2 m on the moving key light of `scene=shadows` cut static re-renders over a measured run from 436 to 30.
- Calling `setTransform` with unchanged values does not count as a move.
- Hiding, showing, spawning and removing casters are tracked; you do not need to tell the engine.

Memory: each page costs `side² × 4` bytes twice, live and cached: 8 MiB per page on `high`, 32 MiB on `ultra`. A scene with three spot lights and one point light (five pages) measured 40 MiB on `high` and 160 MiB on `ultra`. Check `stats.shadowBytes`. Cost in time is in `stats.cpuMean.shadow`, `stats.gpuPassMean.shadow`, `shadowViewsUpdated`, `shadowStaticRenders` and `shadowCacheHitRate` ([stats](../reference/stats.md#shadows)).

Details and measurements: [ARCHITECTURE.md §7, Shadows](../../ARCHITECTURE.md#shadows).

## Many lights

Every fragment walks the lights that can reach it. With few lights it walks the whole list ("flat"); with many it looks them up in a grid ("clustered").

| `lightCulling` | Behaviour |
| --- | --- |
| `'auto'` (default) | Clusters from 12 local (point and spot) lights. |
| `'flat'` | Always walks the whole list. |
| `'clustered'` | Always uses the grid. |

Set it in `SceneOptions.lightCulling` or at any time with `scene.lightCulling = 'flat'`. `'clustered'` needs the cluster buffers, which a scene has when it was created with `'clustered'` or with a light capacity of at least 12. The grid is 16 × 9 screen tiles × 24 logarithmic depth slices, built on the CPU every frame in one allocation-free pass, and it yields the same picture as the flat walk. Directional lights are not part of it.

Watch `stats.clustered` (1 when used), `clusterEntries` and `clusterOverflow`. On overflow the frame shades with the flat loop and clusters are not tried again for 30 frames; many lights near the camera that each cover most of the grid are the usual cause. With 500 moving lights the viewer's `scene=lights500` measured 3.7 ms against 33.4 ms flat at 1080p on the reference laptop ([ARCHITECTURE.md §7](../../ARCHITECTURE.md#clustered-lighting)); open it with `&cluster=flat` to compare on your machine.

## The viewer's scenes for lights

`scene=shadows` (spot and point shadows, a moving key light), `scene=sun` (cascades, cars and rotors as dynamic casters), `scene=lights500`. Debug switches on the viewer page: `shadows=0` turns every light's shadows off, `shadowcache=0` re-renders static casters every frame, `shadowdebug=live|cache` overlays the atlas pages, `lights=N` uses only the first N lights, `cluster=flat|clustered|auto`.

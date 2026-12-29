# Water

> [!WARNING]
> `zorzajs/water` is experimental in 0.9.0. Its names, defaults and picture may change in a later minor release.

`zorzajs/water` puts flat waters into a scene. Each is a rectangle or a polygon at its own height, with its own look. A page that does not import the entry fetches no water code.

```ts
import { createWaters } from 'zorzajs/water';

const waters = await createWaters(scene, [
  { bounds: [-3, -18, 3, 10], height: 0.4, reach: 18 },
  { outline: [8, 0, 12, 0, 12, 2, 10, 2, 10, 4, 8, 4], height: -1, depth: 0.8, waves: 0 },
]);

waters.list[0].height += 0.1 * dt;
waters.list[1].ripple(9, 1);   // a drop falls here
waters.remove();
```

`createWaters(scene, list)` is a load step: it compiles, so await it before the first frame that should show the water. A scene takes one call and up to 16 waters; `remove()` them to call it again. Destroying the scene frees them. Supply the bed, the banks and obstacles as opaque geometry and leave the surface open.

It refuses a scene with fog in `'srgb'` space, a tier whose `knobs.opaqueColor` is not `'exact'`, and a WebGL 2 context without `EXT_color_buffer_float`. Each refusal is an `EngineError` that says what is missing.

## Fields of a water

`bounds` or `outline` shapes the surface; give one of the two. Every field but `rings` and `mirror` is also a live field of the returned `Water`. A write reaches the next frame and compiles nothing. A value out of range throws an `EngineError` naming the field, and the field keeps its value.

<!-- members: zorzajs/water WaterDesc -->
| Field | Unit and range | Default | What it does |
| --- | --- | --- | --- |
| `bounds` | `[minX, minZ, maxX, maxZ]`, world units | — | A rectangle |
| `outline` | x, z pairs, 3 to 32 points, either winding | — | A polygon that does not cross itself |
| `height` | world units, finite | `0` | Height of the surface |
| `waves` | 0 or more | `0.035` | Tilt of the animated surface normal; `0` is a flat mirror |
| `reach` | world units, above 0 | `24` | Farthest a reflected ray looks for a surface on the screen |
| `foam` | world units, 0 or more | `0.12` | Depth of water over which foam at a bank fades out; `0` turns it off |
| `refraction` | 0 to 1 | `0.65` | How far the bed shifts towards where the bent ray meets it |
| `reflections` | boolean | `true` | `false` skips the search of the screen |
| `reflectance` | 0 to 1 | `0.0204` | Share of light reflected seen straight down; it rises to 1 at grazing angles |
| `absorption` | three numbers per world unit, each 0 or more | `[0.58, 0.16, 0.09]` | Absorption of red, green and blue along the path through the water |
| `sky` | a colour or `null` | `null` | Colour reflected where nothing else is found; `null` reflects the scene's environment |
| `scatter` | a colour | `[0.013, 0.117, 0.155]` | Light the water scatters, seen through deep water |
| `depth` | world units above 0, or `Infinity` | `Infinity` | Greatest depth: a longer path to the bed counts as this, and without a bed the water is this deep |
| `visibility` | visibility bits | `1` | The water is drawn in views whose camera mask admits them |
| `visible` | boolean | `true` | `false` draws nothing of it |
| `rings` | `{ speed?, wavelength?, life? }`, each above 0 | — | The look of the rings: `speed` 0.6 units a second, `wavelength` 0.15 units, `life` 2.5 seconds |
| `mirror` | `{ texture, camera }` | — | A mirror view the water reflects, below |

Foam is full where the water ends and fades out to a depth of `foam`. A puddle of half that depth is half foam, and draws as a pale sheet: set `foam: 0`, or a value well under its depth.

A colour is three linear numbers of 0 or more, or `'#rrggbb'` or `'#rgb'`. Reading `bounds`, `outline`, `absorption`, `sky` or `scatter` gives a frozen copy; assign a whole array to change one.

## Rings

`water.ripple(x, z, strength = 1)` starts a ring at a point of the surface. It starts with the next frame, grows at `rings.speed` and is gone after `rings.life` seconds. A water holds 32 rings; a further one replaces the oldest. The call allocates nothing.

Rings tilt the surface normal, so they change what is reflected and refracted and leave the surface flat. The same calls at the same frame times give the same picture. A point outside the water starts a ring whose part over the water shows.

## What a water reflects

A water looks up its reflection in three places, in this order.

1. **The screen.** A ray marches up to `reach` over the opaque depth. A surface outside the picture, hidden behind something or facing away cannot be found.
2. **The mirror view**, when `mirror` names one. It shows what the screen does not hold, such as a lamp beyond the picture's edge.
3. **The surroundings.** `sky` if the water has one, else the scene's environment.

A mirror is a [camera view into a texture](camera-and-views.md#camera-views-and-portals) that the game draws with its own reflected camera. Name the view target's number in `SceneContent.textures` and the camera of that view. The water reads `camera.viewProj` every frame.

```ts
const waters = await createWaters(scene, [{ bounds, mirror: { texture: 0, camera: mirrorCamera } }]);
```

A water is not drawn into its own mirror target. Clip the mirror view at the surface, or it shows what lies under the water.

## Under water

Where the picture starts under a water, the water absorbs and scatters what lies behind, up to the bed, a side or the surface. The surface is not drawn from below.

## Order and limits

Waters are drawn after the opaque surfaces and before volumes, glass and blended surfaces, so those cover and tint the water correctly. The surface writes depth, on every tier, which depth of field reads. A screen pass that reads `beforeVolumes` gets the waters in its picture.

- A water does not reflect glass, blended surfaces, particles or volumes, and it refracts none of them.
- In a scene with fog, the light the water adds (scatter, foam, sky, environment) takes the fog at the surface's depth. The bed and the reflected surfaces carry their own. A view from under the water adds none.
- A water's reflection is drawn at the render scale of its view.
- Screen reflections of `zorzajs/screen-effects` do not show a water.
- [Reflection probes](reflection-probes.md) do not reach a water, which reads the scene's environment.
- A water's mirror texture cannot be released or replaced by a scene edit.
- The surface is flat. Waterfalls and displaced waves are other work.
- An [outline](editing.md#outline-limits) treats what lies under a water as hidden by it.
- A water cannot be picked, and casts and receives no shadow.
- One water does not reflect or refract another.

## Cost

The waters in a view share one split of the main pass. Each visible surface takes one draw. On WebGPU without MSAA, a second draw writes its depth. The engine uploads a water's uniforms when a field changes.

When the camera's near plane dips below the surface within a water's bounds, the engine adds two full-screen draws for that water. The first applies absorption and the second adds scattered light. If the view misses all the waters, the engine skips the water pass.

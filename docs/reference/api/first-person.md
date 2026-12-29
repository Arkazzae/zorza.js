# First-person layer

> `zorzajs/first-person` is experimental in 0.9.0. Its names and options may change in a later minor release.

`zorzajs/first-person` draws hands and a weapon with an angle of view of their own, over the world. From 0.9.0, on WebGPU and WebGL 2. The engine never imports it.

```ts
import { createFirstPersonLayer } from 'zorzajs/first-person';

const scene = await engine.createScene(content);
const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 });
const weapon = scene.add('rifle', { visibility: 2 });
// each frame: place the weapon before the camera; write layer.fovY to zoom
```

A dynamic instance is in the layer when all its visibility bits are the layer's. Its position, lighting and shadows are those of a world object. Only the projection differs, so it is never cut by a wall.

## `createFirstPersonLayer`

`createFirstPersonLayer(scene: Scene, options: FirstPersonOptions): Promise<FirstPersonLayer>` is a load step. Await it before the first frame that should use it. Call it once for each layer: a scene may hold several, for [split screen](#several-layers).

<!-- members: zorzajs/first-person FirstPersonOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `visibility` | `number` | required | The layer's visibility bits. Bit 0, the bits of content that names none, is refused |
| `fovY` | `number` | required | The layer's vertical field of view in radians, over 0 and under π |
| `near` | `number` | `0.01` | The layer's near plane in metres, positive. The world keeps its camera's |
| `shadows` | `FirstPersonShadowOptions` | none | [Shadows of its own](#shadows-of-its-own). `{}` takes the defaults |

It throws for a destroyed scene, a bit another layer holds, an unknown option, a value out of range and a static placement with one of the layer's bits. A scene edit that places such a static is refused the same way.

<!-- members: zorzajs/first-person FirstPersonLayer -->
| Member | Type | Effect |
| --- | --- | --- |
| `visibility` | `number` | The bits given |
| `near` | `number` | The layer's near plane in metres |
| `fovY` | `number` | The angle of view in radians. Write it to zoom; motion vectors follow. Throws out of range |
| `toWorld` | `(out, point, camera) => out` | Writes the world point the camera shows where the layer shows `point`, as far from the eye |
| `remove` | `() => void` | Takes the layer off; its instances are world objects again. Destroying the scene does too |
| `shadowLights` | `readonly (Light \| null)[] \| null` | The lamps that get the layer's maps, in order. `null`: the engine chooses. Needs `shadows` |
| `shadowPoint` | `ArrayLike<number> \| null` | The world point where the world's shadow is read. `null`: the eye. Needs `shadows` |

Use `toWorld` for what starts at the weapon but belongs to the world, such as a tracer or smoke at the muzzle.

## Several layers

Split screen takes one layer and one mask bit for each player. No two layers may share a bit, so there is room for 31.

```ts
const hands = [2, 4].map((visibility) => createFirstPersonLayer(scene, { visibility, fovY: 0.9 }));
await Promise.all(hands);
const views = await engine.prepareViews(scene, [
  { camera: left, mask: 1 | 2, rect: leftHalf },
  { camera: right, mask: 1 | 4, rect: rightHalf },
]);
```

A view or frame draws one layer: the one whose bits its mask holds. A mask that holds none draws none. A mask that holds several draws the first made of them and leaves the others' instances out, and a development build warns once. The default mask holds every bit.

Each view keeps the motion of its own hands, with `temporalScale: 1` or the upscaler. The layers share their GPU memory, so one more layer takes none.

## Shadows of its own

Without the option, the layer takes the world's shadows as a world object does, and the hands cast into the world's maps where `castShadows` says so. With `shadows`, the layer draws small maps of its own, so that a weapon shades the hand that holds it.

```ts
const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9, shadows: {} });
layer.shadowLights = [torch];      // a torch at the eye; null: the brightest lamps at the eye
layer.shadowPoint = [x, y, z];     // or leave null: the eye
```

<!-- members: zorzajs/first-person FirstPersonShadowOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `size` | `number` | `512` | Texels a side of each map, a whole number from 64 to 4096 |
| `reach` | `number` | `0.75` | Metres from the eye. The maps are fitted to the casters within it; positive |
| `lights` | `number` | `2` | Lamp maps beside the sun's, from 0 to 4 |
| `fade` | `number` | `0.25` | Seconds a lamp's map fades in or out; 0 or more |

**What casts.** Every opaque or masked instance of the layer casts into the layer's maps. `castShadows` decides about the world's maps only. Glass and blended parts cast nothing. `reach` only fits the maps: a farther instance is left out of the fit, and may be cut off by it.

**Which lights.** The first directional light with `castShadows` gets the sun's map, at full strength at once. Lamps are chosen among those with `castShadows`, the brightest at the eye, and a holder keeps its map until another is 1.3 times brighter. Named lamps take maps in the order given; dark, removed and `null` entries take none.

**Fading.** A lamp that gave no light in the last frame has its shadow in full in its first frame, so keep a flash lamp dark between shots. A lamp that was already lit fades in and out. `engine.cut()` snaps.

**The world's shadow** is read at one point, not across the weapon: the mean of the world's maps at seven points within 0.15 m of `shadowPoint` or the eye. It dims each light of the layer by that share, so the whole weapon darkens in a doorway. Ambient light is not dimmed.

**In a [light hook](shaders-and-hooks.md)** of a layer's material:

| Lamp | `l.shadow` | `l.color` |
| --- | --- | --- |
| Has a layer map | The layer's map, faded | Scaled by the world's share |
| `castShadows`, no layer map | 1 | Scaled by the world's share |
| No `castShadows`, named | The layer's map | Plain |
| No `castShadows`, not named | 1 | Plain |

**Tiers and memory.** A tier without shadow maps (`low`) draws no maps and no error. Maps of 512 texels for the sun and two lamps take 3 MiB, shared by every layer of the scene. The code loads with the first layer that asks for shadows.

## What draws it

- A perspective camera that draws into the canvas, with a view mask or `camera.mask` that holds the layer's bits.
- A view into a texture, such as a mirror, draws the instances as world objects, with its own angle of view.
- An orthographic camera draws them as world objects.

## Limits

- The layer is drawn over the finished main pass. World particles, lines and world glass stay behind it, at any distance.
- An outline around an instance of the layer is drawn where the world's projection puts it.
- Picking sees the instances at their world places. Exclude them with the pick mask `~layer.visibility`.
- On WebGL 2, a glass instance that only the layer sees, with `fovY` wider than the camera's, reads no picture of what is behind it.
- The world behind the layer is shaded before the layer covers it.
- With `shadows`, a lamp without a world map is not darkened by walls. So is a named lamp whose world map the engine gave to another, until it has one again.
- With `shadows`, a lamp gets a map while no instance of the layer reaches more than 3 cm past it, seen from the lamp towards the layer's middle. A lamp with a map keeps it to 5 cm. A lamp inside the hand or deeper in a muzzle gets none.
- A layer's map opens to 120° at most, and what lies within 1 cm of its lamp casts nothing. Instances count as their meshes' boxes, turned with them; a mesh with `boundsMin` of its own, and a hook's `maxDisplacement`, count as a radius.
- With `shadows`, a hand that casts into the world's maps can shade some of the seven points. Set `shadowPoint` or turn its `castShadows` off.
- `stats.dynamicDraws` and `stats.drawCalls` do not count the layer's draws.
- With `zorzajs/upscale`, blended parts of the layer are not marked as reactive.
- A cutoff (`SceneOptions.cutoff`) does not hide or fade the instances of the layer.
- Decals (`zorzajs/decals`) do not mark the instances of the layer.
- Volumes (`zorzajs/volumes`) are composited before the layer, so a medium never dims or hides its instances.
- Ambient occlusion and screen reflections (`zorzajs/screen-effects`) are drawn before the layer. Its instances get neither, hide nothing from them and are not in reflections.
- `engine.post.taa`, views with `temporalScale` and `createUpscaler` may come before the layer or after it. On WebGPU, the motion of a layer made first may take a few frames to arrive. With `shadows`, in a scene where no light had `castShadows` when it was made, make the layer before `createUpscaler`; after it the call fails.
- `freezeCulling` of `zorzajs/devtools` decides by the world camera. It can call an instance of a layer rejected although the layer draws it, and the other way round.

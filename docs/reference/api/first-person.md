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

It throws for a destroyed scene, a bit another layer holds, an unknown option, a value out of range and a static placement with one of the layer's bits. A scene edit that places such a static is refused the same way.

<!-- members: zorzajs/first-person FirstPersonLayer -->
| Member | Type | Effect |
| --- | --- | --- |
| `visibility` | `number` | The bits given |
| `near` | `number` | The layer's near plane in metres |
| `fovY` | `number` | The angle of view in radians. Write it to zoom; motion vectors follow. Throws out of range |
| `toWorld` | `(out, point, camera) => out` | Writes the world point the camera shows where the layer shows `point`, as far from the eye |
| `remove` | `() => void` | Takes the layer off; its instances are world objects again. Destroying the scene does too |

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
- `stats.dynamicDraws` and `stats.drawCalls` do not count the layer's draws.
- With `zorzajs/upscale`, blended parts of the layer are not marked as reactive.
- A cutoff (`SceneOptions.cutoff`) does not hide or fade the instances of the layer.
- Decals (`zorzajs/decals`) do not mark the instances of the layer.
- Volumes (`zorzajs/volumes`) are composited before the layer, so a medium never dims or hides its instances.
- Ambient occlusion and screen reflections (`zorzajs/screen-effects`) are drawn before the layer. Its instances get neither, hide nothing from them and are not in reflections.
- `engine.post.taa`, views with `temporalScale` and `createUpscaler` may come before the layer or after it. On WebGPU, the motion of a layer made first may take a few frames to arrive.
- `freezeCulling` of `zorzajs/devtools` decides by the world camera. It can call an instance of a layer rejected although the layer draws it, and the other way round.

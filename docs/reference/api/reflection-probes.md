# Reflection probes

`zorzajs/reflection-probes` gives a level of many rooms reflections of the room a surface is in. Each probe is a turned box with the light seen from a point inside it. From 0.9.0, on WebGPU and WebGL 2.

```ts
import { createReflectionProbes } from 'zorzajs/reflection-probes';

const probes = await createReflectionProbes(scene, { max: 16 });
const light = await engine.createEnvironment(hallPanorama);
const hall = probes.add({ position: [0, 2, 0], size: [8, 4, 12], fade: 0.5, environment: light });
light.destroy();
```

Surfaces inside a box take their specular ambient light from it, corrected to its walls. The clear coat, the anisotropic lobe and the other lobes read the same light. A hook that writes `o.reflection` still replaces it. Diffuse ambient light does not come from these probes: see [probe boxes](probe-boxes.md).

## `createReflectionProbes`

A load step. It compiles the scene's materials once more, so await it before the first frame that should show a probe. A scene takes one set, which goes with it.

<!-- members: zorzajs/reflection-probes ReflectionProbesOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `max` | `number` | required | 1 to 64 probes resident at once |
| `size` | `number` | `256` | Side of one probe's square in texels: a power of two from 64 to 512 |
| `cellSize` | `number` | `4` | Side of a cell of the lookup table in metres |

## A probe

<!-- members: zorzajs/reflection-probes ReflectionProbeDesc -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `position` | `[x, y, z]` | required | Centre of the box in world space |
| `rotation` | `[x, y, z, w]` | no turn | Unit quaternion |
| `size` | `[w, h, d]` | required | Full size in metres |
| `fade` | `number` | required | Metres inward from the faces over which the weight rises from 0 |
| `weight` | `number` | `1` | 0 to 1. Zero keeps the probe and leaves it out |
| `environment` | `Environment` | required | The light, its directions the world's as the box stands now |
| `origin` | `[x, y, z]` | the centre of the box | Where the light was seen from, inside the box |

The environment is copied, so destroy it at once if nothing else uses it. An environment from [`createCubeCapture`](capture.md) after `update` works the same way: capture from `origin`.

## Changes

`add` returns the probe. Writing `position`, `rotation` or `weight` changes it from the next frame, and its light moves and turns with the box. `replace(environment, origin?)` fills it again. `remove()` frees its place. A new size needs a new probe.

`probes.intensity` scales every probe, apart from `scene.envIntensity`. `probes.count` and `probes.max` report the places taken.

## Which box a surface takes

The smallest box around the point takes its weight. The next smallest takes that part of what is left, and so on, up to eight. What no box takes comes from the scene's environment. The boxes are found and weighed as for [probe boxes](probe-boxes.md#which-box-lights-a-point).

The reflected ray is followed to the wall of the box, and the light is read in the direction of that point from `origin`. So the reflection shows walls where the box's faces are.

A box has no weight on its own faces. Make the box at least `fade` larger than the room on every side, or the floor and walls that lie on a face take no light from it. A small `fade`, such as 0.1 m, keeps the reflected walls close to the real ones.

Rooms that meet at a doorway must overlap there by their fade width. Two boxes that only touch leave the environment on the shared face.

## Cost

A probe's square is one layer of a texture of 16-bit floats with a mip level for each roughness step. At `size` 256 a layer takes about 0.7 MB, at 128 about 0.17 MB. All `max` layers are allocated from the start.

`add` and `replace` draw one small pass for each level: five at 256. The passes resample the environment, which is already filtered. They run when the game calls, never on their own inside a frame.

A capture costs more than filling the probe: it draws the scene six times and filters the result, as the [capture guide](../../guides/captured-environments.md#what-it-costs) says.

A pixel reads its cell's list, tests the listed boxes and reads each box that takes part: one inside a room, two in a doorway. A rough pixel reads two levels of each.

The probes add one texture to every surface on WebGPU, and two on WebGL 2. Where a material of the scene leaves too few, the call is refused by the material's name, before anything is made.

A material that a scene edit adds gives up its occlusion, bump and lobe maps first, in that order, and the edit is refused if that is not enough. WebGL 2 also needs `EXT_color_buffer_float`.

## Limits

- Call it before `createUpscaler`. A scene with an upscaler attached is refused.
- An environment of `studio` light, which has no captured cube, is refused.
- A [water](water.md) reflects the scene's environment, not the probe of its room.
- In 0.9.0 probes are not stored in a level's pack: the game adds them after loading.
- A probe holds still light. Moving things show in it only after a new capture.

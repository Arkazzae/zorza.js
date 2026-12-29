# Probe boxes

`zorzajs/probe-boxes` lights a level of many rooms with one box of irradiance probes for each. Boxes can be turned, move, and arrive and leave with the zones of a streamed level. From 0.9.0, on WebGPU and WebGL 2.

```ts
import { probeBoxes } from 'zorzajs/probe-boxes';

const rooms = probeBoxes({ maxBoxes: 64, maxProbes: 32768, boxes: [
  { id: 'hall', position: [0, 2, 0], size: [12, 4, 8], probes: [7, 3, 5], fade: 0.5, irradiance },
] });
const scene = await engine.createScene(content, { irradianceGrid: rooms });
```

The value takes the place of an [irradiance grid](gi.md#rendering-the-grid), so a scene has one or the other. The same surfaces receive it, with the same hook flag and the same lightmap rules. Each scene gets a copy of its own.

## `probeBoxes`

<!-- members: zorzajs/probe-boxes ProbeBoxesOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `maxBoxes` | `number` | required | 1 to 256 boxes resident at once |
| `maxProbes` | `number` | required | 8 to 262,144 probes for all resident boxes |
| `cellSize` | `number` | `4` | Side of a cell of the lookup table in metres |
| `includesSky` | `boolean` | `false` | As the grid's field, for every box |
| `addToLightmaps` | `boolean` | `false` | As the grid's field, for every box |
| `boxes` | `ProbeBoxDesc[]` with `id` | none | Boxes resident from the start |

## A box

<!-- members: zorzajs/probe-boxes ProbeBoxDesc -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `position` | `[x, y, z]` | required | Centre in world space |
| `rotation` | `[x, y, z, w]` | no turn | Unit quaternion |
| `size` | `[w, h, d]` | required | Full size in metres |
| `probes` | `[x, y, z]` | required | 2 to 32 each, 4,096 in all, both faces included |
| `fade` | `number` | required | Metres inward from the faces over which the weight rises from 0 |
| `weight` | `number` | `1` | 0 to 1. Zero keeps the box and leaves it out |
| `irradiance` | `Float32Array` | empty | 18 floats a probe, in the grid's lobe order |
| `visibility` | `Float32Array` | none | 12 floats a probe. A box keeps the presence it was added with |
| `maxRayDistance` | `number` | none | Needed with `visibility` |
| `offsets` | `Float32Array` | none | 3 floats a probe, at most half a spacing |

Probes, lobes, offsets and moments are in the box's own axes. To bake a turned room, give the [producer](gi.md) the room's geometry and lights turned back by the box's rotation.

## Bake a box

`irradiance` comes from the [diffuse light producer](../../guides/global-illumination.md). Give its grid the bounds of the box and as many probes as the box has.

```ts
import { createEngine, geometry } from 'zorzajs';
import { createDiffuseGi } from 'zorzajs/gi';
import { probeBoxes } from 'zorzajs/probe-boxes';

const canvas = document.querySelector('canvas')!;
const engine = await createEngine(canvas);
// A room of a floor and two walls. One spot lights the red wall; the rest is lit only by what bounces.
const floor = geometry.box(8, 0.2, 8), side = geometry.box(0.2, 3, 8), back = geometry.box(8, 3, 0.2);
const lamp = { kind: 'spot', position: [0, 2, 0], direction: [-1, -0.1, 0], innerAngle: 0.4, outerAngle: 0.6, intensity: 150, range: 10 } as const;
const white: [number, number, number] = [0.8, 0.8, 0.8], red: [number, number, number] = [0.8, 0.05, 0.05];

const gi = createDiffuseGi({
  bounds: { min: [-4.05, -0.05, -4.05], max: [4.05, 3.05, 4.05] },
  size: [7, 3, 7],
  raysPerProbe: 128,
  maxRayDistance: 12,
  meshes: [
    { ...floor, position: [0, -0.1, 0], albedo: white },
    { ...side, position: [-4.1, 1.5, 0], albedo: red },
    { ...back, position: [0, 1.5, -4.1], albedo: white },
  ],
  lights: [lamp],
});
const { irradiance } = gi.bake();

const rooms = probeBoxes({ maxBoxes: 4, maxProbes: 1024, boxes: [
  { id: 'room', position: [0, 1.5, 0], size: [8.1, 3.1, 8.1], probes: [7, 3, 7], fade: 0.05, irradiance },
] });
const scene = await engine.createScene({
  materials: { red: { color: red }, white: { color: white } },
  meshes: { floor, side, back, ball: geometry.sphere({ radius: 0.6 }) },
  statics: [
    { mesh: 'floor', materials: ['white'], position: [0, -0.1, 0] },
    { mesh: 'side', materials: ['red'], position: [-4.1, 1.5, 0] },
    { mesh: 'back', materials: ['white'], position: [0, 1.5, -4.1] },
    { mesh: 'ball', materials: ['white'], position: [-1, 0.6, -1] },
  ],
  lights: [lamp],
}, { irradianceGrid: rooms });
// Without the environment's light, so that what the box gives is what you see.
scene.envIntensity = 0;

const camera = engine.createCamera({ position: [3.5, 3, 4.5], target: [-1, 0.8, -1] });
engine.start(scene, camera);
```

Without the box, only the lit patch of the red wall and what the spot reaches directly show. With it, the bounce lights the floor, the back wall and the ball, tinted red. For a turned box, give the producer the room's geometry and lights turned back by the box's rotation.

## Which box lights a point

The smallest box around the point takes its weight. The next smallest takes that part of what is left, and so on. Outside every box the surface keeps its ambient light.

A box's weight rises from 0 at its faces to its full value `fade` inward. Rooms that meet at a doorway must overlap there by their fade width, the larger of the two. Then their weights add to 1 across the join. In the shared stretch the smaller box has the larger part: two thirds at its middle. Boxes that only touch both weigh 0 on the shared face, and a dark line, or the ambient light, shows there.

A surface that lies on a face takes nothing from the box, since the weight there is 0. Make the box larger than the room by `fade` on every side, but by less than half the thickness of the walls. The producer then moves the outer probes into the room. Behind the walls they would see no light, and darken the floor and the walls. A small `fade`, such as 0.05 m, is enough for a room of its own.

## Changes

All changes go through `scene.updateIrradianceGrid`, and each is checked before anything is written.

| Change | Effect | Uploaded |
| --- | --- | --- |
| `{ boxId, box }` | Adds the box, or replaces the one of this id | Its probes, its record and the changed cells |
| `{ boxId, box: null }` | Removes it | The changed cells |
| `{ boxId, weight }` | Sets its weight | 16 bytes |
| `{ boxId, position?, rotation? }` | Moves or turns it, probes and all | 80 bytes and the changed cells |
| `{ boxId, irradiance, … }` | Replaces probes, with `firstProbe` and `probeCount` as for a grid | The range |

A move allocates nothing, so a lift can carry its box every frame. To spread a large zone over frames, add each box with `weight: 0` and no probes, fill it in ranges, then raise the weight. A new size needs a new box.

Probes of one box lie in one piece. After much streaming the free room can be split, and an add then fails and names the free count. Leave room to spare in `maxProbes`.

## Cells and limits

The lookup table has 32 × 8 × 32 cells of `cellSize`, and wraps beyond that. A cell lists up to eight boxes. Where more cover one cell, the largest are left out there; `irradianceGridCaps.crowdedCells` counts such cells. Choose `cellSize` near the size of a small room.

`irradianceGridCaps` also reports `boxes`, the resident probes and the bytes. WebGL 2 uses one texture unit, as a grid does.

## Cost

Memory is 256 KB for the table, 80 bytes for each of `maxBoxes`, 128 bytes for each of `maxProbes` and 64 bytes for each box's grid header. A pixel reads its cell's list, tests the listed boxes and reads eight probes of each box that takes part: one box inside a room, two in a doorway.

[Volumes](volumes-and-atmosphere.md) do not read the boxes. Give a volume in a room an `ambient` colour from the room's own probe data.

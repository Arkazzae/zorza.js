# Cloth

`zorzajs/cloth` makes curtains, laundry, flags and coats that hang, swing in a draught and give way to the player. From 0.9.0, on WebGPU and WebGL 2. A net of points is solved on the CPU and drives a finer mesh. The engine never loads it.

```ts
import { createEngine, lookAt } from 'zorzajs';
import { clothMesh, createClothWorld } from 'zorzajs/cloth';

const engine = await createEngine(document.querySelector('canvas')!);
const shape = { columns: 12, rows: 16, width: 2, height: 2.6 };
const scene = await engine.createScene({
  meshes: [clothMesh(shape, { name: 'curtain', material: 'linen' })],
  materials: [{ name: 'linen', color: [0.6, 0.5, 0.4], roughness: 0.9, doubleSided: true }],
  lights: [{ kind: 'directional', direction: [-0.4, -1, -0.6], intensity: 3 }],
});

const cloths = createClothWorld({ wind: [0.5, 0, 2] });
const curtain = cloths.add({ ...shape, position: [0, 2.8, 0] });
curtain.draw(scene, 'curtain');
const player = cloths.addCapsule([0, 0.3, 3], [0, 1.6, 3], 0.3);

const camera = engine.createCamera();
lookAt(camera, 0, 1.6, 5, 0, 1.4, 0);
let z = 3;
engine.start(scene, camera, dt => {
  z = z > -3 ? z - dt : 3;
  player.set(0, 0.3, z, 0, 1.6, z);
  cloths.step(dt);
  cloths.write();
});
```

The curtain hangs from its top row and the capsule pushes it aside as it walks through. Give the material `doubleSided: true`, so both faces are drawn and lit.

## Pin it

`pins` says which points are held: `'top'` (the default), `'corners'` or a list of indices. An index is `row × columns + column`.

```ts
// A flag held down its left side.
const flag = cloths.add({ ...shape, pins: Array.from({ length: 16 }, (_, row) => row * 12) });
```

## Move what holds it

`setFrame` moves the cloth's local space and every pin with it, for a rail, a door or a pair of shoulders. Call it before the step. `movePin` moves one point.

```ts
curtain.setFrame([x, 2.8, 0], [0, 0, 0, 1]);
```

A move of more than `teleportDistance` (0.5 m) in one step, or more than a quarter turn, takes the whole cloth along. `teleport` does that for any move.

## Keep it off the walls

Pass a physics world, and the cloth stays out of its static and kinematic colliders.

```ts
const cloths = createClothWorld({ world: physics });
```

A collider added beside a resting cloth is met within half a second. After you change what a sleeping cloth lies on, call `wake()`.

## Make it give way

A capsule, or a sphere, pushes every cloth. Move it with `set` and it sweeps the way from where it was. After a teleport of the player use `teleport`.

> [!NOTE]
> Only the points collide. Keep a capsule's radius at least half the distance between points, or it slips between them.

## Draw a mesh of your own

`clothSkin` hangs any mesh in a net: a coat with folds, a banner with a hem. Each vertex follows the cell of the net it is closest to and keeps its offset.

```ts
const coat = clothSkin(shape, { name: 'coat', positions, indices, uvs, material: 'wool' });
```

A tube, such as a skirt, takes your own `points` and `wrap: true`.

## A large curtain

A net holds at most 256 points, for example 12 × 16 or 16 × 16. Hang a wide curtain as panels side by side, each a cloth of its own, as real curtains are hung. Cloths of one mesh draw together.

## Stop what nobody sees

Set `active = false` for a cloth out of sight. It keeps its shape and costs nothing until you set it `true`.

```ts
curtain.active = distanceToCamera < 30;
```

A cloth at rest also stops by itself, unless the wind is above 0.5 m/s. A sleeping or inactive cloth uploads nothing.

## What it costs

One step of 20 cloths of 12 × 16 points with 3 substeps, on an i7-12700K with Node 26 (preliminary, other work running):

| Case | Step | `write()` |
| --- | --- | --- |
| Hanging free | 0.75 ms | 0.17 ms |
| 3 cm before a box wall of a physics world, one capsule walking | 1.0 ms | 0.16 ms |
| 3 cm before a wall mesh of 2,560 triangles | 1.1 ms | 0.17 ms |

On a busier machine the same cases took up to twice as long.

`substeps` trades cost for stiffness. In the free case 2 cost 0.52 ms, 3 cost 0.73 ms and 4 cost 0.96 ms. The longest edge was 2.2 %, 2.0 % and 1.5 % over its rest length. Each cloth uploads 48 bytes a point a frame while it moves.

A step allocates nothing, with a physics world or without. A point that moved less than 1 cm keeps the world's answer for up to half a second, except beside a kinematic collider.

Cloth does not collide with itself or with other cloth, and it does not tear.

## See also

The [cloth reference](../reference/api/cloth.md) lists every option.

# Cloth

`zorzajs/cloth` makes curtains, laundry, flags and coats that hang, swing in a draught and give way to the player. From 0.9.0, on WebGPU and WebGL 2. A net of points is solved on the CPU and drives a finer mesh. Only pages that import the cloth entry load the solver.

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

Step the physics world first. If you change a wall beside a sleeping sheet, call `cloths.wake()`.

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

For a sheet with more than 256 points, let `clothGridPatches` split the mesh into strips. The following curtain has 825 joints. Every strip draws from the same pose, including at the seams.

```ts
import { buildMesh, createEngine } from 'zorzajs';
import { clothGridPatches, createClothWorld, fabrics } from 'zorzajs/cloth';

const engine = await createEngine(document.querySelector('canvas')!);
const shape = { columns: 25, rows: 33, width: 2.4, height: 2.56 };
const patches = clothGridPatches(shape, { name: 'drape', material: 0, subdivide: 2 });
const scene = await engine.createScene({
  meshes: patches.map(p => buildMesh(p.mesh)),
  materials: [{ name: 'linen', color: [0.8, 0.6, 0.4], doubleSided: true }],
});
const world = createClothWorld({ points: 1000, wind: [0, 0, 1] });
const drape = world.add({ ...shape, fabric: fabrics.voile, position: [0, 2.7, 0] });
drape.draw(scene, patches);
const camera = engine.createCamera({ position: [0, 1.4, 4], target: [0, 1.4, 0] });
engine.start(scene, camera, dt => {
  world.look(camera);
  world.step(dt);
  world.write();
});
```

The [curtain example](../../examples/cloth-folds-check/main.ts) adds a floor and a sun. Its blended material uses a surface hook with `shadowOpacity: 0.5`. The shadow follows the moving cloth while the folds remain lit. Remove the sheet with `drape.remove()` to release every strip and its joints.

## Keep folds apart

Use the default `clearance` for contact within a sheet and between nearby sheets. Start with separate layers. If two sheets intersect at creation, the lighter one can move through the other. Fast contact can still push a free edge through another fold. Use a denser net around sharp folds. Set `clearance: 0` for a sheet that can pass through itself.

To model a different weave, copy the closest fabric. For example, `{ ...fabrics.cotton, bend: 0.00005 }` makes wider folds. Leave the original preset unchanged.

## Choose where to spend the time

Call `world.look(camera)` before stepping, or pass several updated cameras. A nearby sheet can use the full net. Farther away, an odd number of rows and columns (at least five each) allows a second net with every other point. Pinning a point that it cannot represent keeps the fine net. At a distance the sheet can settle back into its original shape. Changes fade on the same drawing mesh.

When the sun can cast an offscreen sheet's shadow into view, set `drape.watched = true`. To pause the motion and keep the pose, set `drape.running = false`. Resume with `true`. For an exact choice, use `drape.setDetail('fine')` and later `drape.setDetail('auto')`.

## What it costs

A moving sheet writes 48 bytes per fine point per pose. Reducing the simulation detail saves CPU work while the drawing still uses the fine joint count. The default 12 small steps per tick let the solver follow contact closely. Away from bodies it can take a longer step and interpolate. Set `alternate: false` for a full update every tick.

## Run the solver in a worker

If the page spends too long stepping the sheets, create the cloth world inside a worker. Keep the scene on the page. Send the worker the elapsed time, the camera data for `look` and the collider positions. If a job is still running, keep drawing the last pose and accumulate the elapsed time for the next job.

Reserve `count` joints on the page with `scene.allocateJoints(count)`. For the curtain above, `count` is 825. Give each patch an instance at the sheet's position with `jointOffset` set to the first reserved joint plus `patch.firstJoint`. This replaces `drape.draw` for that sheet. Supply bounds that cover its full swing since manual uploads bypass automatic bounds updates.

In the worker, use `drape.write(buffer, 0)` to fill a `Float32Array` of `12 * count` floats. Send the initial pose, then send updates when `drape.poseChanged` is true. Transfer the underlying buffer to the page. Include the sheet's position with each pose if the owner moves.

Copy the pose with `scene.joints.set(buffer, first * 12)` and call `scene.markJoints(first, count)`. Return the buffer to the worker for reuse. Discard late replies after removing the instances and freeing their joints. See the [transfer test](../../test/cloth/split-scene.test.ts).

## See also

[Cloth reference](../reference/api/cloth.md) lists the world, fabric and drawing options.

# Physics

`zorzajs/physics` simulates 3D rigid bodies in TypeScript, in browsers and in Node. Units are metres, kilograms, seconds and radians, with +Y up. A crate falls on a floor, and the scene draws it where the world puts it:

```ts
import { buildMesh, createEngine, geometry } from 'zorzajs';
import { World, boxShape } from 'zorzajs/physics';

async function main() {
  const canvas = document.querySelector('#view') as HTMLCanvasElement;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'crate', ...geometry.box() })],
    materials: [{ baseColorFactor: [0.8, 0.5, 0.2, 1] }],
    lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
  });
  const camera = engine.createCamera({ position: [4, 3, 6] });
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);

  const world = new World();
  world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const crate = world.createBody({ shape: boxShape(1, 1, 1), position: [0, 4, 0] });
  scene.add('crate').follow(crate);

  engine.start(scene, camera, (dt) => {
    world.step(dt);
  });
}
main();
```

`world.createBody()` returns a `Body`. Read `crate.position.y` for its height in metres. The step is fixed at `timestep` (1/60 s): `world.step(dt)` runs it as many times as the frame's time asks, at most 8, or not at all. `follow` draws the body between the last two steps, so it moves smoothly at any frame rate.

Joints, queries, contact events and the character controller are in [Physics: joints, queries and replays](physics-joints-and-queries.md).

## Make a body

A body takes its pose, its first shape and its material in one call.

```ts
import { sphereShape, axisAngle } from 'zorzajs/physics';

const ball = world.createBody({
  shape: sphereShape(0.25),
  position: [2, 3, 0],
  velocity: [0, 0, -4],
  restitution: 0.6,
});
const tilted = world.createBody({ shape: boxShape(1, 0.2, 2), position: [0, 2, 0], quaternion: axisAngle(0, 0, 1, 0.3) });
```

`type` is `'dynamic'` by default; `'static'` never moves and `'kinematic'` moves at the velocity you give it. `density` is 1000 kg/m³ unless you set it or a total `mass` in kg. Every field, with its unit and default, is in [`BodyDef`](../reference/api/physics.md#bodydef).

## Move a body from game code

Writes go through the body and wake it.

```ts
// Jump: an upward impulse of mass × 5 m/s.
player.applyImpulse(0, player.mass * 5, 0);

// Teleport, then stop it.
player.position.set(0, 2, 0);
player.velocity.set(0, 0, 0);

// Push for as long as the key is held: a force in newtons, used by the next fixed step.
if (pushing) cart.applyForce(300, 0, 0);

// Remove it with its colliders and joints.
crate.remove();
```

A force lasts one fixed step and is cleared after it, so call `applyForce` every frame you want it. For a moving platform, make it `'kinematic'` and call `platform.moveKinematic(target, null, dt)`: it gets the velocity that brings it to `target` in `dt` seconds.

`body.rotation.set(x, y, z)` turns a body by angles in radians. One angle cannot be read back, because the simulation keeps a quaternion: reading `body.rotation.x` throws, so read `body.quaternion`.

A removed body reads zeros and ignores writes. `crate.alive` says whether it is still in the world.

## Detect a pickup

A sensor reports what enters it and pushes nothing. Listen on the body with `on`.

```ts
const coin = world.createBody({ type: 'static', shape: sphereShape(0.4), position: [3, 1, 0], sensor: true });
coin.on('enter', (hit) => {
  if (hit.other === player) coin.remove();
});
```

To reach the game's own object from `hit.other`, keep it in `userData`. The engine never reads that field, and the field stays with the body object when you restore the original snapshot view in the same world.

```ts
let score = 0;
coin.userData = { kind: 'coin', value: 10 };
player.on('enter', (hit) => {
  const thing = hit.other?.userData as { kind: string; value: number } | null;
  if (thing?.kind === 'coin') { score += thing.value; hit.other!.remove(); }
});
```

A listener runs after the fixed step in which the event happened. It may remove bodies, its own body too, and that body hears nothing more in that step. Call `step`, `fixedStep`, `snapshot` and `restore` after the step returns. All four throw inside a listener. The four names are `'contact'` and `'contactEnd'` for solid bodies, and `'enter'` and `'exit'` for sensors. Both bodies of a pair hear the event.

## Play a sound on a hard landing

`hit.speed` is how fast the two bodies closed on each other, in m/s.

```ts
crate.on('contact', (hit) => {
  if (hit.speed > 3) playThud(hit.speed);
});
```

`hit.point` and `hit.normal` hold `x`, `y` and `z` in world space; the normal points from this body towards the other. Both are zero for `'contactEnd'`, `'enter'` and `'exit'`. `hit.other` is the other `Body`, or null for a body removed in the same step.

## Keep two kinds of body apart

Give each collider a `category` bit, and leave the other's bit out of its `mask`.

```ts
const PLAYER = 1, ENEMY = 2, WALL = 4;
world.createBody({ shape: sphereShape(0.4), category: PLAYER, mask: ENEMY | WALL });
world.createBody({ shape: sphereShape(0.4), category: ENEMY, mask: PLAYER | WALL });
```

Two colliders meet only when each one's `category` is in the other's `mask`. A shared negative `group` keeps bodies apart, as the limbs of one ragdoll. A shared positive `group` makes them always meet. Colliders of one body never meet, nor do two bodies that are both static or kinematic, nor two jointed bodies unless the joint sets `collideConnected: true`.

## Collide with a level mesh

`triangleMesh` takes the positions and indices you draw with.

```ts
import { triangleMesh } from 'zorzajs/physics';

world.createBody({ type: 'static', shape: triangleMesh(positions, indices) });
```

A triangle mesh or a `heightfield` goes on a static or kinematic body only. Both can support a character. For a mesh floor, order the corners of each triangle so its normal points up.

## Shapes

| Shape | Size |
| --- | --- |
| `sphereShape(radius)` | Radius in metres |
| `boxShape(width, height, depth, rounding = 0)` | Full sizes in metres, rounding included |
| `capsuleShape(radius, height)` | Along local +Y; `height` is the straight part, plus `radius` at each end |
| `cylinderShape(radius, height, rounding = 0)` | Full height along local +Y |
| `convexHull(points, rounding = 0)` | Flat `x, y, z` list of at least four points not in one plane |
| `compound(children)` | `{ shape, position?, quaternion? }` for each child; one collider each |
| `halfSpace(nx, ny, nz, offset = 0)` | Solid where `n · x ≤ offset`; static or kinematic only |
| `triangleMesh(vertices, indices)` | Static or kinematic only |
| `heightfield(cols, rows, heights, cellX, cellZ)` | `heights[k * cols + i]` at `(i * cellX, h, k * cellZ)`; static or kinematic only |

A shape can be shared by any number of bodies and worlds. A second collider goes on with `body.addCollider({ shape, position })`, which returns its id.

## Float a body on water

`createWaterVolume` adds a volume of fluid. Bodies in it float by the volume they displace.

```ts
import { createWaterVolume } from 'zorzajs/physics';

const lake = createWaterVolume(world, { kind: 'box', min: [-12, -3, -8], max: [12, 0, 8], velocity: [0.2, 0, 0] });
```

The fluid is 1000 kg/m³ and drags at 1/s when a body is all under. A volume is a `'plane'`, a `'box'`, `'waves'` with up to eight Gerstner waves, or a `'heightfield'`. `lake.remove()` takes it away. The first volume makes the world's water store: [`WaterDef`](../reference/api/physics.md#water) lists every field.

### Change the water while the game runs

```ts
lake.setLevel(0.6);          // the pool fills: floating bodies rise with it
lake.setFlow(0.5, 0, 0);     // a current
lake.setDrag(3, 2);          // linear and angular drag, 1/s

const at = lake.sample([x, y, z]);      // { inside, depth, normal, flow }
const share = lake.submergedOf(crate);  // 0 is dry, 1 is all under
```

A change wakes only the sleeping bodies it touches: for a level, those whose displaced volume differs; for flow and drag, those in the water. Call these as often as you like. Each change looks once at every sleeping body, and setting the same value again costs nothing.

`sample` answers for a point, for example to start a splash or to switch the camera to an underwater look. Pass the last answer as the second argument to query without allocating.

A floating body falls asleep once it is within 0.5 mm of its float line. A body in moving water stays awake, unless it touches something or hangs on a joint.

## Sleeping

A body that stops moving falls asleep after `timeToSleep` (0.5 s) and costs nothing until it is touched, pulled by a joint or written to. Bodies that touch or share a joint sleep and wake together, so one moving body keeps its whole pile awake. A heap of thin discs can keep rocking and never sleep. Create a body with `allowSleep: false` to keep it awake, or set `body.awake = true` to wake it now.

## Configure the world

`new World(options)` takes the gravity, the step and the capacities.

```ts
const world = new World({ gravity: [0, -20, 0], timestep: 1 / 120, maxBodies: 10_000 });
```

`timeScale: 0.5` runs the world at half speed. The capacities are fixed: one body past `maxBodies` (4096) throws. The solver tolerances suit objects from 1 cm to 10 m; the [`WorldOptions`](../reference/api/physics.md#worldoptions) table lists them all.

> [!TIP]
> `world.setClock(() => performance.now())` turns on timing per phase in `world.timings`. `world.stats` builds a small object each time you read it, so read it in a debug overlay, not in a loop.

Reference: [`World`](../reference/api/physics.md#world), [`Body`](../reference/api/physics.md#body), [`BodyDef`](../reference/api/physics.md#bodydef), [shapes](../reference/api/physics.md#shapes).

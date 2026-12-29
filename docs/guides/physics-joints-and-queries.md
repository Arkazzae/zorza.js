# Physics: joints, queries and replays

A joint holds two bodies together, a query asks the world what lies along a ray or in a box, and a snapshot saves the world to replay it. Bodies, shapes and the world are in [Physics](physics.md).

```ts
import { World, boxShape, createJoint } from 'zorzajs/physics';

const world = new World();
const door = world.createBody({ shape: boxShape(1, 2, 0.1), position: [5, 1.05, 0] });
const hinge = createJoint(world, {
  type: 'hinge',
  bodyA: world.staticBody(),
  bodyB: door,
  anchor: [4.5, 1.05, 0],
  axis: [0, 1, 0],
  lower: -1.6,
  upper: 1.6,
});
hinge.setMotor(1, 50); // 1 rad/s with at most 50 N·m
```

`world.staticBody()` is a body that never moves, for joints to the world. `anchor` and `axis` are world values at the time of the call. The first joint of a world makes its joint store; a world without joints does not download the joint code.

## Joint types

| `type` | What it holds |
| --- | --- |
| `'fixed'` | Welds the two bodies at `anchor` |
| `'ball'` | Keeps `anchor` shared and lets the bodies turn freely |
| `'hinge'` | Turns about `axis`; `lower` and `upper` limit the angle in radians |
| `'slider'` | Moves along `axis`; `lower` and `upper` limit the travel in metres |
| `'distance'` | Keeps `anchorA` and `anchorB` at `length`, or between `lower` and `upper` metres |
| `'spring'` | Pulls `anchorA` and `anchorB` towards `length` at `hertz`, damped by `dampingRatio` |
| `'cone'` | A ball joint whose swing stays within `coneAngle` and whose twist stays between `twistLower` and `twistUpper` |

See the [joint reference](../reference/api/physics.md#joints) for the available joints and their settings.

## Read and drive a joint

```ts
const strap = createJoint(world, { type: 'spring', bodyA: world.staticBody(), bodyB: door, anchorA: [5, 4, 0], anchorB: [5, 2, 0] });

const angle = hinge.value;      // hinge: rad; slider: m; cone: twist in rad; distance and spring: m
hinge.setLimits(-0.5, 0.5);     // rad for a hinge, m for a slider or a distance joint
hinge.setMotor(-2, 80);         // rad/s and N·m for a hinge; m/s and N for a slider
strap.setSpring(4, 0.7, 1.5);   // 4 Hz, damping ratio 0.7, rest length 1.5 m
```

`hinge.force` and `hinge.torque` are the joint's largest force (N) and torque (N·m) in the last fixed step. With `breakForce` or `breakTorque` set, a joint that passes it breaks: `hinge.broken` turns true and it holds nothing more. `hinge.remove()` takes it away. In both cases the two bodies collide again from the next step. Removing either body removes the joint too.

## Chains the solver cannot hold

A light or small body held by two hard joints far from its centre may shake or fly about: the solver takes joints one at a time. Give that body the mass and inertia of its neighbours, or put the anchors on it. An impulse carried between steps that would alone pass a hundred times `maxLinearSpeed` or `maxAngularSpeed` is dropped: the numbers stay finite, but such a chain stays wild.

## Hang a lamp on a rope

The builders make common setups: `stack`, `pyramid`, `chain` and `ragdoll` return `Body` and `Joint` objects.

```ts
import { chain, sphereShape } from 'zorzajs/physics';

const rope = chain(world, { start: [0, 8, 0], direction: [1, 0, 0], links: 10, linkRadius: 0.03, linkHalfLength: 0.1 });
const lamp = world.createBody({ shape: sphereShape(0.2), position: [2.8, 8, 0], mass: 3 });
createJoint(world, { type: 'ball', bodyA: rope.bodies[rope.bodies.length - 1], bodyB: lamp, anchor: [2.6, 8, 0] });
```

## Cast a ray

`rayCast` returns the closest hit on the segment, or null.

```ts
const below = world.rayCast({ from: [0, 10, 0], to: [0, -10, 0], filter: { excludeBody: player } });
if (below) placeMarker(below.point, below.normal, below.body);
```

`below.body` is the `Body` hit and `below.collider` its collider id. A ray hits triangle meshes and heightfields too, and `below.triangle` names the triangle.

## Query in frame code

The object forms above build a result each call. Frame code keeps its own result objects and uses the forms with numbers, which allocate nothing.

```ts
import { RayHit, QueryFilter } from 'zorzajs/physics';

const hit = new RayHit(), filter = new QueryFilter();
filter.excludeBody = player;
if (world.rayCast(x, 2, z, 0, -1, 0, 10, hit, filter)) groundY = hit.point[1];
```

`shapeCast` sweeps a shape, `overlapShape` and `overlapAabb` find what a shape or a box touches, and `closestPoint` finds the nearest surface. The object forms of the overlaps give each `Body` once; the number forms write collider ids into an `Int32Array`. On a triangle mesh or heightfield, a shape cast stops on the front face. A closest point can lie on either side.

A filter's `mask` keeps the colliders whose `category` shares a bit with it. `excludeBody` and `excludeBody2` leave out two bodies, and `includeSensors`, `excludeStatic` and `excludeDynamic` choose kinds.

## Read every event of a step

`body.on()` hears one body. To read every event, loop over `world.events`, which `world.step(dt)` clears and fills each frame.

```ts
import { EVENT_CONTACT_BEGIN, EVENT_JOINT_BREAK } from 'zorzajs/physics';

const ev = world.events;
for (let i = 0; i < ev.count; i++) {
  if (ev.type[i] === EVENT_CONTACT_BEGIN && ev.speed[i] > 3) playImpact(world.body(ev.bodyA[i]), world.body(ev.bodyB[i]));
  if (ev.type[i] === EVENT_JOINT_BREAK) onBreak(ev.colliderA[i]); // the joint's id
}
```

| Array | What it holds |
| --- | --- |
| `type` | One of the `EVENT_*` numbers |
| `bodyA`, `bodyB` | The two bodies' ids; `world.body(id)` gives the object |
| `colliderA`, `colliderB` | The two collider ids; for a joint break, the joint's id and 0 |
| `point`, `normal` | Three numbers per event; the normal points from A to B |
| `impulse` | Normal impulse, N·s |
| `speed` | Approach speed when the contact began, m/s |
| `water` | The volume's id, for `EVENT_WATER_ENTER` and `EVENT_WATER_EXIT` |

The queue holds `maxEvents` (4096) events; `ev.dropped` counts those past it. A contact writes `EVENT_CONTACT_PERSIST` every step only for colliders made with `events: { persist: true }`, or for all with the world option `persistEvents`.

## Stop a fast body tunnelling

Every body gets contacts ahead of impact. A bullet or a thrown disc can still pass a thin wall in one step: create it with `ccd: true`, or set `body.ccd = true`, and the world sweeps it against everything after each step.

## Move a character

`CharacterController` moves a kinematic capsule. It slides along walls, stops at slopes steeper than `maxSlope`, climbs ledges up to `stepHeight` and stays on the ground going down.

```ts
import { CharacterController } from 'zorzajs/physics';

const hero = new CharacterController(world, { radius: 0.3, halfHeight: 0.6, position: [0, 1.2, 0] });

let vy = 0;
function update(dt: number): void {
  vy = hero.grounded ? (jumpPressed ? 5 : 0) : vy - 9.81 * dt;
  hero.move(moveX * 4 * dt, vy * dt, moveZ * 4 * dt, dt); // before world.step
  world.step(dt);
}
```

`maxSlope` is 0.8 rad (about 46°) and `stepHeight` 0.3 m unless you set them. `hero.position.x` reads the capsule centre, and `hero.position.set(x, y, z)` teleports it. The controller can walk on a triangle mesh or a heightfield.

If the character walks through the back of a wall, check the order of its vertices. For example, swap the last two indices of each triangle to make the wall face the room. For a wall between two rooms, use a closed mesh with outward normals.

### Follow the character with the camera

A follow camera takes a pose of seven numbers: a position, then a quaternion. Write the character's position into the first three after it moves.

```ts
import { createFollowCamera, updateFollowCamera } from 'zorzajs';
import { cameraObstruction } from 'zorzajs/physics';

const rig = createFollowCamera({ anchor: [0, 0.5, 0], offset: [0, 2, 5] });
const pose = new Float64Array([0, 0, 0, 0, 0, 0, 1]);
const blocked = cameraObstruction(world, { filter: { excludeBody: hero.body } });

function follow(dt: number): void {
  hero.position.toArray(pose);
  updateFollowCamera(rig, camera, pose, dt, blocked);
}
```

Call `follow(dt)` after `update(dt)` in your frame. The camera looks 0.5 m above the capsule centre, and its arm shortens where a wall is in the way. The quaternion turns the camera only with `turnWithTarget: true`: write the character's heading there.

## Draw the colliders

`debugDraw` writes line segments for the shapes, contacts and joints.

```ts
import { debugDraw, DEBUG_SHAPES, DEBUG_CONTACTS } from 'zorzajs/physics';

const lines = new Float32Array(6 * 8192); // up to 8,192 segments, made once
const n = debugDraw(world, lines, null, DEBUG_SHAPES | DEBUG_CONTACTS);
```

Each segment is `x0, y0, z0, x1, y1, z1`. Draw the first `n` with a line set from [Points and lines](picking-and-lines.md).

## Save and replay

`world.snapshot()` saves the simulation state. Pass the original `Uint8Array` to `world.restore(save)` in the same world to recover the same body, joint and water volume objects. [Copies and other views](../reference/api/physics.md) match objects by id.

```ts
const save = world.snapshot();
const hashes: number[] = [];
for (let i = 0; i < 600; i++) { world.fixedStep(); hashes.push(world.hash()); }

world.restore(save);
for (let i = 0; i < 600; i++) {
  world.fixedStep();
  if (world.hash() !== hashes[i]) throw new Error(`diverged at step ${i}`);
}
```

A replay gives the same bits on every machine, in Node and in Chrome, when it starts from the same numbers on the same Zorza version. Store the version with each recording. Build starting rotations with `axisAngle()`, whose sine and cosine are the module's own: `Math.sin` can differ in its last bit between browsers.

To reuse a rollback buffer, pass `new Uint8Array(world.snapshotSize)` to `world.snapshot(buf)`. `snapshotSize` grows with the first joint and with the first water volume, so take it again after you add one. A snapshot with joints or water restores only into a world that has them: call `prepareJoints(world)` or `prepareWater(world)` first in a fresh world. The [browser replay runner](../reference/tools.md#replay-browsersts) checks recordings against another JavaScript engine.

Reference: [`createJoint`](../reference/api/physics.md#joints), [queries](../reference/api/physics.md#queries), [`EventQueue`](../reference/api/physics.md#events), [`CharacterController`](../reference/api/physics.md#character-controller).

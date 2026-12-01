# Physics: joints, queries, and replays

Connect bodies with breakable and motorized joints, run ray and shape queries, react to contact events, move players with `CharacterController`, render debug geometry, and replay simulations bit-for-bit (`zorzajs/physics`).

For world setup, bodies, shapes, filtering, and solver options, see [Physics](physics.md).

## Joints

`world.createJoint(def)` takes world-space `anchor` and `axis` at creation and returns a joint handle. Use `world.staticBody()` to anchor a body to the world.

```ts
import { box, chain, sphere } from 'zorzajs/physics';

const door = world.createBody({ shape: box(0.5, 1, 0.05), position: [5, 1.05, 0] });
const hinge = world.createJoint({
  type: 'hinge',
  bodyA: world.staticBody(),
  bodyB: door,
  anchor: [4.5, 1.05, 0],
  axis: [0, 1, 0],
  lower: -1.6,
  upper: 1.6,
  enableLimit: true,
  breakTorque: 20000,
});
world.setJointMotor(hinge, 1.0, 50); // 1 rad/s, max 50 N·m

const rope = chain(world, {
  start: [0, 8, 0],
  direction: [1, 0, 0],
  links: 10,
  linkRadius: 0.03,
  linkHalfLength: 0.1,
});
const lamp = world.createBody({ shape: sphere(0.2), position: [2.8, 8, 0], mass: 3 });
world.createJoint({
  type: 'ball',
  bodyA: rope.bodies[rope.bodies.length - 1],
  bodyB: lamp,
  anchor: [2.6, 8, 0],
});
```

| `type` | Constraint |
| --- | --- |
| `'fixed'` | Welds both bodies rigidly at `anchor` |
| `'ball'` | Shared `anchor`, free rotation |
| `'hinge'` | Rotation around `axis`, optional angle limits & motor |
| `'slider'` | Translation along `axis`, optional limits & motor |
| `'distance'` | Keeps anchor distance fixed or within `[lower, upper]`; `hertz` adds compliance |
| `'spring'` | Spring-damper (`hertz`, `dampingRatio`, `length`) |
| `'cone'` | Ball joint with `coneAngle` swing limit and `[twistLower, twistUpper]` twist limit |

**Joint API:** `setJointMotor`, `setJointLimits`, `setJointSpring`, `getJointValue`, `getJointAnchors(j, out)`, `getJointForce`, `getJointTorque`, `isJointBroken`, `destroyJoint`. Setting `breakForce` (N) or `breakTorque` (N·m) emits `EVENT_JOINT_BREAK` when exceeded. Destroying either attached body automatically destroys the joint and wakes the partner.

## Scene queries

Preallocate `RayHit`, `ShapeHit`, `PointHit`, `QueryFilter`, and output `Int32Array` buffers once at load:

```ts
import { PointHit, QueryFilter, RayHit, ShapeHit, capsule } from 'zorzajs/physics';

const filter = new QueryFilter();
filter.excludeBody = playerBody;
filter.mask = 0x0001;

const rayHit = new RayHit();
const sweep = new ShapeHit();
const nearest = new PointHit();
const overlaps = new Int32Array(64);
const probe = capsule(0.5, 0.3);

if (world.rayCast(0, 10, 0, 0, -1, 0, 20, rayHit, filter)) {
  // rayHit.body, rayHit.collider, rayHit.distance, rayHit.point, rayHit.normal, rayHit.triangle
}
if (world.shapeCast(probe, [0, 2, 0], [0, 0, 0, 1], 1, 0, 0, 5, sweep, filter)) {
  // sweep.distance, sweep.normal, sweep.startsOverlapping
}
const n = world.overlapShape(probe, [0, 2, 0], [0, 0, 0, 1], overlaps, filter); // collider handles
const m = world.overlapAabb(-1, 0, -1, 1, 2, 1, overlaps, null);
if (world.closestPoint(0, 3, 0, 2, nearest, filter)) {
  // nearest.point, nearest.normal, nearest.inside
}
```

- `QueryFilter` fields: `mask`, `excludeBody`, `excludeBody2`, `includeSensors` (`false`), `excludeStatic`, `excludeDynamic`.
- Pass unit direction vectors to `rayCast` and `shapeCast`.
- `shapeCast` and `closestPoint` skip triangle meshes and heightfields (`rayCast` supports all shapes, including `rayHit.triangle`).

## Events

`world.events` holds parallel typed arrays populated during `world.step(dt)` (up to `maxEvents`, default `4096`; overflow increments `dropped`):

- `type[i]`: `EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_END`, `EVENT_CONTACT_PERSIST` (opt-in via collider `events: { persist: true }` or `WorldOptions.persistEvents`), `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_JOINT_BREAK`.
- `colliderA[i]`, `colliderB[i]`, `bodyA[i]`, `bodyB[i]` (handles; for `EVENT_JOINT_BREAK`, `colliderA` holds the joint handle and `colliderB` is `0`).
- `point` (`3i`), `normal` (`3i`, A → B), `impulse[i]` (N·s, or break force/torque), `speed[i]` (impact speed: the fastest closing speed at the contact's points, read from the bodies' velocities between solver substeps; restitution bounces above `restitutionThreshold`, 0.2 m/s, of this same speed).

## Continuous collision detection (CCD)

Every body receives speculative contacts automatically. For thin or fast projectiles (bullets, thrown discs), enable `ccd: true` on `BodyDef` (or `world.setBullet(body, true)`) to run an uncapped post-step sweep against static and kinematic geometry and prevent tunneling.

## Character controller

`CharacterController` drives a kinematic capsule with collide-and-slide, slope limiting, ledge stepping, and ground snapping:

```ts
import { CharacterController } from 'zorzajs/physics';

const hero = new CharacterController(world, {
  radius: 0.3,
  halfHeight: 0.6,
  position: [0, 1.2, 0],
  maxSlope: 0.8,
  stepHeight: 0.3,
  skin: 0.01,
});

let vy = 0;
function update(dt: number): void {
  vy = hero.grounded ? (jumpPressed ? 5 : 0) : vy - 9.81 * dt;
  hero.move(moveX * 4 * dt, vy * dt, moveZ * 4 * dt, dt); // call before world.step
  world.step(dt);
}
```

Read `hero.position`, `hero.velocity`, `hero.grounded`, `hero.groundNormal`, and `hero.body`; teleport with `hero.setPosition(x, y, z)`.

## Builders and debug draw

- **Builders:** `stack`, `pyramid`, `chain`, `ragdoll`, `axisAngle(x, y, z, angle)`, `rotationFromTo(ax, ay, az, bx, by, bz)`.
- **Debug lines:** `debugDraw(world, outLines, outColors, DEBUG_SHAPES | DEBUG_CONTACTS | DEBUG_JOINTS | DEBUG_AABBS, maxTriangles = 2000)` writes `(x0, y0, z0, x1, y1, z1)` line segments into `outLines` and optional `0xRRGGBB` colors into `outColors`, returning the segment count.

## Determinism, snapshots, and replays

`src/physics/` uses only exact IEEE-754 arithmetic, `Math.sqrt`, and its own double-precision trig (enforced by `tools/check-architecture.ts`). Given identical initial numbers, simulations replay bit-for-bit across machines and JS engines (Node and Chrome).

Because native `Math.sin`/`Math.cos` can differ by 1 ULP between V8/OS builds, construct initial quaternions with `axisAngle()` (which uses the deterministic trig) or ship precomputed numbers.

```ts
const save = world.snapshot(); // exact state: poses, warm starts, broad-phase trees, handles, sleep
const hashes: number[] = [];

for (let i = 0; i < 600; i++) {
  world.fixedStep();
  world.events.clear();
  hashes.push(world.hash());
}

world.restore(save);
for (let i = 0; i < 600; i++) {
  world.fixedStep();
  world.events.clear();
  if (world.hash() !== hashes[i]) throw new Error(`diverged at step ${i}`);
}
```

Pass a preallocated `Uint8Array(world.snapshotSize)` to `world.snapshot(buf)` for zero-allocation rollback netcode or instant replay buffers.

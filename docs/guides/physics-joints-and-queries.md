# Physics: joints, queries, and replays

Covers joints, scene queries, contact events, continuous collision detection, `CharacterController`, setup builders, debug drawing, and bit-exact replays (`zorzajs/physics`). For world setup, bodies, and shapes, see [Physics](physics.md).

## Joints

`world.createJoint(def)` takes world-space `anchor` and `axis` at creation and returns a joint handle. Pass `world.staticBody()` when pinning a body to the world.

```ts
import { boxShape, chain, sphereShape } from 'zorzajs/physics';

const door = world.createBody({ shape: boxShape(1, 2, 0.1), position: [5, 1.05, 0] });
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
const lamp = world.createBody({ shape: sphereShape(0.2), position: [2.8, 8, 0], mass: 3 });
world.createJoint({
  type: 'ball',
  bodyA: rope.bodies[rope.bodies.length - 1],
  bodyB: lamp,
  anchor: [2.6, 8, 0],
});
```

| `type` | What it constrains |
| --- | --- |
| `'fixed'` | Welds both bodies rigidly at `anchor` |
| `'ball'` | Shared `anchor`, free rotation |
| `'hinge'` | Rotation around `axis`, with optional angle limits and motor |
| `'slider'` | Translation along `axis`, with optional limits and motor |
| `'distance'` | Holds anchor distance fixed or within `[lower, upper]`; `hertz` makes it soft |
| `'spring'` | Spring-damper (`hertz`, `dampingRatio`, `length`) |
| `'cone'` | Ball joint with `coneAngle` swing limit and `[twistLower, twistUpper]` twist limit |

Control joints at runtime with `setJointMotor`, `setJointLimits`, `setJointSpring`, `getJointValue`, `getJointAnchors(j, out)`, `getJointForce`, `getJointTorque`, `isJointBroken`, and `destroyJoint`. Setting `breakForce` (N) or `breakTorque` (N·m) breaks the joint and emits `EVENT_JOINT_BREAK` when exceeded. Destroying either attached body automatically destroys the joint and wakes the other body.

## Scene queries

Pass world-space endpoints to cast a ray or sweep a convex shape. A single-hit query returns the closest hit or `null`. Overlaps return collider handles.

```ts
import { capsuleShape } from 'zorzajs/physics';

const filter = { excludeBody: playerBody, mask: 0x0001 };
const ground = world.rayCast({ from: [0, 10, 0], to: [0, -10, 0], filter });
if (ground) placeMarker(ground.point, ground.normal);

const probe = capsuleShape(0.3, 1);
const sweep = world.shapeCast({ shape: probe, from: [0, 2, 0], to: [5, 2, 0], filter });
const touching = world.overlapShape({ shape: probe, position: [0, 2, 0], filter });
const nearby = world.overlapAabb({ min: [-1, 0, -1], max: [1, 2, 1] });
const nearest = world.closestPoint({ point: [0, 3, 0], maxDistance: 2, filter });
```

For repeated casts, keep the query object and set `out: new RayHit()`, `new ShapeHit()`, or `new PointHit()` once. The result is that record on a hit and `null` on a miss. For overlaps, supply a reusable `number[]` in `out` and each call replaces its contents. Shape casts and closest-point queries skip triangle meshes and heightfields. A ray can hit either and reports the triangle index.

`QueryFilter` supports `mask`, `excludeBody`, `excludeBody2`, `includeSensors` (`false`), `excludeStatic`, and `excludeDynamic`.

## Events and CCD

`world.events` holds parallel typed arrays filled during `world.step(dt)` (up to `maxEvents`, default `4096`; overflow increments `dropped`): `type` (`EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_END`, `EVENT_CONTACT_PERSIST` when opted in, `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_JOINT_BREAK`), `colliderA`, `colliderB`, `bodyA`, `bodyB` (for `EVENT_JOINT_BREAK`, `colliderA` holds the joint handle and `colliderB` is `0`), `point` (`3i`), `normal` (`3i`, A to B), `impulse` (N·s), and `speed`. `speed` is the impact speed: the fastest closing speed at the contact's points, read from the bodies' velocities between solver substeps. Restitution bounces above `restitutionThreshold` (0.2 m/s) of this same speed.

Every body gets speculative contacts automatically. For fast or thin objects like bullets or thrown discs, enable `ccd: true` on `BodyDef` (or `world.setBullet(body, true)`) to run an uncapped post-step sweep against static and kinematic geometry so they don't tunnel through walls.

## Character controller

`CharacterController` moves a kinematic capsule with collide-and-slide, slope limits, ledge stepping, and ground snapping. Ledge stepping respects the slope limit even when each individual step up a ramp would fit within `stepHeight`. It sweeps with `shapeCast`, so it collides with boxes and rounded shapes but passes through triangle-mesh and heightfield colliders: give walkable geometry box or convex colliders. Create one like this:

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

Read `hero.position`, `hero.velocity`, `hero.grounded`, `hero.groundNormal`, and `hero.body`, or teleport with `hero.setPosition(x, y, z)`.

## Builders and debug draw

Setup helpers exported from `zorzajs/physics`: `stack`, `pyramid`, `chain`, `ragdoll`, `axisAngle(x, y, z, angle)`, and `rotationFromTo(ax, ay, az, bx, by, bz)`.

To visualize colliders, contacts, or joints, call `debugDraw(world, outLines, outColors, DEBUG_SHAPES | DEBUG_CONTACTS | DEBUG_JOINTS | DEBUG_AABBS, maxTriangles = 2000)`. It writes `(x0, y0, z0, x1, y1, z1)` line segments into `outLines` and optional `0xRRGGBB` colors into `outColors`, returning the segment count.

## Determinism, snapshots, and replays

Keep the same engine build throughout a replay. The 0.7.2 changes to hinges, cone joints and locked joints can change existing trajectories. A hinge now carries its previous alignment impulse only in the two directions perpendicular to its current axis. This prevents a turning hinge from gaining energy as if it had a motor. On bodies with locked axes, the solver corrects hinge alignment and anchor separation together. A tilted body with a rotation lock responds to impulses according to its inertia about the remaining free axes. Cone joints now correct existing swing and twist violations even after relative motion stops. The solver applies a reaction at the anchor during the same rotation. A long arm may need more iterations to reach the angular limit. Attaching a collider also refreshes gyroscopic correction when it changes the body's inertia.

Use the [browser replay runner](../reference/tools.md#replay-browsersts) to check these cases against the recorded simulation and another JavaScript engine.

`src/physics/` sticks strictly to exact IEEE-754 arithmetic, `Math.sqrt`, and its own double-precision trig (enforced by `tools/check-architecture.ts`). Given identical starting numbers and engine versions, a simulation replays bit-for-bit identically across machines, Node, and Chrome.

Replay a recording on the same engine version if you need bit-identical hashes.

> [!IMPORTANT]
> Because native `Math.sin` and `Math.cos` can differ by 1 ULP across V8 builds, build starting quaternions with `axisAngle()` (which uses the module's deterministic trig) or ship precomputed numbers if you need cross-machine replays.

```ts
const save = world.snapshot(); // full state: poses, warm starts, broad-phase trees, handles, sleep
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

Pass a preallocated `Uint8Array(world.snapshotSize)` into `world.snapshot(buf)` for zero-allocation rollback buffers.

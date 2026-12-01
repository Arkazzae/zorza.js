# Physics

A 3D rigid-body engine for games: stable stacks, small fast objects, joints, a character controller, scene queries and results that replay bit for bit. It is a separate module (`src/physics/index.ts`, `zorzajs/physics` in a game that [installs the package](../start/installing.md)), written in TypeScript with no WebAssembly, that needs nothing from the renderer or the browser: it runs the same under Node. The module never draws. It writes poses, events and debug lines into arrays you provide. For someone adding physics to a game.

Units are metres, kilograms and seconds, with +Y up and a right-handed frame ([ARCHITECTURE.md §2](../../ARCHITECTURE.md#2-conventions)). Gravity defaults to (0, −9.81, 0). Rotations are unit quaternions `[x, y, z, w]`. Bodies, colliders and joints are integer handles that stop working when what they name is destroyed ([Handles](#handles)). All state lives in typed arrays, and once the scene exists a step allocates nothing. The contract, the measurements and the limits are in [ARCHITECTURE.md §12](../../ARCHITECTURE.md#12-physics-srcphysics).

## A first world

The world steps at its own fixed rate; the renderer draws at the display's. Each frame, advance the world by the frame's time, then copy the poses into the scene instances that show the bodies:

```ts
import { World, box, cylinder, axisAngle, RayHit, EVENT_CONTACT_BEGIN } from '../../src/physics/index.ts';

const world = new World();                                   // 1/60 s steps, 4 solver substeps, gravity −9.81 on Y

world.createBody({ type: 'static', shape: box(10, 0.5, 10), position: [0, -0.5, 0] });   // ground, top face at y = 0

const crate = box(0.5, 0.5, 0.5);                           // half extents: a 1 m crate
const bodies: number[] = [], instances: number[] = [];
for (let i = 0; i < 5; i++) {
  bodies.push(world.createBody({ shape: crate, mass: 20, position: [0, 0.5 + i * 1.01, 0], rotation: axisAngle(0, 1, 0, 0.2 * i) }));
  instances.push(scene.spawn('crate'));
}
const disc = cylinder(0.002, 0.02);                         // half height 2 mm, radius 2 cm, axis +Y
world.createBody({ shape: disc, mass: 0.01, position: [2, 1, 0], linearVelocity: [0, -3, 0], ccd: true });

const poses = new Float32Array(7 * 64);                     // x y z qx qy qz qw at 7 × body slot
const hit = new RayHit();

engine.start(scene, camera, (dt) => {
  world.step(dt);                                           // whole fixed steps; the remainder waits for the next call
  world.writeTransforms(poses, 7, 0, true);                 // interpolated between the last two steps
  for (let i = 0; i < bodies.length; i++) {
    const o = 7 * world.slotOf(bodies[i]);                  // the body's slot: where writeTransforms put it
    scene.setTransform(instances[i], poses[o], poses[o + 1], poses[o + 2], poses[o + 3], poses[o + 4], poses[o + 5], poses[o + 6], 1);
  }
  const ev = world.events;
  for (let k = 0; k < ev.count; k++) {
    if (ev.type[k] === EVENT_CONTACT_BEGIN && ev.speed[k] > 1) { /* a hard landing: bodies ev.bodyA[k], ev.bodyB[k] */ }
  }
  if (world.rayCast(0, 10, 0, 0, -1, 0, 20, hit)) { /* hit.body, hit.distance, hit.point, hit.normal */ }
});
```

A body handle and a scene instance handle are different numbers: keep the pairs yourself, as above. `writeTransforms` writes 7 floats per body at `offset + slot · stride` (position, then the quaternion), where `world.slotOf(body)` is the body's slot, while a scene slot holds 8 (position, scale, quaternion; [scenes and instances](scenes-and-instances.md)), so the poses are copied through `setTransform` rather than written into `scene.transforms` directly. `getPosition(body, out)` and `getRotation(body, out)` read one body without interpolation. Nothing in the loop allocates.

## Stepping

| Member | Meaning |
| --- | --- |
| `step(dt)` | Adds `dt · timeScale` seconds to an accumulator and runs as many fixed steps as fit, at most `maxStepsPerCall` (default 8; time beyond that is dropped). Clears `events` first, then collects the events of every fixed step it ran. |
| `fixedStep()` | Exactly one fixed step, ignoring the accumulator. It does not clear `events`: call `world.events.clear()` yourself. |
| `alpha` | The fraction of a fixed step left in the accumulator, used by `writeTransforms(…, true)`. |
| `time`, `stepCount` | Simulated seconds and fixed steps so far. |

`writeTransforms(out, stride = 7, offset = 0, interpolate = false)` writes the origin pose of every live body at `offset + slot · stride` and stops when `out` is full; it returns the number of body slots, one past the highest slot ever used. `slotOf(body)` gives a body's slot (−1 once it is destroyed): a fresh world hands out slots 0, 1, 2 … in creation order, and a destroyed body's slot goes to the next body created. With `interpolate`, awake bodies are placed between their last two steps by `alpha`. `writeMatrices(bodies, count, out, offset = 0)` writes 3×4 row-major matrices (rotation | origin, 12 floats, the GPU joint layout of §2) for the listed body handles, one after another; a destroyed body's 12 floats are left as they were.

## Bodies

`world.createBody(def)` returns a handle. Everything in `def` is optional; a body with a `shape` gets one collider, and a `compound` shape gets one collider per child.

| `BodyDef` field | Default | Meaning |
| --- | --- | --- |
| `type` | `'dynamic'` | `'dynamic'`, `'kinematic'` (moved by velocity, pushes dynamic bodies, is not pushed) or `'static'`. |
| `position`, `rotation` | origin, identity | Pose of the body origin. The rotation is normalised. |
| `shape`, `shapePosition`, `shapeRotation` | none, origin, identity | The collider's shape and its pose relative to the body. |
| `density`, `mass`, `centerOfMass` | 1000 kg/m³, from the shapes, from the shapes | `mass` overrides the shapes' mass and scales their inertia with it. |
| `friction`, `restitution` | 0.6, 0 | Per collider. |
| `frictionCombine`, `restitutionCombine` | `'geometric'`, `'max'` | `'average'`, `'min'`, `'max'`, `'multiply'` or `'geometric'`; of two colliders, the rule later in that list wins. |
| `rollingResistance`, `spinningResistance` | 0, 0 | Resistance to rolling and to spinning about the contact normal: the coefficient (a length, in metres) times the normal force caps the opposing torque. |
| `linearVelocity`, `angularVelocity` | zero | m/s and rad/s. Ignored on static bodies. |
| `linearDamping`, `angularDamping`, `gravityScale` | 0, 0, 1 | |
| `locks`, `planar` | none | `LOCK_TX`, `LOCK_TY`, `LOCK_TZ`, `LOCK_RX`, `LOCK_RY`, `LOCK_RZ` bits on world axes, or `planar: 'xy' \| 'xz' \| 'yz'` for a 2D game on the same solver. |
| `sensor` | `false` | The collider reports `EVENT_SENSOR_ENTER` and `EVENT_SENSOR_EXIT` and pushes nothing. |
| `category`, `mask`, `group` | 1, all bits, 0 | Filtering (below). |
| `events` | begin and end | `{ begin?, persist?, end? }`: which contact events the collider reports. |
| `allowSleep`, `awake`, `sleepThreshold` | `true`, `true`, the world's | |
| `ccd` | `false` | Continuous collision for a small fast body (below). |
| `gyroscopic` | `true` | Keeps world angular momentum while turning. |
| `userData`, `bodyUserData` | 0 | Numbers stored on the collider and on the body. |

`createBody` throws an `EngineError` (from `src/core/assert.ts`) for a position, velocity or mass that is not finite and for the zero quaternion, and when `maxBodies` is reached. Validate once, at creation: the step assumes valid data.

| `World` method | Meaning |
| --- | --- |
| `destroyBody(b)`, `isValid(b)` | Removes the body with its colliders, contacts and joints, and wakes what rested on it; false for a handle already dead. `isValid` is true while the body lives. |
| `slotOf(b)`, `colliderSlotOf(c)`, `jointSlotOf(j)` | The slot of a live handle, or −1: where `writeTransforms` puts the body, and the index into the read-only stores `world.bodies`, `world.colliders` and `world.joints`. |
| `isColliderValid(c)`, `isJointValid(j)`, `getColliderBody(c)` | A collider's or joint's handle is live until it is removed or destroyed, or its body is; `getColliderBody` is the collider's body handle (0 once dead). |
| `addCollider(b, shape, def?)`, `removeCollider(c)` | More colliders on one body; `ColliderDef` takes the material and filter fields above plus `position`, `rotation` and `events`. `addCollider` returns the collider's handle and throws for a dead body; `removeCollider` returns false for a dead collider. |
| `getPosition`, `getRotation`, `getCenterOfMass`, `getLinearVelocity`, `getAngularVelocity` | `(b, out)`, into any array; true, or false with `out` unchanged for a dead handle. |
| `getMass(b)`, `isAwake(b)` | |
| `setTransform(b, position, rotation?)` | Teleports the body origin and wakes it. |
| `setLinearVelocity`, `setAngularVelocity` | `(b, x, y, z)`. |
| `applyForce(b, fx, fy, fz, point?)`, `applyTorque(b, tx, ty, tz)` | Act during the next fixed step, then are cleared. `point` is a world point; without it, the centre of mass. |
| `applyImpulse(b, jx, jy, jz, point?)`, `applyAngularImpulse(b, jx, jy, jz)` | Change the velocity at once. |
| `moveKinematic(b, position, rotation \| null, dt)` | Sets a kinematic body's velocities so that it reaches the target pose in `dt` seconds. |
| `setGravityScale`, `setDamping(b, linear, angular)`, `setLocks(b, bits)`, `setBullet(b, on)` | `setBullet` switches continuous collision. |
| `wakeBody(b)`, `sleepBody(b)` | Wake or sleep the body's whole island. |

### Handles

Body, collider and joint handles have the shape of scene instance handles ([ARCHITECTURE.md §15](../../ARCHITECTURE.md#15-instance-lifecycle-and-attachments-srccorehandlets-srcrenderdynamic-drawsts-srcscene-srcanim)): a slot and a generation in one small integer, never 0. A handle dies when what it names is destroyed (`destroyBody`, `removeCollider`, `destroyJoint`; destroying a body also kills its colliders' and joints' handles), and it stays dead when the next creation reuses the slot: the new body gets a new handle, and the old one never reaches it. With a dead handle:

| Call | What happens |
| --- | --- |
| `isValid`, `isColliderValid`, `isJointValid`, `isAwake`, `isJointBroken` | false |
| `slotOf`, `colliderSlotOf`, `jointSlotOf`, `nextContactEdge` | −1 |
| `getMass`, `getJointValue`, `getJointForce`, `getJointTorque`, `getColliderBody` | 0 |
| `getPosition`, `getRotation`, `getCenterOfMass`, `getLinearVelocity`, `getAngularVelocity`, `getJointAnchors` | false, `out` unchanged |
| `setTransform`, `setLinearVelocity`, `setAngularVelocity`, the `apply…` calls, `moveKinematic`, `setGravityScale`, `setDamping`, `setLocks`, `setBullet`, `wakeBody`, `sleepBody`, `setJointMotor`, `setJointLimits`, `setJointSpring` | nothing |
| `destroyBody`, `removeCollider`, `destroyJoint` | nothing; they return false |
| `addCollider` on a dead body, `createJoint` with one | throw an `EngineError` |

So a game may keep the handle of a body that something else destroyed: every call through it is harmless, and `isValid` tells. The three kinds of handle are separate number spaces that overlap, so check a collider with `isColliderValid`, not `isValid`. A slot's handles repeat after `world.generationLimit` reuses of that slot (131 071 with the default capacities); a destroyed body's slot is the next one handed out, so a body destroyed and created again every frame repeats its handles after about 36 minutes at 60 Hz. Drop handles of what you destroy, or check them with `isValid` more often than that. `world.stats.generationWraps` counts the wraps.

## Shapes

Shapes are immutable geometry in their own frame. One shape may serve many bodies and worlds; material, filtering and the pose on a body belong to the collider.

| Function | Shape |
| --- | --- |
| `sphere(radius)` | |
| `box(hx, hy, hz, rounding = 0)` | Half extents. A rounded box keeps the outer size you ask for. |
| `capsule(halfHeight, radius)` | Along local +Y; `halfHeight` is half the straight part. |
| `cylinder(halfHeight, radius, rounding = 0)` | Along local +Y. Thin discs (a few millimetres) are a case the narrow phase handles specially. |
| `convexHull(points, rounding = 0)` | From a point cloud (x y z …), built with `buildHull(points)`; `hullFromData(hull, rounding)` reuses a built hull. Throws on fewer than 4 points or points without volume. |
| `compound(children)` | `{ shape, position?, rotation?, …material }` per child. |
| `plane(nx, ny, nz, offset = 0)` | Static or kinematic bodies only: the half-space n·x ≤ offset is solid. |
| `triangleMesh(vertices, indices, { activeEdgeAngle = 0.05, leafSize = 4 })` | Static or kinematic bodies only. One-sided triangles in a bounding-volume hierarchy; edges flatter than `activeEdgeAngle` (radians) take the face normal, so bodies slide over seams. |
| `heightfield(cols, rows, heights, cellX, cellZ)` | Static or kinematic bodies only. Sample (i, k) is `heights[k · cols + i]`, at x = i · cellX, z = k · cellZ from the shape's origin; each cell is two triangles. |

## Filtering and sensors

Two colliders with the same non-zero `group` always collide when the group is positive and never when it is negative (a ragdoll's parts share a negative group). Otherwise they collide when each one's `category` has a bit in the other's `mask`. Colliders of one body never collide; two static or kinematic bodies never collide; a sensor sees non-sensor colliders on moving bodies only. Two bodies joined by a joint do not collide unless the joint sets `collideConnected`.

## Joints

`world.createJoint(def)` returns a joint handle. Anchors and axes are given in world space at creation; the joint keeps them in each body's frame.

```ts
import { box, sphere, chain } from '../../src/physics/index.ts';

const door = world.createBody({ shape: box(0.5, 1, 0.05), position: [5, 1.05, 0] });
const hinge = world.createJoint({
  type: 'hinge', bodyA: world.staticBody(), bodyB: door, anchor: [4.5, 1.05, 0], axis: [0, 1, 0],
  lower: -1.6, upper: 1.6, enableLimit: true, breakTorque: 20000,
});
world.setJointMotor(hinge, 1.0, 50);                                       // 1 rad/s, at most 50 N·m
const rope = chain(world, { start: [0, 8, 0], direction: [1, 0, 0], links: 10, linkRadius: 0.03, linkHalfLength: 0.1 });
const lamp = world.createBody({ shape: sphere(0.2), position: [2.8, 8, 0], mass: 3 });   // the chain ends at x = 2.6
world.createJoint({ type: 'ball', bodyA: rope.bodies[rope.bodies.length - 1], bodyB: lamp, anchor: [2.6, 8, 0] });
```

| `type` | Keeps |
| --- | --- |
| `'fixed'` | Both bodies welded at the anchor. |
| `'ball'` | The anchor shared; free rotation. |
| `'hinge'` | Rotation about `axis` only; angle limits and a motor. |
| `'slider'` | Translation along `axis` only, no rotation; limits and a motor. |
| `'distance'` | The distance between `anchorA` and `anchorB` (default: the current one), or between `lower` and `upper` with a limit; `hertz` makes it soft. |
| `'spring'` | A spring–damper (`hertz`, `dampingRatio`) towards `length`. |
| `'cone'` | A ball joint whose swing stays within `coneAngle` of `axis` and whose twist stays within `twistLower`…`twistUpper`. |

`bodyA` and `bodyB` are body handles of two different live bodies. Other `JointDef` fields: `anchor` (default bodyB's origin), `axis` (default +X), `motorSpeed`, `maxMotorForce`, `enableMotor`, `breakForce` and `breakTorque` (newtons and newton-metres; the joint breaks and raises `EVENT_JOINT_BREAK`), `collideConnected`, `userData`. Methods: `setJointMotor(j, speed, maxForce, enable = true)`, `setJointLimits(j, lower, upper, enable = true)`, `setJointSpring(j, hertz, dampingRatio, length?)`, `getJointValue(j)` (hinge angle, slider translation, cone twist or anchor distance), `getJointAnchors(j, out)` (A's then B's world anchor), `getJointForce(j)`, `getJointTorque(j)`, `isJointBroken(j)`, `destroyJoint(j)`. A broken joint holds nothing but stays until `destroyJoint`; a joint is destroyed with either of its bodies (no break event), and the body at the other end is woken. `world.staticBody()` is a static body at the origin to join things to the world.

## Queries

Queries walk the broad phase and write into hit records you allocate once.

```ts
import { capsule, QueryFilter, ShapeHit, PointHit } from '../../src/physics/index.ts';

const filter = new QueryFilter();
filter.excludeBody = cartBody;
filter.mask = 0x0001;
const sweep = new ShapeHit(), near = new PointHit();
const overlaps = new Int32Array(64);
const probe = capsule(0.5, 0.3);
if (world.shapeCast(probe, [0, 2, 0], [0, 0, 0, 1], 1, 0, 0, 5, sweep, filter)) { /* sweep.distance, sweep.normal, sweep.startsOverlapping */ }
const n = world.overlapShape(probe, [0, 2, 0], [0, 0, 0, 1], overlaps, filter);  // colliders, n of them
const m = world.overlapAabb(-1, 0, -1, 1, 2, 1, overlaps, null);
if (world.closestPoint(0, 3, 0, 2, near, filter)) { /* near.point, near.normal, near.inside */ }
```

| Method | Answers |
| --- | --- |
| `rayCast(ox, oy, oz, dx, dy, dz, maxDistance, hit: RayHit, filter?)` | The first hit along a unit direction: `hit`, `collider` and `body` (handles), `distance`, `point`, `normal`, `triangle` (mesh and heightfield hits). |
| `shapeCast(shape, position, rotation, dx, dy, dz, maxDistance, hit: ShapeHit, filter?)` | The first hit of a convex shape swept along a unit direction; `startsOverlapping` when it starts inside something. |
| `overlapShape(shape, position, rotation, out: Int32Array, filter?)` | The handles of the colliders a convex shape overlaps; returns how many it wrote (at most `out.length`). `getColliderBody(c)` gives each one's body. |
| `overlapAabb(minX, minY, minZ, maxX, maxY, maxZ, out, filter?)` | The handles of the colliders whose boxes overlap the box. |
| `closestPoint(x, y, z, maxDistance, hit: PointHit, filter?)` | The nearest surface point within `maxDistance`, its outward normal, and whether the point is `inside`. |

`QueryFilter` fields: `mask` (matched against each collider's category), `excludeBody` and `excludeBody2` (body handles; 0, the default, for none, and a dead handle excludes nothing), `includeSensors` (default `false`), `excludeStatic`, `excludeDynamic`. `shapeCast` and `closestPoint` skip meshes and heightfields.

## Events

`world.events` is an `EventQueue` of parallel arrays, filled by the fixed steps of the last `step(dt)`: `type`, `colliderA`, `colliderB`, `bodyA`, `bodyB` (handles, taken when the event was raised: a body destroyed since leaves a dead handle there, never the handle of the body that took its slot), `point` (3 per event), `normal` (3 per event, from A to B), `impulse` (total normal impulse over the step in N·s; for a joint break, the force or torque that broke it) and `speed` (approach speed when a contact began), for `count` events.

| Type | When |
| --- | --- |
| `EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_END` | Two colliders start or stop touching. |
| `EVENT_CONTACT_PERSIST` | Every step they keep touching, for colliders created with `events: { persist: true }`, or for all with the world option `persistEvents`. |
| `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT` | A collider enters or leaves a sensor. |
| `EVENT_JOINT_BREAK` | A joint broke; its handle is in `colliderA` (and 0 in `colliderB`). |

The queue holds `maxEvents` (default 4 096); events beyond it are counted in `dropped`.

## Continuous collision

Every body gets speculative contacts sized by how far it can move in the step, which stop most fast bodies at the first surface. A body created with `ccd: true` (or switched with `setBullet`) has no cap on that distance, and after each step it is also swept from its start pose to its end pose against static and kinematic geometry; if it would have passed through something it is put back at the time of impact, keeping its velocity. Use it for small fast bodies: bullets, thin discs thrown hard, a fast spinning plank.

## The character controller

`new CharacterController(world, { radius, halfHeight, position, maxSlope = 0.8, stepHeight = 0.3, skin = 0.01, mask? })` is a kinematic capsule moved by shape casts with collide-and-slide: it walks up slopes up to `maxSlope` radians, slides along walls, steps onto ledges up to `stepHeight`, snaps down to the ground on gentle descents and pushes dynamic bodies through its kinematic body.

```ts
import { CharacterController } from '../../src/physics/index.ts';

const hero = new CharacterController(world, { radius: 0.3, halfHeight: 0.6, position: [0, 1.2, 0], maxSlope: 0.8, stepHeight: 0.3 });
let fall = 0;
function update(dt: number): void {
  fall = hero.grounded ? (input.jump ? 5 : 0) : fall - 9.81 * dt;
  hero.move(input.x * 4 * dt, fall * dt, input.z * 4 * dt, dt);          // before world.step
  world.step(dt);
}
```

`move(dx, dy, dz, dt)` returns the distance moved. Read `position`, `velocity`, `grounded` and `groundNormal`; `setPosition(x, y, z)` teleports; `body` is its kinematic body. Gravity and jumping are yours, as above.

## Helpers

Set-up helpers in `src/physics/builders.ts`, exported from the entry: `stack(world, shape, count, base, halfHeight, def?, gap?)`, `pyramid(world, rows, h, base, def?, gap?)` (cubes in the XY plane), `chain(world, { start, direction?, links, linkRadius, linkHalfLength, anchor?, def? })` (capsules on ball joints), `ragdoll(world, position, scale = 1, def?, group = -7331)` (eleven parts facing −Z on cone and hinge joints), `axisAngle(x, y, z, angle)` and `rotationFromTo(ax, ay, az, bx, by, bz)`.

`debugDraw(world, out: Float32Array, colors: Uint32Array | null, flags, maxTriangles = 2000)` writes line segments (x0 y0 z0 x1 y1 z1) for `DEBUG_SHAPES`, `DEBUG_AABBS`, `DEBUG_CONTACTS` and `DEBUG_JOINTS`, with one `0xRRGGBB` colour per segment from `DEBUG_COLORS` when `colors` is given, and returns the segment count. It stops when `out` is full.

## Determinism and replays

The same inputs give the same state, bit for bit, on every machine and in every JavaScript engine: the step uses only `+ − × ÷`, `Math.sqrt` and the `Math` functions whose results are exactly specified, and every loop runs in a fixed order. `node tools/check-architecture.ts` rejects anything else in `src/physics/`. The set-up helpers (`axisAngle`, `chain`, `ragdoll`, the character controller, `triangleMesh`, `debugDraw`) use the module's own arithmetic sine and cosine for the same reason.

That covers what the module computes, not what you hand it. `Math.sin`, `Math.cos`, `Math.atan2`, `Math.hypot` and `Math.pow` are not required to round the same everywhere, and they do not: Node 26 (V8 14.6) and Chrome 158 return different last bits for about 3 % of the sines and cosines we compared, enough to make two runs of a pile diverge. Build start rotations with `axisAngle` or ship them as numbers.

```ts
const start = world.snapshot();                                            // the whole state, bit for bit
const hashes: number[] = [];
for (let i = 0; i < 600; i++) { world.fixedStep(); world.events.clear(); hashes.push(world.hash()); }
world.restore(start);
for (let i = 0; i < 600; i++) { world.fixedStep(); world.events.clear(); if (world.hash() !== hashes[i]) throw new Error(`replay diverged at step ${i}`); }
```

`hash()` is a 32-bit FNV-1a of every body's pose, velocity and sleep state. `snapshot(out?)` copies the complete simulation state, including warm-start impulses, the broad-phase trees, free lists, handle generations and sleep timers, into `out` (`snapshotSize` bytes) or a new array; `restore(buf)` brings the same world back to it: handles live at the snapshot live again, later ones are dead, and the same calls hand out the same handles. A snapshot belongs to the world that took it (same shapes).

## World options

`new World(options)`; all optional. The most used:

| `WorldOptions` field | Default | Meaning |
| --- | --- | --- |
| `gravity`, `timestep` | (0, −9.81, 0), 1/60 s | |
| `substeps`, `collisionSubsteps`, `iterations` | 4, 2, 1 | Solver substeps per fixed step, shared out between the collision passes; velocity iterations per substep. |
| `maxStepsPerCall`, `timeScale` | 8, 1 | |
| `maxBodies`, `maxColliders`, `maxJoints`, `maxEvents` | 4 096, 2 × bodies, 1 024, 4 096 | Fixed capacities: creating a body, collider or joint beyond them throws, and events beyond `maxEvents` are dropped and counted. Contact and manifold storage (`maxContacts`, `maxManifolds`) start from a default and grow when full, so no pair is ever dropped. |
| `enableSleep`, `sleepThreshold`, `timeToSleep`, `sleepDamping` | `true`, 0.05 m/s, 0.5 s, 0.3 | An island sleeps when all its bodies stay below the threshold (angular speed × extent included) and in place for `timeToSleep`; a body quiet for 60 % of that loses `sleepDamping` of its velocity per step. |
| `contactMode`, `supportPass` | `'rigid'`, `true` | Below. `'soft'` (spring contacts) and `'ngs'` (position projection) are the alternatives. |
| `contactSlop`, `maxPushVelocity`, `contactHertz`, `contactDampingRatio` | 10 µm, 1 m/s, 30, 10 | Overlap deeper than the slop is pushed out at most this fast. |
| `speculativeDistance`, `maxSpeculativeDistance`, `aabbMargin` | 2 mm, 0.25 m, 5 cm | Length tolerances: absolute, tuned for objects from about 1 cm to 10 m. Scale them for a much smaller or larger world. |
| `restitutionThreshold`, `touchSlop` | 0.2 m/s, 0.5 mm | No bounce below the approach speed; separation that still counts as touching. |
| `maxLinearSpeed`, `maxAngularSpeed` | 400 m/s, 200 rad/s | |
| `persistEvents` | `false` | Persist events for every touching pair. |

`world.config` holds every resolved value; `config.ts` documents the rest.

## How it works

- **A fixed step** (1/60 s) runs two collision passes. Each updates the broad phase and the narrow phase on the pairs near each other, runs two solver substeps, then writes back poses, continuous collision and contact events. Islands and sleep are decided once per step.
- **Broad phase:** two dynamic AABB trees, one for static and one for moving colliders. Leaves are padded by a quarter of the shape's thickness (at most 5 cm) plus the body's speculative distance, so thin bodies pair only with close neighbours.
- **Narrow phase:** analytic routines for sphere pairs, capsule pairs and convex–plane, separating axes for box–box, the intersection of the two discs for cylinder cap on cap, GJK and EPA with face snapping, clipping and reduction to four points for the rest. Manifold points keep feature ids, so an impulse carries over from step to step.
- **Contacts** (`contactMode: 'rigid'`): rigid non-penetration rows, each manifold solved as a block. Overlap deeper than the slop is pushed out within the substep at a rate set by `contactHertz` and capped at `maxPushVelocity`; a relax pass then removes the push velocity again, so pushing adds no momentum. A support pass walks the resting contacts upwards from the ground and stops any remaining approach of each upper body, so tall stacks and heavy-on-light stacks do not sink.
- **Sleeping** is per island; touching a sleeping island wakes that island only. Overlap still being pushed out keeps a body awake for at most 2 s.

## Profiling

`world.setClock(() => performance.now())` makes each fixed step add the time of each phase to `world.timings`, indexed by `PHASE_BROAD`, `PHASE_NARROW`, `PHASE_SOLVER`, `PHASE_POSITIONS`, `PHASE_EVENTS`, `PHASE_ISLANDS` and `PHASE_SLEEP` (names in `PHASE_NAMES`). `world.counters` accumulates the work done, which is deterministic: narrow-phase pair calls (`COUNT_NARROW`), constraints prepared (`COUNT_CONSTRAINTS`), constraint visits in the velocity passes (`COUNT_VISITS`) and passes (`COUNT_PASSES`). Neither is simulation state. `world.stats` returns body, awake, collider, contact, manifold, constraint and joint counts and `generationWraps` in a new object on every read, so read it for a report, not every frame. `node tools/bench-physics.ts` prints all of them per phase of a run ([tools](../reference/tools.md#bench-physicsts)).

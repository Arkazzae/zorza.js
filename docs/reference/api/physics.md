# Physics API (`zorzajs/physics`)

`zorzajs/physics` simulates 3D rigid bodies in metres, kilograms, seconds and radians, with +Y up. It runs in browsers and Node.

```ts
import { World, boxShape, sphereShape } from 'zorzajs/physics';

const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
const ball = world.createBody({ shape: sphereShape(0.5), position: [0, 5, 0] });
world.step(1 / 60);
const height = ball.position.y;
```

A replay gives the same bits on every machine with the same version: see `hash` and `snapshot` below. A wrong argument throws an `EngineError` whose message names the right form.

## World

`new World(options?: WorldOptions)` makes an empty world. Its stores are allocated at once; stepping allocates nothing.

| Member | Type | What it does |
| --- | --- | --- |
| `createBody(def?)` | `Body` | Creates a body from a [`BodyDef`](#bodydef). Throws past `maxBodies`, for a number that is not finite and for a zero quaternion. |
| `body(id)` | `Body \| null` | The object of a live body id, as events and stores carry it; null for a removed body. |
| `staticBody()` | `Body` | A shared static body without colliders, for joints to the world. Made again after its removal. |
| `colliderBody(id)` | `Body \| null` | The body a live collider id belongs to. |
| `step(dt)` | `void` | Clears `events`, then runs fixed steps for `dt · timeScale` seconds, at most `maxStepsPerCall`. Time past them is dropped. |
| `fixedStep()` | `void` | Runs one fixed step. Keeps `events`. |
| `time` | `number` | Simulated seconds. |
| `stepCount` | `number` | Fixed steps run. |
| `alpha` | `number` | How far the last `step(dt)` got between two fixed steps, 0 to 1; interpolated poses use it. |
| `events` | `EventQueue` | The events of the last `step(dt)`. See [Events](#events). |
| `joints` | `JointStore \| null` | The joint store; null before the first joint. |
| `waters` | `WaterStore \| null` | The water store; null before the first volume. |
| `slotOf(id)` | `number` | The slot of a live body id, the index of its entries in `bodies`; −1 for a removed body. |
| `colliderSlotOf(id)` | `number` | The slot of a live collider id; −1 otherwise. |
| `writePose(id, out, interpolate?)` | `boolean` | Writes x, y, z, qx, qy, qz, qw. False for a removed body, `out` untouched. |
| `writeTransforms(out, stride?, offset?, interpolate?)` | `number` | Writes each body's pose at `offset + slot · stride` (stride 7). Returns one past the highest slot used. |
| `writeMatrices(ids, count, out, offset?)` | `void` | Writes a 3×4 row-major matrix, 12 numbers, for each listed body. A removed body's numbers stay. |
| `hash()` | `number` | A 32-bit hash of the poses, velocities, sleep states and water volumes. |
| `snapshot(out?)` | `Uint8Array` | Copies the whole state into `out`, or into a new buffer. `out` may be longer than `snapshotSize`. |
| `snapshotSize` | `number` | Bytes a snapshot takes now. Grows with the contact storage, the first joint and the first water volume. |
| `restore(buf)` | `void` | Restores a snapshot of this world. Throws, changing nothing, for another layout, a short buffer, or joints or water the world has no store for. |
| `nextContactEdge(id, edge)` | `number` | Walks a body's contacts: start with −2, −1 ends. Contact `edge >> 1` of `contacts`. |
| `setClock(fn)` | `void` | Turns on per-phase timing with a clock in ms, such as `() => performance.now()`; null turns it off. |
| `timings` | `Float64Array` | Milliseconds per `PHASE_*` of the last step. |
| `counters` | `Float64Array` | Work counted per `COUNT_*`, the same on every machine. |
| `stats` | `WorldStats` | A summary built at each read. Not for frame code. |
| `bodies`, `colliders`, `contacts` | stores | Typed arrays indexed by slot, for tools that read many bodies at once. |

Call `snapshot`, `restore` and `world.events.clear()` outside contact listeners. All three throw inside a listener. Clearing the queue between `fixedStep()` calls also resets the delivery position.

Removing a body inside a listener stops further callbacks on that body. The other body can still receive the event with `hit.other === null`. If a listener throws, the exception reaches the caller and delivery of that batch stops. The completed tick still counts. A later `step(0)` can finish any unused ticks within the original `maxStepsPerCall` limit.

To recover the original body, joint and water volume objects, pass the exact `Uint8Array` returned by `snapshot` back to the same world. Reusing the view for another snapshot replaces that association. A copy (`slice()`) or another view (`subarray()`) restores simulation data and matches objects by id. If a rollback has reassigned an id, the matching body can have different listeners and `userData`. The bytes contain neither.

The queries are in [Queries](#queries).

## WorldOptions

<!-- members: zorzajs/physics WorldOptions -->
| Field | Default | What it sets |
| --- | --- | --- |
| `gravity` | `[0, -9.81, 0]` | Gravity, m/s². |
| `timestep` | `1 / 60` | One fixed step, s, above 0. |
| `maxStepsPerCall` | `8` | Fixed steps one `step(dt)` runs at most. |
| `timeScale` | `1` | Multiplies `dt`; 0 pauses. |
| `substeps` | `4` | Solver substeps per fixed step. |
| `collisionSubsteps` | `2` | Narrow-phase passes per fixed step. |
| `iterations` | `1` | Solver iterations per substep. |
| `maxBodies` | `4096` | Live bodies at most; one more throws. |
| `maxColliders` | `2 × maxBodies` | Live colliders at most. |
| `maxJoints` | `1024` | Live joints at most. |
| `maxWaters` | `16` | Live water volumes at most, 0 to 32. |
| `maxEvents` | `4096` | Events one step keeps. |
| `maxContacts` | the largest of 1024, 12 × `maxBodies` and 4 × `maxColliders` | Contact pairs reserved; the store grows past it. |
| `maxManifolds` | the larger of 1024 and 8 × `maxBodies` | Manifolds reserved; the store grows past it. |
| `enableSleep` | `true` | Whether resting islands sleep. |
| `sleepThreshold` | `0.05` | Speed below which a body gathers sleep time, m/s. |
| `timeToSleep` | `0.5` | Rest an island needs before it sleeps, s. |
| `restitutionThreshold` | `0.2` | Approach speed below which nothing bounces, m/s. |
| `persistEvents` | `false` | Writes `EVENT_CONTACT_PERSIST` for every touching pair. |
| `maxLinearSpeed` | `400` | Fastest linear speed, m/s. |
| `maxAngularSpeed` | `200` | Fastest angular speed, rad/s. |
| `contactMode` | `'rigid'` | The contact solver: `'rigid'`, `'soft'` or `'ngs'`. |
| `contactSlop` | `0.00001` | Overlap left without pushing, m. |
| `maxPushVelocity` | `1` | Fastest push-out of overlapping bodies, m/s. |
| `speculativeDistance` | `0.002` | Gap within which contacts are made ahead of impact, m. |
| `maxSpeculativeDistance` | `0.25` | Cap on a fast body's speculative gap, m. |
| `aabbMargin` | `0.05` | Cap on a collider's broad-phase margin, m. A moving body's box also reaches 5 steps ahead along its velocity, at most 20 times this. |
| `touchSlop` | `0.0005` | Gap that counts as touching for events, m. |

The defaults suit objects from 1 cm to 10 m. For finer control of the solver, pass these settings in the same options object.

<!-- members: zorzajs/physics WorldOptions -->
| Solver field | Default | What it sets |
| --- | --- | --- |
| `relaxIterations` | `1` | Minimum unbiased passes per substep. |
| `maxRelaxIterations` | `16` | Maximum passes while contact velocities are still changing. |
| `relaxTolerance` | `0.005` | Fraction of gravity times substep duration below which a velocity change counts as settled. |
| `relaxBudget` | `4096` | Extra constraints the adaptive solver can process per substep. |
| `contactHertz` | 30, or 0 with `contactMode` `'ngs'` | Frequency of the contact correction, Hz. |
| `contactDampingRatio` | `10` | Damping ratio for contact correction. |
| `jointHertz` | `60` | Frequency of joint drift correction, Hz. |
| `jointDampingRatio` | `2` | Damping ratio for joint drift correction. |
| `faceTolerance` | `0.0002` | Extra separation needed to switch the contact face, m. |
| `matchDistance` | `0.005` | Distance within which a new contact can reuse an old impulse after a feature change, m. |
| `softnessBlend` | `0` | Fraction of the previous impulse protected from decay in a soft contact, from 0 to 1. |
| `speculativeScale` | `0.25` | Fraction of body thickness used for the contact gap, capped by `speculativeDistance`. |
| `sleepDamping` | `0.3` | Fraction of velocity removed per step after resting for 60% of `timeToSleep`. Excludes bodies with joints. |
| `blockSweeps` | `4` | Gauss–Seidel sweeps over a manifold's points per solver pass. |
| `baumgarte` | `0.2` | Fraction of overlap removed per position pass in `'ngs'` mode. |
| `supportPass` | `true` | In `'rigid'` mode, corrects the remaining approach speed in resting stacks from the ground up. |
| `positionIterations` | `3` | Position passes per fixed step in `'ngs'` mode. |
| `maxCorrection` | `0.02` | Maximum position correction per pass, m. |
| `jointSubstepProjection` | `2` | Joint projection passes after each substep's position update. |
| `jointPasses` | `4` | Extra velocity passes over joints per substep. |
| `jointIterations` | `3` | Joint drift projection passes per fixed step. |
| `jointBaumgarte` | `0.5` | Fraction of joint drift removed per projection pass. |

## Body

`world.createBody()` returns a `Body`. Once removed, a body reads zeros and ignores writes; `alive` is false.

| Member | Type | What it does |
| --- | --- | --- |
| `id` | `number` | The body's handle in events, stores, `writeTransforms` and `world.body(id)`. |
| `world` | `World` | The world the body is in. |
| `userData` | `unknown` | Yours; the engine never reads it. Keep the game's own object here to reach it from `hit.other`. Default `null`. |
| `alive` | `boolean` | Whether the body is in its world. |
| `position` | `BodyVector` | Origin, m. A write teleports the body and wakes it. |
| `velocity` | `BodyVector` | Linear velocity of the centre of mass, m/s. A write wakes the body unless it is zero. When colliders come or go, it becomes that of the new centre. |
| `angularVelocity` | `BodyVector` | Angular velocity about the world axes, rad/s. |
| `quaternion` | `BodyQuaternion` | Turn as x, y, z, w. `set()` turns the body about its origin. |
| `rotation` | `BodyRotation` | `rotation.set(x, y, z, order?)` turns by angles in radians. Reading one angle throws. |
| `type` | `BodyType` | `'dynamic'`, `'kinematic'` or `'static'`. |
| `mass` | `number` | kg; 0 for static and kinematic bodies. |
| `awake` | `boolean` | False while it sleeps. Writing true wakes its island; false puts it to sleep. |
| `gravityScale` | `number` | Multiplies gravity for this body. A write wakes it. |
| `linearDamping` | `number` | 1/s, 0 or more. |
| `angularDamping` | `number` | 1/s, 0 or more. |
| `locks` | `number` | `LOCK_*` bits. A write zeroes the locked velocities and wakes the body. |
| `ccd` | `boolean` | Continuous collision against every body. |
| `applyImpulse(x, y, z, point?)` | `void` | Changes the velocity at once by an impulse in N·s, at a world point or the centre of mass. |
| `applyForce(x, y, z, point?)` | `void` | Adds a force in N to the next fixed step. |
| `applyTorque(x, y, z)` | `void` | Adds a torque in N·m to the next fixed step. |
| `applyAngularImpulse(x, y, z)` | `void` | Changes the angular velocity at once, N·m·s. |
| `moveKinematic(position, quaternion, dt)` | `void` | Gives a kinematic body the velocities that reach the pose in `dt` s. `quaternion` may be null. |
| `addCollider(def)` | `number` | Adds a collider from a [`ColliderDef`](#colliderdef) and returns its id. Throws on a removed body. |
| `removeCollider(id)` | `boolean` | Removes one of this body's colliders. |
| `removeColliders(ids)` | `number` | From 0.9.0. Removes several at once, with one mass update. Ignores ids that are not this body's. Returns how many it removed. |
| `hasCollider(id)` | `boolean` | Whether `id` is a live collider of this body. |
| `remove()` | `boolean` | Removes the body with its colliders and joints. False when it was gone already. |
| `on(event, fn)` | `void` | Calls `fn(hit)` after the fixed step of a `'contact'`, `'contactEnd'`, `'enter'` or `'exit'`. Another name throws. |
| `off(event, fn)` | `void` | Removes a listener. |

`BodyVector` has `x`, `y` and `z`, `set(x, y, z)` and `toArray(out, offset?)`; the reads allocate nothing. A listener's `hit` is a [`ContactHit`](#contacthit), reused for every call.

## BodyDef

For the initial shapes, `BodyDef` also accepts the material, collision filters, sensor flag, `userData` and `events` in [ColliderDef](#colliderdef).

<!-- members: zorzajs/physics BodyDef; omit: density, friction, restitution, rollingResistance, spinningResistance, frictionCombine, restitutionCombine, sensor, category, mask, group, userData, events -->
| Field | Default | What it sets |
| --- | --- | --- |
| `type` | `'dynamic'` | How the body moves. |
| `position` | `[0, 0, 0]` | Origin, m. |
| `quaternion` | `[0, 0, 0, 1]` | Turn as x, y, z, w. |
| `rotation` | `[0, 0, 0, 'XYZ']` | Angles in radians and their order. Four numbers throw. |
| `velocity` | `[0, 0, 0]` | m/s. |
| `angularVelocity` | `[0, 0, 0]` | rad/s. |
| `shape` | none | The first collider's shape. A compound makes one collider per child. |
| `shapePosition` | `[0, 0, 0]` | The shape's offset in the body frame, m. |
| `shapeQuaternion` | `[0, 0, 0, 1]` | The shape's turn in the body frame. |
| `mass` | from the shapes and density | Total mass, kg; overrides `density`. |
| `centerOfMass` | the shapes' centroid | The point it turns about, body frame, m. |
| `linearDamping` | `0` | 1/s. |
| `angularDamping` | `0` | 1/s. |
| `gravityScale` | `1` | Multiplies gravity. |
| `locks` | `0` | `LOCK_TX`, `LOCK_TY`, `LOCK_TZ`, `LOCK_RX`, `LOCK_RY`, `LOCK_RZ` bits. |
| `planar` | none | `'xy'`, `'xz'` or `'yz'` keeps the body in that plane. |
| `allowSleep` | `true` | Whether it may sleep. |
| `awake` | `true` | Whether it starts awake. |
| `ccd` | `false` | Continuous collision. |
| `gyroscopic` | `true` | Keeps angular momentum as the body turns. |
| `sleepThreshold` | the world's `sleepThreshold` | Speed below which it gathers sleep time, m/s. |
| `buoyancySlices` | `1` | Slices for buoyancy on curved water, 1 to 4. |

The first collider's material fields below go in the same object.

Keep the largest principal moment of inertia within 10¹² times the smallest. A long thin shape or a `centerOfMass` far from the colliders can exceed this ratio. The development build warns when it detects this. Reduce the offset or widen the shape.

In the [sphere test](../../development/plan-0.8.0.md#sphere-diagnostic), the 95th percentile of relative angular velocity error stayed below 2⁻⁵² times the ratio. This describes the sample as a whole. Individual impulses can give much larger errors and even reverse the spin at a ratio of 10¹⁶.

## ColliderDef

`body.addCollider(def)` takes a `shape` and the fields below. `createBody` takes the same material fields for its first collider.

<!-- members: zorzajs/physics ColliderDef -->
| Field | Default | What it sets |
| --- | --- | --- |
| `shape` | required | The collider's shape. |
| `position` | `[0, 0, 0]` | Offset in the body frame, m. |
| `quaternion` | `[0, 0, 0, 1]` | Turn in the body frame. |
| `density` | `1000` | kg/m³; a sensor adds no mass. |
| `friction` | `0.6` | Coefficient, 0 or more. |
| `restitution` | `0` | Bounciness, 0 to 1. |
| `frictionCombine` | `'geometric'` | How a pair combines frictions. |
| `restitutionCombine` | `'max'` | How a pair combines restitutions. |
| `rollingResistance` | `0` | m; the torque against rolling is at most this times the normal force. |
| `spinningResistance` | `0` | m; the same about the normal. |
| `sensor` | `false` | Reports `enter` and `exit` and pushes nothing. |
| `category` | `1` | The collider's bits. |
| `mask` | `0xffffffff` | The categories it meets. |
| `group` | `0` | Above 0 a shared group always meets; below 0 never. |
| `events` | `{ begin: true, end: true }` | Which contact events it writes; `persist` is off. |
| `userData` | `0` | A number of your own. |

## Shapes

| Function | What it makes |
| --- | --- |
| `sphereShape(radius)` | A sphere, radius in m. |
| `boxShape(width, height, depth, rounding?)` | A box of full sizes in m, rounding included. |
| `capsuleShape(radius, height)` | A capsule along +Y; `height` is the straight part, m. |
| `cylinderShape(radius, height, rounding?)` | A cylinder along +Y of full height, m. |
| `convexHull(points, rounding?)` | The hull of a flat `x, y, z` list of four or more points not in one plane. |
| `buildHull(points)` | The hull data, to share with `hullFromData`. |
| `hullFromData(data, rounding?)` | A hull shape from built data. |
| `compound(children)` | Several shapes, each `{ shape, position?, quaternion? }`. |
| `halfSpace(nx, ny, nz, offset?)` | Solid where `n · x ≤ offset`. Static or kinematic bodies only. |
| `triangleMesh(vertices, indices)` | A mesh from flat positions and triangle indices. Static or kinematic bodies only. |
| `heightfield(cols, rows, heights, cellX, cellZ)` | A grid of heights. Static or kinematic bodies only. |

A shape is immutable and can be shared between bodies and worlds. A world releases a shape when its last collider goes away unless a snapshot captured that shape. Snapshot bytes store only shape indices. To keep copies of those bytes restorable, the world holds every shape captured by a snapshot for the rest of its life. Share shape objects between repeated spawns when keeping snapshots.

Restoring an older snapshot preserves the indices held by newer snapshots too. Internal indices assigned to new shapes can therefore depend on which branches you have saved. Body and collider handles and simulation results replay independently of those indices.

## Queries

Each query has an object form, which builds its result unless you pass `out`, and a form with numbers, which allocates nothing.

| Member | Returns | What it does |
| --- | --- | --- |
| `rayCast({ from, to, filter?, out? })` | `RayHit \| null` | The closest hit on the segment. |
| `rayCast(ox, oy, oz, dx, dy, dz, maxDistance, hit, filter?)` | `boolean` | The same along a direction, into `hit`. |
| `shapeCast({ shape, from, to, quaternion?, filter?, out? })` | `ShapeHit \| null` | The first hit of the shape swept along the segment. |
| `shapeCast(shape, position, quaternion, dx, dy, dz, maxDistance, hit, filter?)` | `boolean` | The same, into `hit`. |
| `overlapShape({ shape, position, quaternion?, filter?, out? })` | `Body[]` | Each body the shape touches, once. |
| `overlapShape(shape, position, quaternion, out, filter?)` | `number` | Collider ids into an `Int32Array`; returns the count. |
| `overlapAabb({ min, max, filter?, out? })` | `Body[]` | Each body whose collider box meets the box, once. |
| `overlapAabb(minX, minY, minZ, maxX, maxY, maxZ, out, filter?)` | `number` | Collider ids into an `Int32Array`; returns the count. |
| `closestPoint({ point, maxDistance, filter?, out? })` | `PointHit \| null` | The nearest surface within `maxDistance` m. |
| `closestPoint(x, y, z, maxDistance, hit, filter?)` | `boolean` | The same, into `hit`. |

Bodies, shape casts and characters meet a triangle from its front side only. Rays, overlaps and closest points see both sides. A mesh or heightfield is a surface, so `PointHit.inside` is always false for it.

On a miss, a reused hit record has `hit: false`, `body: null` and `collider: 0`. Read the distance, point and normal only on a hit.

| `RayHit` field | What it holds |
| --- | --- |
| `hit` | Whether the last query hit. |
| `body` | The `Body` hit, or null. |
| `collider` | The collider id. |
| `distance` | Distance along the unit direction, m. |
| `point` | World point, `Float64Array(3)`. |
| `normal` | Unit surface normal, `Float64Array(3)`. |
| `triangle` | The triangle of a mesh or heightfield; −1 otherwise. |

`ShapeHit` has `hit`, `body`, `collider`, `distance`, `point`, `normal`, and `startsOverlapping`, true when the shape touched at the start. `PointHit` has `hit`, `body`, `collider`, `distance` (0 inside), `point`, `normal` from the surface towards the query point, and `inside`.

<!-- members: zorzajs/physics QueryFilter; defaults: test/docs/physics-defaults.ts queryDefaults -->
| `QueryFilter` field | Default | What it keeps |
| --- | --- | --- |
| `mask` | `0xffffffff` | Colliders whose `category` shares a bit. |
| `excludeBody` | `null` | Leaves out this `Body`. |
| `excludeBody2` | `null` | Leaves out a second `Body`. |
| `includeSensors` | `false` | Whether sensors count. |
| `excludeStatic` | `false` | Leaves out static bodies. |
| `excludeDynamic` | `false` | Leaves out dynamic bodies. |

A plain object with some of these fields works as a filter too. `rayCastCollider(world, id, ox, oy, oz, dx, dy, dz, maxDistance, hit)` tests one collider.

## ContactHit

| Field | What it holds |
| --- | --- |
| `other` | The other `Body`; null when it was removed before the listeners ran. |
| `speed` | Approach speed when the contact began, m/s. |
| `impulse` | Normal impulse of the step, N·s. |
| `point` | A world point of the contact, m: `x`, `y`, `z`. |
| `normal` | Unit normal from this body towards the other. |

`point`, `normal`, `speed` and `impulse` are filled for `'contact'` and are zero for the other three events.

## Joints

`createJoint(world, def)` returns a `Joint`. It throws unless `bodyA` and `bodyB` are two live `Body` objects of `world`. `prepareJoints(world)` makes the joint store ahead of the first joint, for a world that restores a snapshot with joints.

<!-- members: zorzajs/physics JointDef -->
| `JointDef` field | Default | What it sets |
| --- | --- | --- |
| `type` | required | `'fixed'`, `'ball'`, `'hinge'`, `'slider'`, `'distance'`, `'spring'` or `'cone'`. |
| `bodyA` | required | The first `Body`; `world.staticBody()` for the world. |
| `bodyB` | required | The second `Body`. |
| `anchor` | `bodyB`'s origin | World point, m. |
| `anchorA` | `anchor` | World point on `bodyA` for a distance or spring joint. |
| `anchorB` | `anchor` | World point on `bodyB`. |
| `axis` | `[1, 0, 0]` | World axis of a hinge, slider or cone. |
| `lower` | `-Infinity`, or the length of a distance joint | Lower limit: rad for a hinge, m for a slider or distance joint. |
| `upper` | `Infinity`, or the length of a distance joint | Upper limit, in the unit of `lower`. |
| `enableLimit` | true when `lower` or `upper` is given | Whether the limits hold. |
| `motorSpeed` | `0` | rad/s for a hinge, m/s for a slider. |
| `maxMotorForce` | `0` | N·m for a hinge, N for a slider. |
| `enableMotor` | `false` | Whether the motor runs. |
| `length` | the distance between the anchors | Rest length of a distance or spring joint, m. |
| `hertz` | `4` for a spring joint, else `0` | Spring frequency, Hz. |
| `dampingRatio` | `0.5` for a spring joint, else `0` | 1 stops without bouncing. |
| `coneAngle` | `π` | Largest swing of a cone joint, rad. |
| `twistLower` | `−π` | Lowest twist of a cone joint, rad. |
| `twistUpper` | `π` | Highest twist of a cone joint, rad. |
| `breakForce` | `Infinity` | Force that breaks the joint, N. |
| `breakTorque` | `Infinity` | Torque that breaks the joint, N·m. |
| `collideConnected` | `false` | Whether the two bodies still collide. |
| `userData` | `0` | A number of your own. |

| `Joint` member | Type | What it does |
| --- | --- | --- |
| `id` | `number` | The joint's handle, as in `EVENT_JOINT_BREAK`. |
| `alive` | `boolean` | Whether the joint exists. A broken joint lives on. |
| `bodyA` | `Body \| null` | The first body; null once gone. |
| `bodyB` | `Body \| null` | The second body. |
| `value` | `number` | Hinge angle (rad), slider travel (m), cone twist (rad), or anchor distance (m). |
| `force` | `number` | Largest constraint force of the last fixed step, N. |
| `torque` | `number` | Largest constraint torque of the last fixed step, N·m. |
| `broken` | `boolean` | Whether `breakForce` or `breakTorque` was passed. |
| `setMotor(speed, maxForce, enable?)` | `void` | Drives a hinge or slider, in the units of `motorSpeed` and `maxMotorForce`. |
| `setLimits(lower, upper, enable?)` | `void` | Sets the limits, in the units of `lower`. |
| `setSpring(hertz, dampingRatio, length?)` | `void` | Sets the spring; `length` in m. |
| `anchors(out)` | `out` | Writes A's world anchor at `out[0..3)` and B's at `out[3..6)`. |
| `remove()` | `boolean` | Removes the joint and wakes its bodies. |

A removed joint reads zeros and ignores writes. Removing either body removes the joint.

## Water

`createWaterVolume(world, def)` returns a `WaterVolume`; `prepareWater(world)` makes the water store ahead of the first volume. The volume has these members.

<!-- members: zorzajs/physics WaterVolume -->
| `WaterVolume` | What it does |
| --- | --- |
| `id` | The handle, as in water enter and exit events. |
| `alive` | True while the volume lives. |
| `setLevel(level)` | Moves the surface, m: the offset of a plane, the surface height of a box (above its min y), the mean height of waves, the height of a heightfield's height 0. |
| `setFlow(x, y, z)` | Sets the flow velocity, m/s. |
| `setDrag(linear, angular)` | Sets the drag rates, 1/s, 0 or more. |
| `sample(point, out?)` | Where a world point is against the surface now, as a `WaterSample`. |
| `submergedOf(body)` | The share of the body's solid volume this volume holds, 0 to 1. |
| `remove()` | Removes the volume. False when it was already gone. |

The setters wake the sleeping bodies they affect, throw for a bad value and do nothing on a removed volume.

<!-- members: zorzajs/physics WaterSample -->
| `WaterSample` field | What it holds |
| --- | --- |
| `inside` | The point is in the fluid. |
| `depth` | Distance below the surface, m, negative above it; along the normal for a plane, vertical otherwise. 0 outside the bounds of a box or heightfield. |
| `normal` | Unit surface normal, out of the fluid. |
| `flow` | Fluid velocity, m/s, with the motion of waves. |

All four kinds of `WaterDef` share these properties.

<!-- members: zorzajs/physics WaterProperties -->
| Shared field | Default | What it sets |
| --- | --- | --- |
| `density` | `1000` | Density, kg/m³. |
| `linearDrag` | `1` | Linear drag for a fully submerged body, 1/s. |
| `angularDrag` | `1` | Angular drag for a fully submerged body, 1/s. |
| `velocity` | `[0, 0, 0]` | Flow, m/s. |

<!-- members: zorzajs/physics PlaneWaterDef; omit: density, linearDrag, angularDrag, velocity -->
| `PlaneWaterDef` field | Default | What it sets |
| --- | --- | --- |
| `kind` | required | `'plane'` |
| `normal` | `[0, 1, 0]` | Points out of the fluid. |
| `offset` | `0` | Surface offset along the normal, m. |

<!-- members: zorzajs/physics BoxWaterDef; omit: density, linearDrag, angularDrag, velocity -->
| `BoxWaterDef` field | Default | What it sets |
| --- | --- | --- |
| `kind` | required | `'box'` |
| `min` | required | Lower corner, m. |
| `max` | required | Upper corner, m. Its Y coordinate sets the surface height. |

<!-- members: zorzajs/physics WavesWaterDef; omit: density, linearDrag, angularDrag, velocity -->
| `WavesWaterDef` field | Default | What it sets |
| --- | --- | --- |
| `kind` | required | `'waves'` |
| `height` | `0` | Mean surface height, m. |
| `waves` | required | One to eight `GerstnerWave` entries. |

<!-- members: zorzajs/physics HeightfieldWaterDef; omit: density, linearDrag, angularDrag, velocity -->
| `HeightfieldWaterDef` field | Default | What it sets |
| --- | --- | --- |
| `kind` | required | `'heightfield'` |
| `field` | required | The data returned by `heightfield()`. |
| `origin` | `[0, 0, 0]` | World position of the grid's corner, m. |

<!-- members: zorzajs/physics GerstnerWave -->
| `GerstnerWave` field | Default | What it sets |
| --- | --- | --- |
| `direction` | required | Direction on XZ, `[x, z]`. |
| `amplitude` | required | Crest height, m. |
| `wavelength` | required | Crest to crest, m. |
| `period` | the deep-water period, √(2π · `wavelength` / 9.81) | s. |
| `phase` | `0` | rad. |
| `steepness` | `0.6` | Horizontal travel as a fraction of `amplitude`. |

## Events

`world.events` is an `EventQueue`: parallel typed arrays, `count` long.

| Field | What it holds |
| --- | --- |
| `count` | Events of the last step. |
| `dropped` | Events lost past `maxEvents`. |
| `type` | `EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_PERSIST`, `EVENT_CONTACT_END`, `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_JOINT_BREAK`, `EVENT_WATER_ENTER` or `EVENT_WATER_EXIT`. |
| `bodyA` | First body id. |
| `bodyB` | Second body id. |
| `colliderA` | First collider id; the joint's id for a joint break. |
| `colliderB` | Second collider id; 0 for a joint break. |
| `water` | The volume's id for the water events. |
| `point` | Three numbers per event, m. |
| `normal` | Three numbers per event, from A to B. |
| `impulse` | N·s. |
| `speed` | Approach speed when the contact began, m/s. |

## Character controller

`new CharacterController(world, options)` makes a kinematic capsule that walks.

<!-- members: zorzajs/physics CharacterOptions -->
| `CharacterOptions` field | Default | What it sets |
| --- | --- | --- |
| `radius` | required | Capsule radius, m. |
| `halfHeight` | required | Half the straight part, m. |
| `position` | required | Capsule centre, m. |
| `maxSlope` | `0.8` | Steepest walkable slope, rad. |
| `stepHeight` | `0.3` | Highest ledge climbed, m. |
| `skin` | `0.01` | Gap kept to surfaces, m. |
| `mask` | `0xffffffff` | Categories it collides with. |

| Member | Type | What it does |
| --- | --- | --- |
| `move(dx, dy, dz, dt)` | `number` | Slides the capsule by the displacement in m and returns the distance moved. Call it before `world.step`. |
| `position` | `BodyVector` | Capsule centre; `set(x, y, z)` teleports. |
| `velocity` | `{ x, y, z }` | Velocity of the last move, m/s. |
| `grounded` | `boolean` | Whether it stands on walkable ground. |
| `groundNormal` | `{ x, y, z }` | Normal of the ground under it. |
| `body` | `Body` | The kinematic body other bodies collide with. |

> [!NOTE]
The controller walks on triangle meshes and heightfields. Wind floor triangles counterclockwise as seen from above.

## Builders and debug lines

| Function | Returns | What it makes |
| --- | --- | --- |
| `stack(world, shape, count, base, halfHeight, def?, gap?)` | `Body[]` | A column of `count` bodies of the shape, `2 · halfHeight` m tall each. |
| `pyramid(world, rows, h, base, def?, gap?)` | `Body[]` | A pyramid of cubes of half size `h` m in the XY plane, `rows` at the bottom. |
| `chain(world, options)` | `{ bodies, joints }` | A chain of capsules joined by ball joints. |
| `ragdoll(world, position, scale?, def?, group?)` | `Ragdoll` | Eleven bodies in a human shape; `bodies.head` and the others are `Body` objects. |
| `axisAngle(x, y, z, angle)` | `number[]` | A quaternion about a unit axis, with the module's own sine and cosine. |
| `rotationFromTo(ax, ay, az, bx, by, bz)` | `number[]` | The quaternion that turns one direction into another. |
| `debugDraw(world, out, colors?, flags?, maxTriangles?)` | `number` | Writes `x0, y0, z0, x1, y1, z1` per segment and returns the count. `flags` joins `DEBUG_SHAPES`, `DEBUG_AABBS`, `DEBUG_CONTACTS` and `DEBUG_JOINTS`. |

`debugDraw` stops at the last whole segment that fits in `out`.

## Camera obstruction

`cameraObstruction(world, { radius?, filter? })` returns an obstruction query for the [follow camera](camera-and-views.md#follow-camera) in `zorzajs`. It casts rays from the camera's anchor, so it stops at boxes, rounded shapes, triangle meshes and heightfields alike. Besides the ray along the arm, four rays fan out to points `radius` (0.2 m) to either side of the camera's end. They catch a post or a ledge that the line of sight misses but the camera's near plane would clip. `radius: 0` casts the centre ray alone.

Set `filter.excludeBody` to the followed body: otherwise a ray starting inside it hits it at once and the camera comes all the way in. Sensors never block. The query changes nothing and allocates nothing.

```ts
const obstruction = cameraObstruction(world, { filter: { excludeBody: player } });
updateFollowCamera(follow, camera, pose, dt, obstruction);
```

## Constants

| Name | What it is |
| --- | --- |
| `BODY_STATIC`, `BODY_KINEMATIC`, `BODY_DYNAMIC` | The numbers of `bodies.type`. |
| `LOCK_TX`, `LOCK_TY`, `LOCK_TZ`, `LOCK_RX`, `LOCK_RY`, `LOCK_RZ` | The bits of `locks`. |
| `SHAPE_SPHERE`, `SHAPE_BOX`, `SHAPE_CAPSULE`, `SHAPE_CYLINDER`, `SHAPE_HULL` and the rest | The numbers of `shape.type`. |
| `PHASE_*`, `PHASE_NAMES` | Indexes of `timings`. |
| `COUNT_*` | Indexes of `counters`. |

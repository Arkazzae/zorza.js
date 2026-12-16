# Physics API (`zorzajs/physics`)

Pure TypeScript 3D rigid-body engine (`src/physics/index.ts`). Runs identically in browsers and Node.

> [!NOTE]
> Body, collider, and joint handles are generation-checked integers (never `0`). Reads and writes on dead handles are safe no-ops; invalid arguments or creating dependent objects on a dead body throw `EngineError`.

## `World`

```ts
new World(options?: WorldOptions): World
```

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `config`, `events`, `shapes`, `bodies`, `colliders`, `contacts`, `joints` | readonly state | Resolved `WorldConfig`, `EventQueue`, shapes, SoA stores (indexed by slot) |
| `time`, `stepCount`, `alpha`, `generationLimit` | `number` | Elapsed seconds, fixed steps, interpolation fraction, slot wrap period (`131,071` default) |
| `step(dt)`, `fixedStep()` | `void` | Accumulated fixed stepping (clears `events`) vs single fixed step (keeps `events`) |
| `createBody(def?)`, `destroyBody(b)`, `isValid(b)`, `staticBody()` | handles & lifecycle | Create/destroy bodies; `staticBody()` is a shared world anchor body |
| `slotOf(b)`, `colliderSlotOf(c)`, `jointSlotOf(j)` | `number` (`-1` if dead) | Slot index for `writeTransforms` and SoA stores |
| `addCollider(b, shape, def?)`, `removeCollider(c)`, `isColliderValid(c)`, `getColliderBody(c)` | collider management | Attach/remove extra colliders (`addCollider` throws on dead body) |
| `getPosition`, `getRotation`, `getCenterOfMass`, `getLinearVelocity`, `getAngularVelocity` | `(b, out) => boolean` | Writes into `out`; returns `false` (leaving `out` unchanged) if dead |
| `getMass(b)`, `isAwake(b)` | `number`, `boolean` | `0` / `false` if dead |
| `setTransform` | `(body, position, rotation?) => void` | Teleports body and wakes its island (`rotation` is an optional unit quaternion) |
| `setLinearVelocity`, `setAngularVelocity` | `(body, x, y, z) => void` | Sets linear (m/s) or angular (rad/s) velocity directly |
| `applyForce`, `applyTorque`, `applyImpulse`, `applyAngularImpulse` | `(b, x, y, z, point?)` | Forces apply on next fixed step; impulses apply immediately |
| `moveKinematic(b, pos, rot \| null, dt)` | `void` | Computes velocities to reach target pose in `dt` s |
| `setGravityScale`, `setDamping`, `setLocks`, `setBullet`, `wakeBody`, `sleepBody` | body state | Runtime tuning and island sleep control |
| `createJoint(def)`, `destroyJoint(j)`, `isJointValid(j)`, `isJointBroken(j)` | joint lifecycle | `createJoint` throws unless `bodyA` and `bodyB` are distinct live bodies |
| `createWater(def)`, `destroyWater(w)`, `isWaterValid(w)` | water lifecycle | Registers a `WaterDef` and returns a generation-checked handle |
| `setJointMotor`, `setJointLimits`, `setJointSpring` | joint control | Runtime motor/limit/spring adjustments |
| `getJointValue`, `getJointAnchors(j, out)`, `getJointForce`, `getJointTorque` | joint queries | Current angle/distance, world anchors, reaction loads |
| `rayCast({ from, to, filter?, out? })`, `shapeCast({ shape, from, to, rotation?, filter?, out? })` | `RayHit \| null`, `ShapeHit \| null` | Closest hit between two world points. Optional rotation is a unit quaternion, default identity. |
| `overlapAabb({ min, max, filter?, out? })`, `overlapShape({ shape, position, rotation?, filter?, out? })` | `number[]` | All overlapping collider handles. Supply a list in `out` to reuse it. |
| `closestPoint({ point, maxDistance, filter?, out? })` | `PointHit \| null` | Nearest surface in range. |
| `rayCast(ox, oy, oz, dx, dy, dz, maxDist, hit, filter?)` | `boolean` | First ray hit across all shapes (unit direction) |
| `shapeCast(shape, pos, rot, dx, dy, dz, maxDist, hit, filter?)` | `boolean` | Convex sweep (skips triangle meshes and heightfields) |
| `overlapShape`, `overlapAabb` | `(... , out: Int32Array, filter?) => number` | Writes overlapping collider handles; returns count |
| `closestPoint(x, y, z, maxDist, hit, filter?)` | `boolean` | Nearest surface point (skips triangle meshes and heightfields) |
| `writePose(body, out, interpolate = false)` | `boolean` | Writes one body's origin xyz and quaternion xyzw to a seven-float buffer. A dead handle returns false and leaves the buffer intact. |
| `writeTransforms(out, stride = 7, offset = 0, interpolate = false)` | `number` | Writes `px, py, pz, qx, qy, qz, qw` at `offset + slot * stride` |
| `writeMatrices(bodies, count, out, offset = 0)` | `void` | Writes packed 3×4 row-major matrices (12 floats/body) |
| `nextContactEdge(b, edge)` | `number` | Contact graph walk (start `-2`, ends at `-1`) |
| `hash()`, `snapshot(out?)`, `snapshotSize`, `restore(buf)` | determinism | FNV-1a state hash and bit-exact binary snapshot/restore |
| `setClock(fn \| null)`, `timings`, `counters`, `stats` | profiling | Phase timings (`PHASE_*`), deterministic work counters (`COUNT_*`), `WorldStats` |

## Shapes, classes, helpers, and constants

| Category | Exports |
| --- | --- |
| **Shapes** | `Shape`, `sphereShape(radius)`, `boxShape(width, height, depth, rounding?)`, `capsuleShape(radius, height)`, `cylinderShape(radius, height, rounding?)`, `convexHull`, `buildHull`, `hullFromData`, `compound`, `halfSpace(nx, ny, nz, offset?)`, `triangleMesh`, `heightfield`, `SHAPE_*` |
| **Body & locks** | `BODY_STATIC`, `BODY_KINEMATIC`, `BODY_DYNAMIC`, `LOCK_TX/TY/TZ/RX/RY/RZ`, types `BodyDef`, `BodyType`, `ColliderDef`, `ColliderMaterial`, `CombineRule`, `WorldOptions`, `WorldConfig`, `JointDef`, `JointType` |
| **Water** | Types `WaterDef`, `PlaneWaterDef`, `BoxWaterDef`, `WavesWaterDef`, `HeightfieldWaterDef`, `WaterProperties`, `GerstnerWave` |
| **Events** | `EventQueue`, `EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_PERSIST`, `EVENT_CONTACT_END`, `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_JOINT_BREAK`, `EVENT_WATER_ENTER`, `EVENT_WATER_EXIT` |
| **Queries** | `QueryFilter`, `RayHit`, `ShapeHit`, `PointHit`, `rayCastCollider`, `cameraObstruction` |
| **Character** | `CharacterController`, `CharacterOptions` (`move`, `setPosition`, `position`, `velocity`, `grounded`, `groundNormal`, `body`). It sweeps with `shapeCast`, so it collides with boxes and rounded shapes but passes through triangle-mesh and heightfield colliders: give walkable geometry box or convex colliders |
| **Builders & debug** | `stack`, `pyramid`, `chain`, `ragdoll`, `axisAngle`, `rotationFromTo`, `debugDraw`, `DEBUG_SHAPES/AABBS/CONTACTS/JOINTS/COLORS` |
| **Profiling** | `PHASE_BROAD/NARROW/SOLVER/POSITIONS/EVENTS/ISLANDS/SLEEP/COUNT/NAMES`, `COUNT_NARROW/CONSTRAINTS/VISITS/PASSES/SIZE`, `WorldStats` |

## Camera obstruction

`cameraObstruction(world, { radius?, filter? })` returns an obstruction query for the [follow camera](engine-and-scene.md#follow-camera) in `zorzajs`. The query casts rays from the camera's anchor, so it stops at boxes, rounded shapes, triangle meshes and heightfields alike; `shapeCast` skips the last two. Besides the ray along the arm, four rays fan out from the anchor to points `radius` (default `0.2` m) to either side of the camera's end. They catch a post or a ledge that the line of sight misses but the camera's near plane would clip. The fan starts at the anchor, so a wall right beside the target does not count. `radius: 0` casts the center ray alone.

Set `filter.excludeBody` to the followed body: otherwise a ray starting inside it hits it at once and the camera comes all the way in. Sensors never block. The query reads the world, changes nothing and allocates nothing.

```ts
const obstruction = cameraObstruction(world, { filter: { excludeBody: playerBody } });
updateFollowCamera(follow, camera, pose, dt, obstruction);
```

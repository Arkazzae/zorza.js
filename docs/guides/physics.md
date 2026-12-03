# Physics

`zorzajs/physics` is a pure TypeScript 3D rigid-body engine with no WebAssembly and no renderer dependency, so it runs identically in browsers and Node. Units are meters, kilograms, and seconds (`+Y` up, right-handed, quaternions `[x, y, z, w]`, default gravity `(0, -9.81, 0)`), and stepping allocates nothing once the world is created.

For joints, ray and shape queries, contact events, CCD, `CharacterController`, builders, and deterministic replays, see [Physics: joints, queries, and replays](physics-joints-and-queries.md).

## Creating a world and syncing with a scene

Physics handles and scene instance handles are separate integers. Advance the physics world each frame and copy interpolated poses over to the scene:

```ts
import { World, axisAngle, boxShape, cylinderShape } from 'zorzajs/physics';

const world = new World(); // 1/60 s fixed step, 4 substeps, gravity (0, -9.81, 0)
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] }); // top at y = 0

const crateShape = boxShape(1, 1, 1)
const bodies: number[] = [];
const instances: number[] = [];
for (let i = 0; i < 5; i++) {
  bodies.push(
    world.createBody({
      shape: crateShape,
      mass: 20,
      position: [0, 0.5 + i * 1.01, 0],
      rotation: axisAngle(0, 1, 0, 0.2 * i),
    }),
  );
  instances.push(scene.spawn('crate'));
}

// Fast thin disc with continuous collision detection:
world.createBody({
  shape: cylinderShape(0.02, 0.004),
  mass: 0.01,
  position: [2, 1, 0],
  linearVelocity: [0, -3, 0],
  ccd: true,
});

const poses = new Float32Array(7 * 64); // 7 floats per body slot: px py pz qx qy qz qw

engine.start(scene, camera, (dt) => {
  world.step(dt);
  world.writeTransforms(poses, 7, 0, true); // interpolated by world.alpha
  for (let i = 0; i < bodies.length; i++) {
    const o = 7 * world.slotOf(bodies[i]);
    scene.setTransform(
      instances[i],
      poses[o], poses[o + 1], poses[o + 2],
      poses[o + 3], poses[o + 4], poses[o + 5], poses[o + 6],
      1,
    );
  }
});
```

## Stepping

`world.step(dt)` adds `dt * timeScale` to an internal accumulator, clears `world.events`, and runs up to `maxStepsPerCall` (`8`) fixed steps, dropping any leftover spiral-of-death time. If you drive fixed steps yourself, call `world.fixedStep()` (which doesn't touch the accumulator or clear `world.events`).

`world.writeTransforms(out, stride = 7, offset = 0, interpolate = false)` writes `px, py, pz, qx, qy, qz, qw` at `offset + slotOf(body) * stride` and returns the slot high-water count. `world.writeMatrices(bodies, count, out, offset = 0)` writes 3×4 row-major matrices (12 floats per body) for a specific list of handles.

## Bodies (`BodyDef`)

`world.createBody(def)` validates inputs at creation (throwing `EngineError` on non-finite numbers, a zero quaternion, or exceeding `maxBodies`) and returns a body handle.

| Field | Default | Meaning |
| --- | --- | --- |
| `type` | `'dynamic'` | `'dynamic'`, `'kinematic'` (velocity-driven, pushes dynamics), or `'static'` |
| `position`, `rotation` | origin, identity | World pose of the body origin |
| `shape`, `shapePosition`, `shapeRotation` | none, origin, identity | Initial collider (`compound` creates one collider per child) |
| `density`, `mass`, `centerOfMass` | `1000` kg/m³, auto, auto | `mass` overrides density and scales inertia proportionally |
| `friction`, `restitution` | `0.6`, `0` | Per-collider material (`frictionCombine`: `'geometric'`, `restitutionCombine`: `'max'`) |
| `rollingResistance`, `spinningResistance` | `0`, `0` | Length coefficient (m) × normal force capping opposing torque |
| `linearVelocity`, `angularVelocity` | zero | Initial velocities (m/s, rad/s) |
| `linearDamping`, `angularDamping`, `gravityScale` | `0`, `0`, `1` | Damping and per-body gravity scale |
| `locks`, `planar` | none | `LOCK_TX/TY/TZ/RX/RY/RZ` bitmask, or `planar: 'xy' \| 'xz' \| 'yz'` for 2D gameplay |
| `sensor`, `category`, `mask`, `group` | `false`, `1`, all, `0` | Trigger volume and collision filtering |
| `events` | begin & end | `{ begin?, persist?, end? }` |
| `allowSleep`, `awake`, `sleepThreshold` | `true`, `true`, world's | Island sleep controls |
| `ccd`, `gyroscopic` | `false`, `true` | Continuous collision sweep; gyroscopic torque term |
| `userData`, `bodyUserData` | `0` | Caller-defined numeric tags |

Everyday body methods: `destroyBody`, `addCollider`, `removeCollider`, `getPosition`, `getRotation`, `getCenterOfMass`, `getLinearVelocity`, `getAngularVelocity`, `getMass`, `isAwake`, `setTransform`, `setLinearVelocity`, `setAngularVelocity`, `applyForce`, `applyTorque`, `applyImpulse`, `applyAngularImpulse`, `moveKinematic`, `setGravityScale`, `setDamping`, `setLocks`, `setBullet`, `wakeBody`, and `sleepBody`.

## Handles

Body, collider, and joint handles are separate generation-checked integer spaces (never `0`). Destroying a body automatically destroys its colliders and joints.

Reads and writes on dead handles are safe no-ops (`isValid` / `isColliderValid` / `isJointValid` return `false`, `slotOf` returns `-1`, getters return `0` or `false` without touching `out`, setters do nothing). Only creation calls on a dead body (`addCollider`, `createJoint`) throw `EngineError`. Generation counters wrap after `world.generationLimit` (`131,071` at defaults) reuses of one slot (LIFO reuse; watch `world.stats.generationWraps`).

## Shapes

Shapes are immutable and can be shared across any number of bodies and worlds:

| Constructor | Notes |
| --- | --- |
| `sphereShape(radius)` | Convex |
| `boxShape(width, height, depth, rounding = 0)` | Full outer dimensions, including any rounding |
| `capsuleShape(radius, height)` | Aligned along local `+Y`. The middle segment has length `height`, plus `radius` at each end. |
| `cylinderShape(radius, height, rounding = 0)` | Full outer height along local `+Y`, with a dedicated narrow-phase path for thin discs |
| `convexHull(points, rounding = 0)` | Flat `x,y,z` point cloud (≥ 4 non-coplanar points); share via `buildHull` + `hullFromData` |
| `compound(children)` | Array of `{ shape, position?, rotation?, ...material }` |
| `halfSpace(nx, ny, nz, offset = 0)` | Static or kinematic only. The normal is normalized and `n · x ≤ offset` is solid. |
| `triangleMesh(vertices, indices, opts?)` | Static or kinematic only; BVH with active-edge filtering (`activeEdgeAngle = 0.05` rad) |
| `heightfield(cols, rows, heights, cellX, cellZ)` | Static or kinematic only; `heights[k * cols + i]` at `(i * cellX, h, k * cellZ)` |

## Filtering and sensors

Two colliders sharing a non-zero `group` always collide when `group > 0` and never collide when `group < 0` (handy for ragdoll limbs). Otherwise they collide when `(a.category & b.mask) !== 0 && (b.category & a.mask) !== 0`. Colliders on the same body, two static/kinematic bodies, and jointed bodies (unless `collideConnected: true`) never collide. A `sensor: true` collider emits `EVENT_SENSOR_ENTER` and `EVENT_SENSOR_EXIT` against non-sensor moving bodies without pushing them.

## Buoyancy

Create a water volume on the physics world. The defaults are 1000 kg/m³, linear and angular drag of 1 s⁻¹ at full immersion, and zero flow.

```ts
const water = world.createWater({
  kind: 'box',
  min: [-12, -3, -8],
  max: [12, 0, 8],
  velocity: [0.2, 0, 0],
});
```

| Kind | Surface and bounds |
| --- | --- |
| `plane` | Fluid occupies `n · x ≤ offset` with unit normal `n`. The default surface is `y = 0`. |
| `box` | Fluid occupies the axis-aligned `min`–`max` volume. The upper Y face is the surface. |
| `waves` | Up to eight Gerstner waves at a mean `height`. Each wave takes an XZ `direction`, `amplitude` and `wavelength`, with optional `period`, `phase` and `steepness`. |
| `heightfield` | Fluid below the heightfield triangles within the grid's footprint. Pass its `HeightfieldData` as `field`, with an optional world `origin` for the grid corner. |

Water acts on dynamic bodies using the volume and centroid displaced by their solid colliders. A collider immersed in overlapping volumes uses the volume that covers the most of it. For wide shapes on curved surfaces, set `buoyancySlices` from 2 to 4 for finer integration across the footprint.

Read `EVENT_WATER_ENTER` and `EVENT_WATER_EXIT` in the world's event queue. `events.bodyA[i]` holds the body handle and `events.water[i]` holds the water handle. Remove a volume with `world.destroyWater(water)`. Snapshots restore volume settings, handles and immersion state along with the bodies.

## `WorldOptions` and profiling

| Option | Default | Meaning |
| --- | --- | --- |
| `gravity`, `timestep` | `(0, -9.81, 0)`, `1/60` | World gravity and fixed step |
| `maxWaters` | `16` | Number of live water volumes, from 0 to 32 |
| `substeps`, `collisionSubsteps`, `iterations` | `4`, `2`, `1` | Total solver substeps, collision passes per step, velocity iterations |
| `maxBodies`, `maxColliders`, `maxJoints`, `maxEvents` | `4096`, `2 × bodies`, `1024`, `4096` | Fixed world capacities (contacts and manifolds grow dynamically) |
| `enableSleep`, `sleepThreshold`, `timeToSleep`, `sleepDamping` | `true`, `0.05`, `0.5`, `0.3` | Island sleeping parameters |
| `contactMode`, `supportPass` | `'rigid'`, `true` | Rigid block solver with upward support pass (`'soft'` and `'ngs'` optional) |
| `contactSlop`, `maxPushVelocity`, `contactHertz` | `10 µm`, `1 m/s`, `30` | Overlap pushout rate and velocity cap |
| `speculativeDistance`, `maxSpeculativeDistance`, `aabbMargin` | `2 mm`, `0.25 m`, `5 cm` | Absolute length tolerances tuned for `1 cm–10 m` objects |

Sleeping works per island (bodies joined by touching contacts and joints). A body counts as resting while it is slower than its `sleepThreshold` (linear speed, and angular speed times its extent) on every substep and stays within `min(0.1 × thickness, 0.5 mm)` of where it became slow, plus (without joints) creep at a fifth of the threshold; after `0.6 × timeToSleep` of rest, `sleepDamping` removes that share of a dynamic, unjointed body's velocity each substep. An island falls asleep once every body in it has rested for `timeToSleep`, and wakes when something touches it, a joint pulls it, or a setter is called on one of its bodies. Overlap deeper than a twentieth of the thinner body (at most 0.1 mm) keeps a body awake for up to 2 s while it is pushed out. One body that keeps moving keeps its whole island awake: a dense heap of thin discs can stay awake indefinitely because some of its discs keep rocking by millimetres, which the rule counts as motion, and others sit on overlaps the heap cannot push out ([physics internals, P3](../architecture/physics-and-audio.md#toward-piles-that-come-to-rest-piece-p3)).

> [!TIP]
> Turn on per-phase timing with `world.setClock(() => performance.now())` and read `world.timings[PHASE_*]` and deterministic `world.counters[COUNT_*]`. Reading `world.stats` allocates a small summary object, so use it in debug overlays or logs rather than inside tight loops.

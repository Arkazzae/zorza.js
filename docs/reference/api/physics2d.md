# Rigid-body physics 2D

The `zorzajs/physics2d` entry runs in Node and browsers. It uses meters, seconds and radians, with **+X right, +Y up, and positive angles counterclockwise**.

```ts
import { World2D, boxShape2D, circleShape2D } from 'zorzajs/physics2d';

const world = new World2D();
const ground = world.createBody({ type: 'static', position: [0, -0.5] });
world.createCollider(ground, { shape: boxShape2D(8, 1) });
const ball = world.createBody({ position: [0, 3] });
world.createCollider(ball, { shape: circleShape2D(0.25), density: 1 });
const pose = new Float64Array(3);

world.stepFixed();
world.writePose(ball, pose); // x, y, angle
```

| API | Contract |
| --- | --- |
| `new World2D(options)` | Defaults to gravity [0, −9.81], a 1/60 s step, up to 8 ticks per host frame and 32 solver iterations per tick. Body, collider, contact and event capacities are fixed. |
| `createBody(def?)`, `destroyBody(body)` | Creates/destroys a static, kinematic, or dynamic body (`type`, `position`, `angle`, `linearDamping`, `angularDamping`, `ccd`, `shapes`). Destroying a body removes its colliders. |
| `createCollider(body, def)`, `destroyCollider(collider)` | Attaches/removes a collider (`shape`, `offset`, `density`, `friction`, `restitution`, `isSensor`, `category`, `mask`) on a live body. |
| `boxShape2D`, `circleShape2D`, `convexShape2D` | Boxes take full sizes, circles take radius, and polygons take `3`–`MAX_POLYGON_VERTICES_2D` (`8`) ordered XY pairs. Either winding is accepted. Vertices must form a strictly convex boundary. |
| `setPose`, `writePose`, `setVelocity`, `writeVelocity` | Poses refer to the authored body origin. Linear velocity is at the center of mass. Reads write into caller-owned storage. |
| `writePoses(bodies, out, count = bodies.length)` | Writes the poses of the first `count` handles as consecutive x, y, angle triples, the values `writePose` gives each, and returns `out`. `out` needs `3 × count` elements and is not grown. Allocates nothing. Fails on a stale handle. |
| `applyForce`, `applyImpulse` | Apply an XY vector at an optional world point. The center of mass is the default point. A force is consumed at the next fixed tick. |
| `getMass`, `getInertia`, `isSleeping`, `isBodyValid`, `isColliderValid` | Read mass, scalar inertia about the center of mass, island sleeping and handle validity. Infinite mass or inertia represents an immovable degree of freedom. |
| `step(dt)`, `stepFixed()` | Advance with bounded catch-up or advance exactly one tick. Read `stats` for excess time dropped, candidate pairs, penetration, contact capacity pressure and CCD impacts. |
| `queryPoint`, `queryAabb`, `rayCast` | Point queries test exact shape containment. AABB queries return overlapping collider bounds. Buffer queries return the number written. A segment cast gives the closest hit, with ties in collider slot order. A ray starting inside reports fraction 0 with a zero normal. |
| `hash()`, `snapshot(out?)`, `restore(bytes)` | Replay state and versioned binary snapshots for a world with the same capacity and settings. The caller can preallocate `snapshotBytes` bytes. Event buffers reset on restore and the following tick continues the event sequence. |
| `writeDebugLines(out)` | Writes outline segments as packed x₀, y₀, x₁, y₁ records and returns the number written. |

Use collider `category` and `mask` with `setColliderFilter` to decide which pairs interact. A pair passes if each collider's mask includes at least one of the other's category bits. Queries can pass their own mask, category and sensor preference.

Pass endpoints to find the nearest collider, or bounds to collect all collider handles in an area.

```ts
const hit = world.rayCast({ from: [0, 3], to: [0, -3], filter: { includeSensors: false } });
if (hit) console.log(hit.body, hit.x, hit.y);
const nearby = world.queryAabb({ min: [-1, -1], max: [1, 1] });
const underPointer = world.queryPoint({ point: [pointerX, pointerY] });
```

A missed cast returns `null`. These calls return independent results; supply `out` to reuse a `RayHit2D` or a `number[]`. Positional overloads also accept fixed buffers and return a boolean or count.

Read `world.events` (`Events2D`) after a step. It exposes `count`, `dropped`, and parallel typed arrays `type` (`CONTACT_BEGIN_2D`, `CONTACT_END_2D`, `SENSOR_ENTER_2D`, `SENSOR_EXIT_2D`), `colliderA`, `colliderB`, `bodyA`, and `bodyB`. Each fixed tick appends ended pairs, followed by new pairs, in deterministic broad-phase order. Solid contacts include speculative pairs close enough for the solver to limit closing speed. Sensor events track geometric overlap. A removed collider can still appear in the next end event with its original handle. The queue increments `dropped` when its capacity is exhausted.

Enable `ccd: true` on a dynamic body with one centered solid circle to sweep it against static solids. This version resolves up to four impacts per tick. Sensors sample at fixed ticks, so a projectile can cross a sensor between samples.

To display physics poses with [`zorzajs/2d`](2d.md), pass the buffer from `writePoses` to `scene.setSpritePosesYUp`, which flips Y and the angle into the renderer's convention ([Coordinate systems](../../guides/2d.md#coordinate-systems-read-this-first)). Try 2D physics live in the [Playground](https://zorzajs.vercel.app/playground/).

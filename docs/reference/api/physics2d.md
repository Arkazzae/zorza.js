# Rigid-body physics 2D

`zorzajs/physics2d` simulates 2D rigid bodies in Node and browsers. It uses metres, seconds and radians, with +X right, +Y up and positive angles counterclockwise.

```ts
import { World2D, boxShape2D, circleShape2D } from 'zorzajs/physics2d';

const world = new World2D();
world.createBody({ type: 'static', y: -0.5, shape: boxShape2D(8, 1) });
const ball = world.createBody({ y: 3, shape: circleShape2D(0.25) });

world.stepFixed();
const height = ball.y;
```

A wrong argument throws an `EngineError` whose message names the right form.

## World2D

`new World2D(options?: WorldOptions2D)` makes an empty world with fixed capacities.

| Member | Type | What it does |
| --- | --- | --- |
| `createBody(def?)` | `Body2D` | Creates a body from a [`BodyDef2D`](#bodydef2d). Throws past `maxBodies`. |
| `body(id)` | `Body2D \| null` | The object of a live body id; null for a removed body. |
| `step(dt)` | `number` | Clears `events`, runs fixed ticks for `dt` seconds, at most `maxStepsPerCall`, and returns how many ran. Time past them goes to `stats.droppedTime`. |
| `stepFixed()` | `void` | Clears `events` and runs one tick. |
| `timestep` | `number` | One tick, s. |
| `stepCount` | `number` | Ticks run. |
| `events` | `Events2D` | The events of the last step. See [Events](#events). |
| `stats` | `WorldStats2D` | Counts of the last step: `steps`, `droppedTime`, `broadPhaseChecks`, `candidatePairs`, `contacts`, `droppedContacts`, `maxPenetration`, `ccdHits`. |
| `writePose(id, out)` | `out` | Writes x, y (m) and angle (rad). Throws for a removed body. |
| `writePoses(ids, out, count?)` | `out` | Writes x, y, angle triples for the first `count` ids. Allocates nothing; throws for a removed body. |
| `writeVelocity(id, out)` | `out` | Writes x, y (m/s) and angular velocity (rad/s). Throws for a removed body. |
| `hash()` | `number` | A 32-bit hash of the state. |
| `snapshot(out?)` | `Uint8Array` | Copies the whole state into `out`, or into a new buffer of `snapshotBytes`. |
| `snapshotBytes` | `number` | Bytes a snapshot takes. |
| `restore(bytes)` | `void` | Restores a snapshot of a world with the same capacities and settings. |

Call `snapshot` and `restore` after the step returns. Both throw inside a contact listener. Removing a body inside a listener stops further callbacks on it. The other body can still receive the event with `hit.other === null`.

To recover the original body objects, pass the exact `Uint8Array` returned by `snapshot` back to the same world. Reusing the view for another snapshot replaces that association. A copy (`slice()`) or another view (`subarray()`) restores simulation data and matches objects by id. If a rollback has reassigned an id, the matching body can have different listeners and `userData`. The bytes contain neither.

The queries are in [Queries](#queries).

## WorldOptions2D

<!-- members: zorzajs/physics2d WorldOptions2D -->
| Field | Default | What it sets |
| --- | --- | --- |
| `gravity` | `[0, -9.81]` | Gravity, m/s². |
| `timestep` | `1 / 60` | One tick, s, 0.00001 to 1. |
| `maxStepsPerCall` | `8` | Ticks one `step(dt)` runs at most, 1 to 128. |
| `iterations` | `32` | Constraint sweeps per tick, 1 to 128. |
| `maxBodies` | `256` | Live bodies at most, 1 to 65,535. |
| `maxColliders` | `2 × maxBodies` | Live colliders at most, 1 to 131,070. |
| `maxContacts` | `4 × maxColliders` | Touching pairs per tick; more go to `stats.droppedContacts`. |
| `maxEvents` | 2 × `maxContacts`, at most 524,280 | Events one step keeps; more go to `events.dropped`. |
| `sleepDelay` | `0.6` | Seconds of rest before an island sleeps; 0 turns sleep off. |
| `sleepSpeed` | `0.035` | Speed below which a body rests, m/s; twice this in rad/s for turning. |

## Body2D

`world.createBody()` returns a `Body2D`. Once removed, a body reads zeros and ignores writes; `alive` is false.

| Member | Type | What it does |
| --- | --- | --- |
| `id` | `number` | The body's handle in events, `writePose` and `world.body(id)`. |
| `world` | `World2D` | The world the body is in. |
| `userData` | `unknown` | Yours; the engine never reads it. Keep the game's own object here to reach it from `hit.other`. Default `null`. |
| `alive` | `boolean` | Whether the body is in its world. |
| `x` | `number` | Origin x, m. A write teleports the body and wakes it. |
| `y` | `number` | Origin y, m. A write teleports the body and wakes it. |
| `rotation` | `number` | Angle, rad, counterclockwise, −π to π. A write turns the body. |
| `setPose(x, y, rotation)` | `void` | Moves and turns the body at once and wakes what touches it. |
| `velocity` | `BodyVector2D` | Linear velocity of the centre of mass, m/s: `x`, `y` and `set(x, y)`. |
| `angularVelocity` | `number` | rad/s, counterclockwise. |
| `mass` | `number` | kg; Infinity for static and kinematic bodies. |
| `inertia` | `number` | kg·m² about the centre of mass; Infinity when the body cannot turn. |
| `awake` | `boolean` | False while the body sleeps. Writing `true` wakes it now; `false` lets it sleep at the next tick with its island, as if it had been still for `sleepDelay` (nothing when sleep is off). |
| `applyImpulse(x, y, px?, py?)` | `void` | Changes the velocity at once by an impulse in N·s at a world point or the centre of mass. |
| `applyForce(x, y, px?, py?)` | `void` | Adds a force in N to the next tick. |
| `addCollider(def)` | `number` | Adds a collider from a [`ColliderDef2D`](#colliderdef2d) and returns its id. Throws on a removed body. |
| `removeCollider(id)` | `boolean` | Removes one of this body's colliders. |
| `removeColliders(ids)` | `number` | From 0.9.0. Removes several at once, with one mass update. Ignores ids that are not this body's. Returns how many it removed. |
| `hasCollider(id)` | `boolean` | Whether `id` is a live collider of this body. |
| `setColliderFilter(id, category, mask)` | `void` | Sets the filter bits of one of this body's colliders. |
| `remove()` | `boolean` | Removes the body with its colliders. False when it was gone already. |
| `on(event, fn)` | `void` | Calls `fn(hit)` after the tick of a `'contact'`, `'contactEnd'`, `'enter'` or `'exit'`. Another name throws. |
| `off(event, fn)` | `void` | Removes a listener. |

A listener's `hit` is a `ContactHit2D`, reused for every call:

| Field | What it holds |
| --- | --- |
| `other` | The other `Body2D`; null when it was removed before the step ended. |
| `speed` | Approach speed when the contact began, m/s. |
| `point` | A world point of the contact, m: `x`, `y`. |
| `normal` | Unit normal from this body towards the other. |

`speed`, `point` and `normal` are filled for `'contact'` and are zero for the other three events.

## BodyDef2D

<!-- members: zorzajs/physics2d BodyDef2D -->
| Field | Default | What it sets |
| --- | --- | --- |
| `type` | `'dynamic'` | `'dynamic'`, `'kinematic'` or `'static'`. |
| `x` | `0` | Origin x, m. |
| `y` | `0` | Origin y, m. |
| `rotation` | `0` | Angle, rad. |
| `velocity` | `[0, 0]` | m/s. |
| `angularVelocity` | `0` | rad/s. |
| `linearDamping` | `0` | 1/s. |
| `angularDamping` | `0` | 1/s. |
| `gravityScale` | `1` | Multiplies gravity. |
| `fixedRotation` | `false` | Keeps the angle. |
| `ccd` | `false` | Sweeps a body with one centred solid circle against static colliders. Dynamic bodies only. |
| `shape` | none | The first collider's shape, centred on the origin. |
| `density` | `1` | kg/m² of the first collider. |
| `friction` | `0.5` | Of the first collider, 0 or more. |
| `restitution` | `0` | Of the first collider, 0 to 1. |
| `sensor` | `false` | The first collider reports `enter` and `exit` and pushes nothing. |
| `category` | `1` | The first collider's bits. |
| `mask` | `0xffffffff` | The categories it meets. |

## ColliderDef2D

<!-- members: zorzajs/physics2d ColliderDef2D -->
| Field | Default | What it sets |
| --- | --- | --- |
| `shape` | required | `boxShape2D`, `circleShape2D` or `convexShape2D`. |
| `x` | `0` | Offset in the body frame, m. |
| `y` | `0` | Offset in the body frame, m. |
| `rotation` | `0` | Angle in the body frame, rad. |
| `density` | `1` | kg/m²; a sensor adds no mass. |
| `friction` | `0.5` | 0 or more; a pair uses the square root of the product. |
| `restitution` | `0` | 0 to 1; a pair uses the larger. |
| `sensor` | `false` | Reports `enter` and `exit` and pushes nothing. |
| `category` | `1` | The collider's bits. |
| `mask` | `0xffffffff` | The categories it meets; a pair meets when each one's mask holds a bit of the other's category. |

## Shapes

| Function | What it makes |
| --- | --- |
| `boxShape2D(width, height)` | A box of full sizes, m. |
| `circleShape2D(radius)` | A circle, m. |
| `convexShape2D(points)` | A polygon of 3 to `MAX_POLYGON_VERTICES_2D` (8) points as flat x, y pairs, either winding, strictly convex. |

## Queries

| Member | Returns | What it does |
| --- | --- | --- |
| `rayCast({ from, to, filter?, out? })` | `RayHit2D \| null` | The closest hit on the segment; ties go to the lower collider slot. |
| `rayCast(x0, y0, x1, y1, out, filter?)` | `boolean` | The same, into `out`. |
| `overlapPoint({ point, filter?, out? })` | `Body2D[]` | Each body with a collider that holds the point, once. |
| `overlapPoint(x, y, out, filter?)` | `number` | Collider ids into a `Uint32Array`; returns the count. |
| `overlapAabb({ min, max, filter?, out? })` | `Body2D[]` | Each body with a collider box that meets the box, once. |
| `overlapAabb(minX, minY, maxX, maxY, out, filter?)` | `number` | Collider ids into a `Uint32Array`; returns the count. |

The forms with numbers allocate nothing. A segment that starts inside a shape hits at fraction 0 with a zero normal.

| `RayHit2D` field | What it holds |
| --- | --- |
| `body` | The `Body2D` hit, or null. |
| `collider` | The collider id; 0 after a miss. |
| `fraction` | Where along the segment, 0 to 1. |
| `x` | World x of the hit, m. |
| `y` | World y of the hit, m. |
| `normalX` | Unit surface normal x. |
| `normalY` | Unit surface normal y. |

A filter takes `category`, `mask` and `includeSensors` (true).

## Events

`world.events` is an `Events2D`: parallel typed arrays, `count` long. Each tick appends the pairs that ended, then the pairs that began, in a fixed order. Hits from continuous collision detection follow in body and impact order. A pair begins at most once per tick, including a hit followed immediately by a bounce. Its end is reported at the next tick that finds the pair apart.

| Field | What it holds |
| --- | --- |
| `count` | Events of the last step. |
| `dropped` | Events lost past `maxEvents`. |
| `type` | `CONTACT_BEGIN_2D`, `CONTACT_END_2D`, `SENSOR_ENTER_2D` or `SENSOR_EXIT_2D`. |
| `bodyA` | First body id. |
| `bodyB` | Second body id. |
| `colliderA` | First collider id. |
| `colliderB` | Second collider id. |
| `speed` | Approach speed of a contact that began, m/s. |

## Debug lines

`debugDraw2D(world, out)` writes the outline of every collider into `out` as `x0, y0, x1, y1` segments in metres, +Y up, and returns the segment count. A polygon gives one segment per edge, a circle 16. It stops at the last whole segment that fits and allocates nothing.

## Following a body

To [display a physics body](../../guides/physics2d.md) with [the 2D renderer](2d.md#following-physics-bodies), call `sprite.follow(body)`. For many bodies, convert the output of `writePoses` to [crowd poses](../../guides/2d-advanced.md#move-a-crowd) by reversing Y and rotation. See [Move a crowd of bodies](../../guides/physics2d.md#move-a-crowd-of-bodies). Try 2D physics live in the [Playground](https://zorzajs.vercel.app/playground/).

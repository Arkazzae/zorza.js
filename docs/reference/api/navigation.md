# Route finding

> [!WARNING]
> `zorzajs/navigation` is experimental in 0.9.0. Its names and options may change in a later minor release.

Import from `zorzajs/navigation` (`src/navigation/index.ts`). The entry finds the shortest route of one character over a prepared navigation mesh and walks a [character controller](physics.md) along it. The engine never loads it. The finder runs in the browser, in a worker and in Node, and its results are the same on every machine for the same calls.

Guide: [Route finding](../../guides/navigation.md). Where the method comes from and what it costs: [the record](../../development/experiments/route-finding.md).

```ts
import { createNavMesh, RouteFinder, RouteFollower } from 'zorzajs/navigation';

const mesh = createNavMesh(data);                 // { vertices, polygons, doors? }
const finder = new RouteFinder(mesh);
const route = finder.find(start, goal);           // the same object each call
mesh.setDoorClosed('north', true);

const follower = new RouteFollower(character, finder, { speed: 3 });
follower.goTo(goal);
follower.step(dt);                                // each frame, before world.step(dt)
```

## The mesh must be prepared for the agent

A route runs along the walls of the mesh and turns exactly at their corners. So the walls of the mesh must stand at least the agent's radius, plus the controller's `skin`, inside the real walls. The entry does not move them. There is no radius option. A passage narrower than the agent must be left out of the mesh.

## `createNavMesh(data): NavMesh`

<!-- members: zorzajs/navigation NavMeshData -->
| `NavMeshData` | Type | Meaning |
| --- | --- | --- |
| `vertices` | `ArrayLike<number>` | x, y, z of each vertex, y up, each within 1,000,000 m of the origin |
| `polygons` | `ArrayLike<ArrayLike<number>>` | Vertex indices of each polygon: three or more, convex seen from above, in either winding. A vertex on a side may stand up to 2 µm inside it |
| `doors` | `Record<string, [number, number][]>`, optional | Named lists of edges, each shared by two polygons, that close and open together. An edge is in one door at most |

An edge that two polygons share can be crossed. Every other edge is a wall. Polygons that touch at one point only are not connected there. The call throws an `EngineError` that names the first vertex, polygon, edge or door that is wrong.

| `NavMesh` | Meaning |
| --- | --- |
| `setDoorClosed(name, closed)` | Closes or opens every edge of a door. It allocates nothing and takes time in proportion to the mesh |
| `polygonCount`, `portalCount` | Polygons, and edges shared by two of them |
| `bytes` | Bytes of the mesh's arrays |
| `revision` | Goes up each time a door changes state |

## `new RouteFinder(mesh)`

`finder.find(start, goal)` takes two points, x, y, z each, on or near the floor. It returns a `Route`: the same object on every call, rewritten. All arrays are sized when the finder is made, so a query allocates nothing and cannot run out of room. `finder.bytes` is their size, and `finder.mesh` the mesh.

| `Route` | Meaning |
| --- | --- |
| `status` | `'found'`, or `'unreachable'` when closed doors or the shape of the mesh cut the goal off. The route then ends at the reachable point nearest to the goal |
| `waypoints`, `count` | x, y, z of `count` waypoints, the start first. They are the turns, and the points where the floor changes slope |
| `length` | Length of the waypoint path, m |
| `portals`, `portalCount` | The shared edges the route crosses, in the order it crosses them |
| `startMoved`, `goalMoved` | How far each end was moved, m. Above 0 for a point off the mesh |
| `searched` | Polygons the search looked through, repeats included. It is the cost of the query |

- The route is the shortest over the mesh, measured on the ground plane (XZ). Heights follow the floor and do not count in the choice.
- A point off the mesh moves to the nearest point of it. The distance includes height, so of two floors one over another the nearer one is taken. Pass the point of the character's feet, not of its centre.
- A point on the line of a closed door, or where two parts of the floor touch at one point, has floor on two sides. A route never ends there: its end lies 1 mm inside the side it arrives on, so the next query from there starts on that side, and `goalMoved` says 0.001 for a goal on such a line. A start given exactly there is taken to be on the side of the polygon listed first.
- A point within about a nanometre of an edge or a corner counts as on it. The distance grows with the longest edge of the mesh, to 0.2 µm for an edge of 1 km.
- A little further from a line than that, the answer can still be wrong. This takes a sight line that passes a corner within about 0.3 nm for each metre of its length. Such a route can end on the wrong side of a closed door's corner, or be called `'unreachable'` on open floor.
- The cost of a query grows with the area between the start and the goal, not with the size of the mesh. An unreachable goal reads the whole reachable part for the nearest point.

## `new RouteFollower(character, finder, options)`

The follower steers one `CharacterController` of `zorzajs/physics` over XZ and leaves height to gravity and the controller. This entry imports the controller as a type only.

<!-- members: zorzajs/navigation RouteFollowerOptions -->
| Option | Default | Meaning |
| --- | ---: | --- |
| `speed` | — | Walking speed, m/s, above 0 |
| `stuckAfter` | 1 | Seconds without coming 0.05 m closer to the next waypoint after which `stuck` is set |

| Member | Meaning |
| --- | --- |
| `goTo(goal)` | Takes the route from the character's feet to `goal` and returns it. The object is the finder's. A goal that is not three numbers is refused and the old one stays |
| `step(dt, gravity = 9.81)` | One frame of walking. Call it before `world.step(dt)` |
| `stop()` | Forgets the route |
| `done` | True once nothing is left to walk |
| `reachable` | False while the goal is cut off and the character walks to the nearest point |
| `stuck` | True while the character makes no progress. It keeps trying |
| `replans` | Routes taken because a door changed |
| `next`, `count`, `speed` | The waypoint being walked to, their number, and the speed, which can be written: above 0, like the option |

The follower plans again in `step` when a door that its route crosses has closed, and, while the goal is unreachable, when any door changes.

A follower that has arrived at its goal stays where it is. A route taken again starts 1 mm back towards where the character came from, so that a character standing exactly on a door's corner keeps its side. It does not plan again when a door elsewhere opens a shorter way; call `goTo` for that. It does not steer round bodies the mesh does not know of, or other agents.

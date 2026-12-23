# Route finding for one NPC

Experiment for the 0.9.0 plan row [Route finding for one NPC](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can one character find its way over a prepared navigation mesh with a small TypeScript module: a route with two
alternatives, a closed door, an unreachable goal, walked by the [character controller](../../../src/physics/character.ts)
through real colliders? What do a query and the mesh cost at 100, 1,000 and 10,000 polygons?

Mesh generation and crowd simulation are out of scope.

## Set-up

Base commit `cd667dc4`. The code was in `examples/route-finding-experiment/`, with nothing in `src/` or in the
package exports. The sections up to the decision describe that code, which the module has replaced
([after adoption](#after-adoption)).

| File | Contents |
| --- | --- |
| `nav-mesh.ts` | The data form, its validation, portals, doors. Imports only `core/assert.ts` |
| `route-finder.ts` | A* over the portals, then the funnel algorithm. Imports only the mesh and `core/assert.ts` |
| `follow.ts` | Walks a `CharacterController` along a route |
| `two-routes.ts`, `main.ts` | The room and the page |

The data is JSON: `vertices` (x, y, z), `polygons` (vertex indices, convex in XZ, either winding) and optional named
`doors`, each a list of shared edges. A shared edge is a portal and any other edge is a wall. A closed door marks its
portals closed; in the room a door is a strip of polygons with a portal on each side, so a closed door keeps the route
clear of the door's own collider.

A* runs over a graph whose nodes are portal midpoints, with the straight line to the goal as heuristic. The funnel
algorithm then pulls a string through the chosen corridor of polygons. Ties go to the lower index, the arithmetic is
`+ − × ÷` and `Math.sqrt`, and after construction a query allocates nothing.

The `radius` option moves a portal end on a wall that far along the portal, and closes a portal too short for that.

Linux 6.18, 20 threads, Node 26.15. Other builds ran at the same time (load average 30 to 46), so **every time below is
preliminary**.

```
node --test test/navigation/navigation.test.ts
node test/navigation/measure.ts
node tools/build.ts && node tools/shot.ts --page examples/route-finding-check/index.html --url-params backend=webgpu
```

## Results

### The room

A 12 × 8 m room with a block in the middle, a 2 m passage north of it and a 3 m passage south, each with a door;
10 m straight from start to goal. Expected values were worked out by hand. The capsule's radius is 0.3 m and the
finder's 0.4 m.

| Case | Result |
| --- | --- |
| Both doors open | North route, corners (4, 1.6) and (8, 1.6), 10.62 m |
| North door closed | South route, corners (4, 5.4) and (8, 5.4), 11.68 m |
| Both closed | Unreachable; the route ends at (5.5, 1.6), the reachable point nearest the goal |
| Finder radius 1.2 m | South route: the north passage is too narrow |
| Start in the block, goal outside the room | Moved to the nearest point; the distance is reported |

The character walks all three door cases through static box colliders, with a door's collider added when it closes. No
step put the capsule inside a wall or a closed door. The page repeats the three cases in the browser and passed on
WebGPU and on WebGL 2.

### Correctness

On every query compared, the cost A* found equals that of a plain Dijkstra search over the same graph (largest
difference 2 × 10⁻¹⁵ m), and the waypoint path equals the shortest path inside its corridor, computed by a separate
visibility search. The test does this on 60 random meshes of quads and jittered triangles; the measurement script does
the cost check on 812 queries of the meshes below and the path check on the 796 of them that have a corridor to
compare.

### Cost

Random grids with a fifth of the cells missing, 600 random queries each, after one warm-up pass.

| Mesh | Polygons | Load | Mesh arrays | Finder arrays | Query p50 | p95 | Slowest |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| quads | 96 | 2.5 ms | 9 KB | 48 KB | 0.009 ms | 0.015 ms | 0.03 ms |
| quads | 1,010 | 15 ms | 96 KB | 529 KB | 0.047 ms | 0.11 ms | 2.9 ms |
| quads | 10,016 | 65 ms | 949 KB | 5.2 MB | 0.44 ms | 3.4 ms | 8.9 ms |
| triangles | 100 | 0.4 ms | 7 KB | 37 KB | 0.006 ms | 0.012 ms | 0.03 ms |
| triangles | 986 | 1.6 ms | 66 KB | 373 KB | 0.041 ms | 0.11 ms | 11 ms |
| triangles | 10,094 | 115 ms | 665 KB | 3.9 MB | 0.36 ms | 1.3 ms | 9.5 ms |

Unreachable goals (3 to 23 per mesh on four of them) had a median between 0.006 and 0.25 ms. The slowest times and the
load times vary several-fold between runs on a loaded machine. Most of the finder's memory is the A* queue, sized for
the worst case, and could be made smaller.

## What failed or falls short

**The radius option does not keep the radius.** Moving a portal end along the portal leaves less than the radius
beside a corner that the path passes at an angle. On the grids, between points 0.5 m from every side and with a radius
of 0.3 m, 76 to 100% of routes came closer than 0.295 m to a wall, down to 0.212 m (the radius over √2). The room's
walk succeeds because the finder's radius (0.4 m) leaves room for this and the controller slides along walls.
A mesh **prepared** for the radius, with its walls already moved in, kept 0.3 m on every route at radius 0. So the
radius belongs in mesh preparation, as other navigation-mesh pipelines have it. The option is still useful to refuse
narrow passages. An exact query-time radius needs a funnel over circles around the corners, which was not built.

**The route is not always the shortest over the mesh.** A* chooses the corridor by the distance between portal
midpoints. Length against the true shortest path (visibility search over the whole grid):

| Mesh | Median | p95 | Worst |
| --- | ---: | ---: | ---: |
| 96 quads | 1.00 | 1.01 | 1.63 |
| 1,010 quads | 1.02 | 1.14 | 1.16 |
| 100 triangles | 1.00 | 1.33 | 3.50 |
| 986 triangles | 1.01 | 1.24 | 1.87 |

Large convex polygons suit this method. Many small triangles do not.

**Other limits.**

- Finding the polygon under the start and the goal looks at every polygon. A grid over the mesh would help large ones.
- A moved start or goal respects the walls of its own polygon, not a wall corner of a neighbouring one.
- Overlapping floors are told apart by height, which was checked only on a single sloped floor.
- The follower steers over XZ and does not replan when something else blocks it.
- One agent. Nothing avoids other agents.
- Only the JSON form exists; no binary form was defined.

## Size

Minified with esbuild, as a bundle of its own.

| Part | Minified | gzip |
| --- | ---: | ---: |
| Mesh and finder, with the engine's error class | 11,030 B | 4,615 B |
| Follower (without the character controller) | 946 B | 516 B |

No current page downloads any of it.

## Proposed API

An optional entry, `zorzajs/navigation`:

```ts
const mesh = createNavMesh(data);              // { vertices, polygons, doors? }
const finder = new RouteFinder(mesh, { radius: 0 });
const route = finder.find(start, goal);        // the same object each call
route.status;                                  // 'found' | 'unreachable'
route.waypoints; route.count;                  // x, y, z each
mesh.setDoorClosed('north', true);

const follower = new RouteFollower(character, 3);
follower.follow(route);
follower.step(dt);                             // each frame, before world.step()
```

## Decision (proposal to the owner)

**Owner's decision, 2026-12-23: adopted in 0.9.0 as experimental.** What changed is [below](#after-adoption).

**Adopt later, as the optional entry `zorzajs/navigation`, when a game needs a walking NPC.** The core holds up:
correct on its graph, deterministic, free of allocation and about 4.6 KB gzip, and it can move as it is. Do not adopt
it in 0.9.0 without a game, because two choices depend on one:

- where meshes come from. The entry should require a mesh prepared for the agent's radius and say so, unless a game
  needs agents of several sizes on one mesh, which calls for the circle funnel;
- the shape of its polygons, which decides whether the midpoint corridor is good enough.

Before adoption: add a point-location grid for large meshes, size the queue more tightly, and repeat the timings on a
quiet machine.

## After adoption

The module is [`src/navigation/`](../../../src/navigation/index.ts), the entry `zorzajs/navigation`
([reference](../../reference/api/navigation.md), [guide](../../guides/navigation.md),
[check page](../../../examples/route-finding-check/)).

**The search is exact.** A* over portal midpoints and the funnel were replaced by A* over the corners the walls stick
into, where each corner's neighbours are found by pushing the cone of directions seen from it through the portals
(Lozano-Pérez and Wesley 1979; the triangular expansion of Bungiu and others, 2014). Polyanya (Cui, Harabor and
Grastien, IJCAI 2017) is also exact; it was not taken because the size of its queue has no simple bound, and here the
queue holds each corner once.

**The visibility search of the experiment was wrong in one way.** It let a path pass the single point where two
missing cells and two present ones meet diagonally, which has no width. So part of the excess length in the table
above, up to the worst 3.50, was not the finder's. The corrected search and a second, independent one over the mesh
([meshes.ts](../../../test/navigation/meshes.ts)) both agree with the module to within one part in a million on all
600 queries of each of the four meshes, and the second also on jittered meshes with closed doors.

**The radius option is gone.** The mesh must be prepared for the agent's radius. The option did not keep the radius,
and refusing short portals does not refuse narrow passages either: on small triangles it also closes wide ones.

Also: a grid finds the polygon under a point; all arrays have a size proved at load; a moved point lies on the
prepared mesh and so keeps its distance from every wall; two floors joined by ramps are tested, walked by the
character controller; the follower plans again when a door on its route closes and reports when it is stuck.

Cost on the same random grids, 600 queries each, Linux 6.18, 20 threads, Node 26.15, load average about 16, so
**every time is preliminary**. Short: the goal within 4 m of the start in x and in z.

| Mesh | Polygons | Load | Mesh arrays | Finder arrays | Query p50 | p95 | Slowest | Short p50 | Short p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| quads | 96 | 2.2 ms | 19 KB | 14 KB | 0.020 ms | 0.044 ms | 0.08 ms | 0.007 ms | 0.013 ms |
| quads | 1,010 | 5.7 ms | 191 KB | 135 KB | 0.085 ms | 0.35 ms | 0.99 ms | 0.009 ms | 0.018 ms |
| quads | 10,016 | 30 ms | 1.9 MB | 1.4 MB | 0.59 ms | 2.8 ms | 6.6 ms | 0.011 ms | 0.026 ms |
| triangles | 100 | 0.1 ms | 15 KB | 11 KB | 0.011 ms | 0.026 ms | 0.05 ms | 0.008 ms | 0.018 ms |
| triangles | 986 | 0.5 ms | 145 KB | 95 KB | 0.057 ms | 0.20 ms | 0.79 ms | 0.011 ms | 0.023 ms |
| triangles | 10,094 | 4.9 ms | 1.5 MB | 0.92 MB | 0.44 ms | 2.0 ms | 5.7 ms | 0.017 ms | 0.040 ms |

Still true: one agent, no avoidance, no mesh generation and no binary form of the mesh. A game has not used the
module yet.

# Route finding

> [!WARNING]
> `zorzajs/navigation` is experimental in 0.9.0. Its names and options may change in a later minor release.

`zorzajs/navigation` walks one character to a goal across a level: round walls, up ramps and through doors. It takes jumps and ladders that you name. It does not build the mesh it walks on, and it does not keep several characters apart. The calls are in the [reference](../reference/api/navigation.md).

```ts
import { createNavMesh, RouteFinder, RouteFollower } from 'zorzajs/navigation';
import { CharacterController } from 'zorzajs/physics';

const mesh = createNavMesh(await (await fetch('level-nav.json')).json());
const finder = new RouteFinder(mesh);
const character = new CharacterController(world, { radius: 0.3, halfHeight: 0.5, position: [1, 0.81, 3] });
const follower = new RouteFollower(character, finder, { speed: 3 });

follower.goTo([11, 0, 3]);

// In the fixed update:
follower.step(dt);
world.step(dt);
```

## Where a mesh comes from

A navigation mesh is a floor plan made of convex polygons. It is separate from the geometry you draw, and much simpler. Neighbouring polygons share a whole edge: the same two vertex indices. Where one side of an edge is longer than the other, split the longer polygon so that the vertices meet.

Prepare the mesh for the agent. Draw its edges at least the capsule's radius plus the controller's `skin` inside every wall and obstacle, about 0.4 m for a radius of 0.3 m. Leave out passages narrower than the agent. Routes run exactly along these edges.

A small level can be written by hand:

```ts
// An L-shaped corridor: a quad down one arm, a triangle in the corner and a quad up the other.
const data = {
  vertices: [0, 0, 0, 8, 0, 0, 8, 0, 2, 0, 0, 2, 10, 0, 0, 10, 0, 8, 8, 0, 8],
  polygons: [[0, 1, 2, 3], [1, 4, 2], [2, 4, 5, 6]],
};
```

For a larger level, model the floor plan in Blender or another tool as a second, flat mesh, with quads or other convex faces, and merge duplicate vertices. Export it in a format that keeps the faces, such as OBJ, and convert it once:

```ts
// node floor-to-nav.ts floor.obj > level-nav.json    (OBJ exported with Y up)
import { readFileSync } from 'node:fs';

const vertices: number[] = [], polygons: number[][] = [];
for (const line of readFileSync(process.argv[2], 'utf8').split('\n')) {
  const [kind, ...parts] = line.trim().split(/\s+/);
  if (kind === 'v') vertices.push(...parts.slice(0, 3).map(Number));
  if (kind === 'f') polygons.push(parts.map((p) => Number(p.split('/')[0]) - 1));
}
console.log(JSON.stringify({ vertices, polygons }));
```

`createNavMesh` checks the result and names the first polygon that is not convex, or the first edge that three polygons share.

A polygon may keep a vertex part way along a side. Rounded coordinates leave such a vertex beside the line, and the mesh accepts it up to 2 µm inside: six decimals, as OBJ files have them, are enough. Write more digits than that rather than fewer. Coordinates rounded to three decimals are refused where the vertex falls inwards.

## Doors

A door is a list of shared edges with a name. Cut a narrow strip of polygons where the door stands and name the edges on both of its sides, so that a closed door keeps routes clear of the door's own collider.

```ts
const mesh = createNavMesh({ vertices, polygons, doors: { gate: [[2, 8], [3, 9]] } });

mesh.setDoorClosed('gate', true);   // add the door's collider at the same time
```

An edge belongs to one door at most.

A follower on its way through the gate takes another route on its next step. `follower.reachable` turns false when there is none, and `follower.stuck` turns true when something the mesh does not know of blocks the character.

## Jumps, drops and ladders

A link joins two points that are not walked between, one way. The follower stops at its start; the game plays the move and calls `finishLink()`.

```ts
const mesh = createNavMesh({ vertices, polygons, links: [{ from: [4, 0, 1], to: [6, 0, 1], kind: 'jump' }] });

// In the fixed update, before follower.step(dt):
if (follower.link >= 0 && !jumping) startJump(mesh.links[follower.link].to);
// When the jump has landed:
follower.finishLink();
```

## Different ways for different walkers

Give polygons an area, such as 1 for mud, and weigh the areas for each walker. A higher number is avoided more. Link kinds are weighed the same way, and `Infinity` forbids one.

```ts
const mesh = createNavMesh({ vertices, polygons, areas, links });
const follower = new RouteFollower(character, finder, { speed: 3, costs: { areas: [1, 4], links: new Map([['ladder', Infinity]]) } });
```

The [reference](../reference/api/navigation.md#weighing-areas-and-links) says how exact a weighed route is and what it costs.

The [check page](../../examples/route-finding-check/) shows a room with two doors.

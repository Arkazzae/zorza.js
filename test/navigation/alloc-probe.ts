// Run by navigation.test.ts in processes of its own: repeated queries reach a path through many turns and portals, a
// straight one, points off the mesh, changes of slope, doors opening and closing and an unreachable goal, and then
// weighed areas and links taken, priced and refused.
import { createNavMesh, RouteFinder } from '../../src/navigation/index.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { roomMesh } from '../../examples/route-finding-check/two-routes.ts';

const data = roomMesh(), vertices = Array.from(data.vertices);
for (let i = 0; i < vertices.length; i += 3) vertices[i + 1] = Math.max(0, vertices[i] - 6) * 0.25;
const mesh = createNavMesh({ ...data, vertices }), finder = new RouteFinder(mesh);
const ends = [[1, 0, 3], [11, 1.25, 3], [3, 0, 4], [6, 0, 3.5], [20, 1, 9]];
let found = 0, cut = 0;
const queries = (frames: number): void => {
  for (let f = 0; f < frames; f++) {
    mesh.setDoorClosed('north', (f & 1) === 1);
    mesh.setDoorClosed('south', (f & 2) === 2);
    const route = finder.find(ends[f % 5], ends[(f * 3 + 1) % 5]);
    if (route.status === 'found') found++; else cut++;
  }
};
queries(40);
if (found === 0 || cut === 0) throw new Error('the probe needs routes found and cut off');
// A query searches the mesh, which the default 200,000 frames a window make minutes of on a CI runner: a tenth of them
// under ten times the bound a frame holds a window to the same 2,000 B.
const FRAMES = 20_000, LIMIT = 0.1;
await checkExactHeap('route queries', queries, FRAMES, LIMIT);

// Areas by column, a border point every 0.3 m, a link over the block and a ladder back.
const weighed = createNavMesh({
  ...data, vertices, areas: Array.from(data.polygons, (_, p) => p % 3), borderSpacing: 0.3,
  links: [{ from: [3, 0, 3], to: [9, 0.75, 3], kind: 'jump', cost: 6.1 }, { from: [11, 1.25, 1], to: [1, 0, 1], kind: 'ladder' }],
});
const other = new RouteFinder(weighed);
const profiles = [
  { areas: [1, 1.5, 4] }, { areas: [3, 1, 2], links: new Map([['jump', 3.5], ['ladder', 2.5]]) },
  { links: new Map([['jump', Infinity], ['ladder', 1.5]]) },
];
let taken = 0, walked = 0;
const costly = (frames: number): void => {
  for (let f = 0; f < frames; f++) {
    weighed.setDoorClosed('north', (f & 1) === 1);
    const route = other.find(ends[f % 5], ends[(f * 3 + 1) % 5], profiles[f % 3]);
    let link = false;
    for (let i = 0; i < route.count; i++) if (route.links[i] >= 0) link = true;
    if (link) taken++; else walked++;
  }
};
costly(60);
if (taken === 0 || walked === 0) throw new Error('the probe needs routes with and without links');
await checkExactHeap('weighed route queries', costly, FRAMES, LIMIT);

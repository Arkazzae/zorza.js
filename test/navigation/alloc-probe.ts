// Run by navigation.test.ts in processes of its own: repeated queries reach a path through many turns and portals, a
// straight one, points off the mesh, changes of slope, doors opening and closing and an unreachable goal.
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
await checkExactHeap('route queries', queries);

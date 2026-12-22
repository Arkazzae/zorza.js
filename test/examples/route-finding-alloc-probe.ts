// Run by route-finding-experiment.test.ts in processes of its own: repeated queries reach a path through many
// portals, a path inside one polygon, points off the mesh, closed doors and an unreachable goal.
import { createNavMesh } from '../../examples/route-finding-experiment/nav-mesh.ts';
import { RouteFinder } from '../../examples/route-finding-experiment/route-finder.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { roomMesh } from '../../examples/route-finding-experiment/two-routes.ts';

const mesh = createNavMesh(roomMesh()), finder = new RouteFinder(mesh, { radius: 0.4 });
const ends = [[1, 0, 3], [11, 0, 3], [3.9, 0, 4], [6, 0, 3.5], [20, 0, 9]];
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

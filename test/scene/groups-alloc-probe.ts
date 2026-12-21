// Run by groups.test.ts in processes of its own, under each inlining flag set: a steady frame that moves 1,000 nodes
// (instances carried by a turning group, and 1,000 groups moved one by one) allocates nothing.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import type { SceneNode } from '../../src/scene/groups.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const tri = buildMesh({ name: 'tri', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { onError: (m) => { throw new Error(m); } });
const scene = await engine.createScene({ meshes: [tri], materials: [{ name: 'paint' }] }, { groups: true });
const dyn = scene.internal.dynamic;

const cart = scene.createGroup();
for (let i = 0; i < 1000; i++) cart.add(scene.add(0, { position: [i % 10, 0, i % 7] }));
const loose: SceneNode[] = [];
for (let i = 0; i < 1000; i++) {
  const g = scene.createGroup({ position: [i, 0, 0] });
  g.add(scene.add(0));
  loose.push(g);
}
const positions = loose.map(g => g.position), turn = cart.rotation;
const flush = (): void => {
  dyn.dirty.fill(0); dyn.dirtyCount = 0; dyn.rangeFirst = 0; dyn.rangeEnd = 0;
  dyn.syncGroups!();
};
flush();

// The sampled count is the check: a window of so few frames is below what reading the heap itself costs.
await checkExactHeap('a group carrying 1,000 instances turns', (n) => {
  for (let i = 0; i < n; i++) {
    cart.position.x = i & 7;
    turn.y = i & 3;
    flush();
    if (dyn.dirtyCount !== 1000) throw new Error(`expected 1000 moved slots, got ${dyn.dirtyCount}`);
  }
}, 1_000, null);
await checkExactHeap('1,000 groups move one by one', (n) => {
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < positions.length; k++) positions[k].y = (i + k) & 7;
    flush();
    if (dyn.dirtyCount !== 1000) throw new Error(`expected 1000 moved slots, got ${dyn.dirtyCount}`);
  }
}, 1_000, null);
engine.destroy();

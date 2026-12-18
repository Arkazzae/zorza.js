import { checkExactHeap } from '../allocations/exact-heap.ts';
import { buildBottomTree } from '../../src/gi/trace/bottom.ts';
import { TraceScene } from '../../src/gi/trace/scene.ts';
import { ANY_HIT, ORIGIN_FRONT, PREPARED, prepareOrigins, trace, TraceQuery } from '../../src/gi/trace/traverse.ts';
import { closedRoom, random, type Fixture } from '../../bench/gi/trace/fixtures.ts';

function sceneOf(fixture: Fixture): TraceScene {
  const trees = fixture.meshes.map(mesh => buildBottomTree(mesh.positions, mesh.indices));
  const scene = new TraceScene(trees, fixture.instances.map(instance => instance.mesh));
  fixture.instances.forEach((instance, i) => scene.setTransform(i, instance.position, instance.rotation, instance.scale));
  return scene;
}
const fixture = closedRoom(), scene = sceneOf(fixture), query = new TraceQuery(scene);
const ray = new Float64Array(8), next = random(3), position = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1];
const rigid = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
// Keep the fixture RNG's boxed return values outside the measured frames.
const values = Float64Array.from({ length: 2000 * 32 * 7 }, next);
let cursor = 0;
const run = (frames: number): void => {
  for (let frame = 0; frame < frames; frame++) {
    // A crate moves and turns every frame, which rebuilds the top tree on the next trace.
    position[0] = -1.5 + 0.1 * (frame & 7); position[1] = 0.5; position[2] = 0.75;
    rotation[1] = 0.05 * (frame & 3);
    scene.setTransform(1, position, rotation, scale);
    scene.setRigid(3, position, rigid, (frame & 1) === 1);
    for (let n = 0; n < 32; n++) {
      for (let k = 0; k < 3; k++) ray[k] = fixture.min[k] + values[cursor++ % values.length] * (fixture.max[k] - fixture.min[k]);
      ray[3] = values[cursor++ % values.length] - 0.5; ray[4] = values[cursor++ % values.length] - 0.5; ray[5] = values[cursor++ % values.length] - 0.5; ray[6] = 3 + values[cursor++ % values.length]; ray[7] = 0;
      if (n === 0) prepareOrigins(scene, ray, query);
      trace(scene, ray, query, n === 0 ? ORIGIN_FRONT | PREPARED : n & 1 ? ANY_HIT : ORIGIN_FRONT);
    }
  }
};
run(20_000);
await checkExactHeap('GI traversal', count => run(count * 2), 1000, 'empty');

// Run by guides.test.ts: updating guides of things that move allocates nothing. The fake device's writes are made inert,
// so what is measured is the engine's own work: reading the sources, the segment builders and LineSet.update.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, updateCamera } from '../../src/engine.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const fake = installFakeWebGpu({ timestamps: false });
const engine = await createEngine(fake.canvas, { tier: 'high', onError: (m) => { throw new Error(m); } });
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const scene = await engine.createScene({
  meshes: [{ ...panel, pick: true }], materials: [{ unlit: true }],
  lights: [{ kind: 'spot', position: [1, 2, 3], direction: [0, -1, 0], range: 4, innerAngle: 0.2, outerAngle: 0.5 }],
}, { lines: true });
const object = scene.add(0);
const camera = engine.createCamera();
lookAt(camera, 3, 2, 5, 0, 0, 0);
updateCamera(camera, 1.5);
const guides = await scene.createGuides();
const all = [
  guides.grid({ extent: 2 }), guides.axes({ object }), guides.bounds(object), guides.bounds(object, { oriented: true }),
  guides.frustum(camera), guides.light(scene.lights[0]), guides.normals(object),
];
const device = fake.device() as unknown as { queue: { writeBuffer: () => void } };
device.queue.writeBuffer = () => {};
const transforms = scene.transforms, slot = object.slot;
let frame = 0;
const run = (frames: number): void => {
  for (let i = 0; i < frames; i++) {
    frame++;
    transforms[slot * 8] = frame & 7;
    for (let g = 0; g < all.length; g++) all[g].update();
  }
};
await checkExactHeap('guide updates', run, 2_000, 8);
engine.destroy();

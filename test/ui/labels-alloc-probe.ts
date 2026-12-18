// Run by labels.test.ts in processes of its own, under each inlining flag set: the labels' part of a frame (the hook the
// engine calls after rendering) allocates nothing when nothing moved, and nothing while objects move under labels that
// are disabled (placed, not written). The labels reach every branch: world places, followed instances with and without
// per-axis scale ratios, places off the canvas and behind the camera, enabled and disabled.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { updateCamera } from '../../src/scene-contract/camera.ts';
import { createLabels } from '../../src/index.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { FakeContainer, FakeElement } from './label-fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const ground = buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] });
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { onError: (m) => { throw new Error(m); } });
const scene = await engine.createScene({ meshes: [quad, ground], materials: [{ name: 'paint' }], statics: [{ mesh: 1 }] }, { stretch: true });
if (scene.internal.dynamic.st === null) throw new Error('the probe needs a stretch store');
const camera = engine.createCamera();
lookAt(camera, 0, 3, 12, 0, 0, 0);
updateCamera(camera, 800 / 600);
const labels = createLabels(scene, { container: new FakeContainer() as unknown as HTMLElement });
const COUNT = 40;
const objects = new Array<ReturnType<typeof scene.add>>(COUNT);
const all = [];
for (let i = 0; i < COUNT; i++) {
  objects[i] = scene.add(0);
  objects[i].position.set(i - 20, 0, 0);
  if ((i & 3) === 1) objects[i].scale.set(1, 2, 0.5);
  all.push(labels.add(new FakeElement() as unknown as HTMLElement, { follow: objects[i], offset: [0, 1, 0], anchor: [0.5, 1] }));
  all.push(labels.add(new FakeElement() as unknown as HTMLElement, { position: [i - 20, (i % 5) * 2, i % 3 === 0 ? 30 : 0] }));
}
const hook = scene.labelHost.labels;
if (hook === null) throw new Error('createLabels set no hook');
// The first frame shows and places what is in view; from then on nothing moves.
hook.frame(camera, 0, 0, 800, 600);
if (!all.some((l) => l.visible) || all.every((l) => l.visible)) throw new Error('the probe needs labels in view and out of it');
await checkExactHeap('labels, a still frame', (frames) => {
  for (let f = 0; f < frames; f++) hook.frame(camera, 0, 0, 800, 600);
});
for (let i = 0; i < all.length; i += 2) all[i].enabled = false;
for (let i = 1; i < all.length; i += 2) all[i].remove();
hook.frame(camera, 0, 0, 800, 600);
await checkExactHeap('labels, moving objects, disabled labels', (frames) => {
  for (let f = 0; f < frames; f++) {
    const t = (f & 15) * 0.125;
    // Straight into the transforms: the probe measures the labels, not the setter of the game's own loop.
    const tr = scene.internal.dynamic.transforms, mask = scene.internal.dynamic.slotMask;
    for (let i = 0; i < COUNT; i++) { const o = (objects[i]._handle & mask) * 8; tr[o] = i - 20 + t; tr[o + 1] = t; }
    hook.frame(camera, 0, 0, 800, 600);
  }
});
scene.destroy();
engine.destroy();
fake.restore();

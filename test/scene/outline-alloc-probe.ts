// Run by outline.test.ts: changing an outline set's colour, width and hidden opacity while it is live allocates nothing.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const fake = installFakeWebGpu({ timestamps: false });
const engine = await createEngine(fake.canvas, { tier: 'high', onError: (m) => { throw new Error(m); } });
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const scene = await engine.createScene({ meshes: [panel], materials: [{ unlit: true }] });
const set = (await createOutline(scene)).createSet();
set.add(scene.add(0));
// Held in an array, so the probe itself boxes no number it passes.
const reds = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875];
let frame = 0;
const run = (frames: number): void => {
  for (let i = 0; i < frames; i++) {
    frame++;
    set.width = 1 + (frame & 3);
    set.occluded = frame & 1;
    set.setColor(reds[frame & 7], reds[4], reds[2], 1);
  }
};
await checkExactHeap('outline style changes', run, 100_000);
engine.destroy();

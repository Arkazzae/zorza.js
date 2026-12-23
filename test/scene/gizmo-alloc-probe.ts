// Run by gizmo.test.ts: a frame's update() allocates nothing, at rest and while a drag holds the gizmo and the object
// and the camera move under it. The fake device's writes are made inert, so what is measured is the engine's own work.
import { createGizmo } from '../../src/scene/editing.ts';
import { lookAt } from '../../src/engine.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { editingRig, gizmoLength, PERSPECTIVE, project, WHOLE } from './editing-rig.ts';

const rig = await editingRig();
const bounds = { left: 10, top: 20, width: 800, height: 600 };
rig.canvas.getBoundingClientRect = () => bounds;
const camera = rig.camera(PERSPECTIVE);
const object = rig.scene.add('sbox');
const gizmo = createGizmo(rig.scene, { camera, canvas: rig.canvas, keyTarget: rig.keys });
gizmo.attach(object);
const device = rig.gpu.device() as unknown as { queue: { writeBuffer: () => void } };
device.queue.writeBuffer = () => {};
let frame = 0;
const transforms = rig.scene.transforms, slot = object.slot;
const run = (frames: number): void => {
  for (let i = 0; i < frames; i++) {
    frame++;
    // Every other frame nothing changes; else the object and the camera move.
    if (frame & 1) {
      transforms[slot * 8] = (frame & 7) * 0.01;
      camera.position[0] = 4 + (frame & 3) * 0.01;
    }
    gizmo.update();
  }
};
// V8 tiers up at counts of frames, and the exact samples must come after the last of them.
run(100_000);
await checkExactHeap('gizmo idle', run, 2_000, 8);
transforms[slot * 8] = 0;
lookAt(camera, ...PERSPECTIVE.eye, ...PERSPECTIVE.target);
const tip = project(PERSPECTIVE, WHOLE, [gizmoLength(PERSPECTIVE, WHOLE, [0, 0, 0]) * 0.85, 0, 0]);
rig.canvas.send('pointerdown', ...tip);
if (!gizmo.dragging) throw new Error('no drag');
run(100_000);
await checkExactHeap('gizmo dragging', run, 2_000, 8);
rig.engine.destroy();

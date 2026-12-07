// Run by mesh-picking.test.ts in a process of its own: a pick over statics and stretched, mirrored dynamic
// instances allocates nothing, hit or miss.

import { createMeshHit, createMeshPicker, pickMeshes } from '../../src/scene/mesh-picking.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { pickBox } from './pick-box.ts';

const picker = createMeshPicker({ meshes: [pickBox()], statics: [{ mesh: 0, position: [5, 0, 0], scale: [1, -2, 1] }] }, { meshes: [0] });
const n = 16;
const inst = {
  count: n, handles: new Int32Array(n), mesh: new Int32Array(n), visible: new Uint8Array(n),
  transforms: new Float32Array(n * 8), stretch: new Float32Array(n * 4),
};
for (let s = 1; s < n; s++) {
  inst.handles[s] = (1 << 12) | s; inst.visible[s] = 1;
  inst.transforms.set([s * 3 - 20, 0, 0, 1.5, 0, 0.38268343, 0, 0.9238795], s * 8);
  inst.stretch.set([s % 2 ? -1 : 1, 0.6, 0.8, 0], s * 4);
}
const ray = new Float32Array([0, 10, 0.2, 0, -1, 0]);
const hit = createMeshHit();
checkFrameAllocations('pickMeshes', frames => {
  for (let k = 0; k < frames; k++) {
    ray[0] = (k % 64) - 32;
    pickMeshes(picker, ray, inst, hit);
  }
}, 4);

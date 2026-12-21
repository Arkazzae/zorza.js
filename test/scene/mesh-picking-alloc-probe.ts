// Run by mesh-picking.test.ts in a process of its own: a pick over statics and stretched, mirrored dynamic
// instances allocates nothing, hit or miss.

import { createMeshHit, createMeshPicker, pickMeshes } from '../../src/scene/mesh-picking.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { pickBox } from './pick-box.ts';
import type { Many } from '../../src/scene/many.ts';

// The second mesh is a rigid part (every vertex on joint 1) whose two halves are imported copies; its slots 8 … 15 are
// a block of addMany.
const box = pickBox();
const vertices = new Uint8Array(box.vertexCount * 32);
for (let v = 0; v < box.vertexCount; v++) {
  vertices.set(box.vertices.subarray(v * 24, v * 24 + 24), v * 32);
  vertices[v * 32 + 24] = 1;
  vertices[v * 32 + 28] = 255;
}
const half = box.indices.byteLength / 2 / 2 - (box.indices.byteLength / 2 / 2) % 3;
const rigid = {
  ...box, layout: 'skinned' as const, vertices,
  instanceSources: [{ firstIndex: 0, indexCount: half, node: 3, instance: 0 }, { firstIndex: half, indexCount: box.indices.byteLength / 2 - half, node: 3, instance: 1 }],
};
const picker = createMeshPicker(
  { meshes: [box, rigid], statics: [{ mesh: 0, position: [5, 0, 0], scale: [1, -2, 1] }] }, { meshes: [0, 1] });
const n = 16;
const inst = {
  count: n, handles: new Int32Array(n), mesh: new Int32Array(n), visible: new Uint8Array(n),
  transforms: new Float32Array(n * 8), stretch: new Float32Array(n * 4),
  joints: new Float32Array(3 * 12), records: new Uint32Array(n * 2), firstItem: new Uint32Array(n), recordWords: 2, jointWord: 1,
  blocks: [{ _first: 8, _count: 8, alive: true } as unknown as Many],
};
for (let j = 0; j < 3; j++) inst.joints.set([1, 0, 0, 0, 0, 1, 0, 0.25 * j, 0, 0, 1, 0], j * 12);
for (let s = 1; s < n; s++) {
  inst.handles[s] = (1 << 12) | s; inst.visible[s] = 1; inst.mesh[s] = s % 2; inst.firstItem[s] = s;
  inst.transforms.set([s * 3 - 20, 0, 0, 1.5, 0, 0.38268343, 0, 0.9238795], s * 8);
  inst.stretch.set([s % 2 ? -1 : 1, 0.6, 0.8, 0], s * 4);
}
const ray = new Float32Array([0, 10, 0.2, 0, -1, 0]);
const hit = createMeshHit();
// Every kind of hit must occur, or the probe measures less than it says.
let blockHits = 0, sourceHits = 0;
for (let k = 0; k < 64; k++) {
  ray[0] = k - 32;
  if (pickMeshes(picker, ray, inst, hit)) { if (hit.block !== null) blockHits++; if (hit.sourceInstance >= 0) sourceHits++; }
}
if (blockHits === 0 || sourceHits === 0) throw new Error(`probe: ${blockHits} block hits, ${sourceHits} source hits`);
checkFrameAllocations('pickMeshes', frames => {
  for (let k = 0; k < frames; k++) {
    ray[0] = (k % 64) - 32;
    pickMeshes(picker, ray, inst, hit);
  }
}, 4);

// Run by mesh-picking.test.ts in a process of its own: a pick over statics and stretched, mirrored dynamic
// instances allocates nothing, hit or miss.

import { createMeshHit, createMeshPicker, pickAll, pickMeshes, syncPickMeshes } from '../../src/scene/mesh-picking.ts';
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

// Every hit into the caller's buffer, and the same over a mesh posed from its joints and a morph target.
const hits = Array.from({ length: 4 }, createMeshHit);
checkFrameAllocations('pickAll', frames => {
  for (let k = 0; k < frames; k++) {
    ray[0] = (k % 64) - 32;
    pickAll(picker, ray, inst, hits, 0xffffffff, null);
  }
}, 4);
const bendable = new Uint8Array(vertices);
for (let v = 0; v < box.vertexCount; v++) { bendable[v * 32 + 25] = 2; bendable[v * 32 + 28] = 128; bendable[v * 32 + 29] = 127; }
const posed = createMeshPicker({
  meshes: [box, { ...rigid, vertices: bendable, pick: 'posed', morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(box.vertexCount * 8).fill(1), scales: [1, 1, 1], weights: [0.5] } }],
});
let posedHits = 0;
for (let k = 0; k < 64; k++) {
  ray[0] = k - 32;
  posedHits += pickAll(posed, ray, inst, hits, 0xffffffff, null);
}
if (posedHits === 0) throw new Error('probe: no posed hit');
checkFrameAllocations('posed pick', frames => {
  for (let k = 0; k < frames; k++) {
    ray[0] = (k % 64) - 32;
    pickMeshes(posed, ray, inst, hit);
    pickAll(posed, ray, inst, hits, 0xffffffff, null);
  }
}, 4);

// Placements through their tree, one removed and some outside it as an edit leaves them, with a greatest distance.
const level = createMeshPicker({ meshes: [box], statics: Array.from({ length: 300 }, (_, i) => ({ mesh: 0, position: [(i % 20) * 3 - 30, 0, ((i / 20) | 0) * 3] })) }, { meshes: [0] });
syncPickMeshes(level, {
  addMeshes: { first: 1, descs: [] }, replaceMeshes: [], updateMeshes: [], release: { meshes: [] },
  addStatics: { first: 300, descs: [{ mesh: 0, position: [-30, 4, 0] }] }, removeStatics: [7],
}, [0]);
let levelHits = 0;
checkFrameAllocations('tree pick', frames => {
  for (let k = 0; k < frames; k++) {
    ray[0] = (k % 64) - 32;
    if (pickMeshes(level, ray, inst, hit, 1, 30)) levelHits++;
    pickAll(level, ray, inst, hits, 0xffffffff, null, 30);
  }
}, 4);
if (levelHits === 0) throw new Error('probe: no hit through the tree');

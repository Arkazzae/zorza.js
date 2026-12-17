// Steady frames of blended items keyed from the bits of their float32 squared distance (or orthographic depth), far
// and near, moving each frame, under both projections: the key and the sort must allocate nothing.
import { markDirty, prepareDynamicAt, spawnDynamic } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { ALL_VISIBILITY } from '../../src/scene-contract/views.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { fakeContent } from './fakes.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
const device = {
  createBuffer: (d: { label: string; size: number }) => ({ label: d.label, size: d.size, destroy() {} }),
  createBindGroup: () => ({}),
  queue: { writeBuffer: () => {} },
} as unknown as GPUDevice;
const { arena, materials } = fakeContent([1], [0]);
const N = 512;
const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, N, N);
const handles = new Int32Array(N);
for (let i = 0; i < N; i++) {
  const h = handles[i] = spawnDynamic(set, arena, materials, 0), o = h * 8, d = 10 ** (-2 + (11 * i) / N);
  set.transforms[o] = d * 0.1; set.transforms[o + 2] = -d; set.transforms[o + 3] = 0.5;
}
const view = mat4.lookAt(mat4.create(), [0, 0, 0], [0, 0, -1], [0, 1, 0]);
const perspective = mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 1e-3), view));
const ortho = mat4.frustumPlanes(new Float32Array(24),
  mat4.mul(mat4.create(), mat4.orthographicReverseZ(mat4.create(), -1e12, 1e12, -1e12, 1e12, -1e3, 1e13), view));
const persp = new Float64Array(6), axis = new Float64Array([0, 0, 0, 0, 0, -1]);
let frame = 0;
const run = (frames: number): void => {
  for (let f = 0; f < frames; f++, frame++) {
    // One item moves each frame, near or far of the others, so the order changes.
    const h = handles[frame % N], o = h * 8;
    set.transforms[o + 2] = (((frame / N) | 0) & 1) === 0 ? set.transforms[o + 2] * 1.5 : set.transforms[o + 2] / 1.5;
    markDirty(set, h);
    if ((frame & 2) === 0) prepareDynamicAt(set, arena, perspective, persp, false, ALL_VISIBILITY);
    else prepareDynamicAt(set, arena, ortho, axis, false, ALL_VISIBILITY);
  }
};
run(20_000);
if (set.visibleItems !== N) throw new Error(`${set.visibleItems} of ${N} items in view`);
// The exact sample is the measure. The global-heap observer reads 0.328 B/frame here with the key before the float
// bits as well (h3, Node 26), so it does not settle and is not asked to.
await checkExactHeap('blend keys and sort', run, 2_000, null);

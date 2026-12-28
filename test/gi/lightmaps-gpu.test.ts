// bakeLightmapsGpu under Node: its passes on the CPU (texels inside solids, the chart filter, seams) against values
// worked out by hand, and the bake on a fake device for its layout, the bound on each submission and cleanup. The
// kernel runs only on a GPU: examples/gi-bake-check.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { bakeLightmaps } from '../../src/gi/index.ts';
import { bakeLightmapsGpu } from '../../src/gi/gpu.ts';
import { lightmapAtlas, lightmapStatics } from '../../src/gi/lightmaps.ts';
import {
  blendSeams, fillEmbedded, filterTile, findSeams, seamStep, type LightmapTile,
} from '../../src/gi/path/lightmap-filter.ts';
import { fakeComputeDevice } from '../support/fake-compute-device.ts';

function tile(size: number): LightmapTile {
  const positions = new Float32Array(size * size * 3), normals = new Float32Array(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    positions.set([i % size, 0, Math.floor(i / size)], i * 3);
    normals[i * 3 + 1] = 1;
  }
  return {
    size, positions, normals, coverage: new Uint16Array(size * size).fill(1), light: new Float32Array(size * size * 6),
    variance: new Float32Array(size * size), embedded: new Uint8Array(size * size),
  };
}

test('a texel inside a solid takes the mean of the neighbours outside it, ring by ring', () => {
  const state = tile(4);
  // The left two columns lie inside; column 2 holds its row number.
  for (let i = 0; i < 16; i++) {
    state.embedded[i] = i % 4 < 2 ? 1 : 0;
    state.light[i * 6] = i % 4 < 2 ? 0 : Math.floor(i / 4) + 1;
  }
  assert.equal(fillEmbedded(state), 8);
  // Row 1 of column 1 sees rows 0 to 2 of column 2: (1 + 2 + 3) / 3.
  assert.equal(state.light[(4 + 1) * 6], 2);
  // Row 0 of column 1 is (1 + 2) / 2, row 1 is 2, so column 0's row 0 is their mean.
  assert.equal(state.light[0], 1.75);
  const closed = tile(2);
  closed.embedded.fill(1);
  assert.equal(fillEmbedded(closed), 0);
});

test('the filter keeps a constant, averages noise and leaves other surfaces out', () => {
  const state = tile(8);
  state.variance.fill(1);
  state.light.fill(0.5);
  filterTile(state);
  assert.ok(state.light.every(v => Math.abs(v - 0.5) < 1e-6));
  // Noise about 1 on the plane y = 0; the right half is a wall with light 9.
  for (let i = 0; i < 64; i++) {
    const wall = i % 8 >= 4;
    if (wall) state.normals.set([1, 0, 0], i * 3);
    state.light.fill(wall ? 9 : 1 + ((i % 8 + Math.floor(i / 8)) % 2 ? 0.2 : -0.2), i * 6, i * 6 + 6);
  }
  filterTile(state);
  for (let i = 0; i < 64; i++) {
    if (i % 8 >= 4) assert.ok(Math.abs(state.light[i * 6] - 9) < 1e-5, `wall ${i}: ${state.light[i * 6]}`);
    else assert.ok(Math.abs(state.light[i * 6] - 1) < 0.08, `floor ${i}: ${state.light[i * 6]}`);
  }
});

// Two triangles of a square, each with a chart of its own: the diagonal is the only seam.
const split = buildMesh({
  name: 'split', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 3, 4, 5],
  lightmapUvs: [0, 0, 1, 0, 1, 0.4, 0, 0.6, 1, 1, 0, 1],
});

test('a shared edge with two charts is a seam, and blending closes its step', () => {
  const content = { meshes: [split], statics: [{ mesh: 0 }] };
  const atlas = lightmapAtlas(content, { tileSize: 32 }), statics = lightmapStatics(content.statics);
  statics[0] = { mesh: 0, lightmap: { atlas: 0, scale: [28 / 32, 28 / 32], offset: [2 / 32, 2 / 32] } };
  const pixels = 32 * 32, filled = new Uint8Array(pixels).fill(1);
  const seams = findSeams(atlas, content, statics, filled);
  // The diagonal spans 28 texels across and 0.4 × 28 up on the longer chart; two points a texel.
  assert.equal(seams.length, Math.ceil(Math.hypot(28, 0.4 * 28) * 2));
  const data = new Float32Array(pixels * 8);
  for (let p = 0; p < pixels; p++) data.fill(p % pixels < pixels / 2 ? 0.2 : 0.4, p * 4, p * 4 + 3);
  const before = seamStep(data, pixels, seams);
  assert.ok(before > 40, `${before}`);
  blendSeams(data, pixels, seams);
  assert.ok(seamStep(data, pixels, seams) < 1, `${seamStep(data, pixels, seams)}`);
  // Two triangles that agree on the edge's coordinates have no seam.
  const whole = buildMesh({
    name: 'whole', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    indices: [0, 1, 2, 0, 2, 3], lightmapUvs: [0, 0, 1, 0, 1, 1, 0, 1],
  });
  assert.equal(findSeams(atlas, { meshes: [whole], statics: [{ mesh: 0 }] }, statics, filled).length, 0);
});

const content = { meshes: [split], statics: [{ mesh: 0 }, { mesh: 0, position: [3, 0, 0] }] };

test('the GPU bake lays out its atlas as the CPU bake and bounds each submission', async () => {
  const fake = fakeComputeDevice();
  const options = { tileSize: 16, samples: 3, sky: [1, 1, 1] };
  const cpu = await bakeLightmaps(content, options), gpu = await bakeLightmapsGpu(fake.device, content, options);
  assert.deepEqual(gpu.statics, cpu.statics);
  assert.deepEqual([gpu.lightmaps.width, gpu.lightmaps.atlasCount, gpu.coveredTexels, gpu.paths],
    [cpu.lightmaps.width, cpu.lightmaps.atlasCount, cpu.coveredTexels, cpu.paths]);
  // Alpha marks the same texels, gutters included.
  const alpha = (data: Uint16Array) => data.filter((_, i) => i % 4 === 3);
  assert.deepEqual(alpha(gpu.lightmaps.data), alpha(cpu.lightmaps.data));
  assert.equal(fake.passes.length, 2);
  assert.ok(fake.passes.every(p => p.entry === 'bake' && p.groups * 64 >= cpu.coveredTexels / 2));
  assert.ok(fake.buffers.every(b => b.destroyed));
});

test('a dispatch of a chart with few texels traces at most 256 samples, and an abort acts between dispatches', async () => {
  const one = { meshes: [split], statics: [{ mesh: 0 }] };
  // At most 144 texels: 2^21 paths alone would let one invocation loop over more than 14,000 samples.
  const fake = fakeComputeDevice();
  await bakeLightmapsGpu(fake.device, one, { tileSize: 16, samples: 1000 });
  assert.equal(fake.passes.length, 4);
  // The last dispatch takes the rest: samples 768 to 999 of 1000.
  assert.deepEqual([...new Uint32Array(fake.all('path.bake')[0].bytes.buffer).subarray(0, 3)], [768, 232, 1000]);
  const stopped = fakeComputeDevice();
  const signal = { aborted: false, throwIfAborted() { if (this.aborted) throw new Error('aborted'); } };
  const queue = stopped.device.queue;
  queue.onSubmittedWorkDone = () => { signal.aborted = true; return Promise.resolve(undefined); };
  await assert.rejects(bakeLightmapsGpu(stopped.device, one, { tileSize: 16, samples: 1000, signal }), /aborted/);
  assert.equal(stopped.passes.length, 1);
  assert.ok(stopped.buffers.every(b => b.destroyed));
});

test('the GPU bake refuses what the CPU bake refuses and releases its buffers', async () => {
  const fake = fakeComputeDevice();
  await assert.rejects(bakeLightmapsGpu({} as GPUDevice, content), /bakeLightmapsGpu needs a WebGPU device/);
  await assert.rejects(bakeLightmapsGpu(fake.device, content, { samples: 0 }), /Invalid lightmap samples/);
  await assert.rejects(bakeLightmapsGpu(fake.device, content, { tileSize: 1 }), /Invalid lightmap tile size/);
  const flat = buildMesh({ name: 'flat', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
  await assert.rejects(bakeLightmapsGpu(fake.device, { meshes: [flat], statics: [{ mesh: 0 }] }), /UV2/);
  const signal = { aborted: false, throwIfAborted() { if (this.aborted) throw new Error('aborted'); } };
  await assert.rejects(bakeLightmapsGpu(fake.device, content, { samples: 1, signal, onProgress: () => { signal.aborted = true; } }), /aborted/);
  assert.ok(fake.buffers.every(b => b.destroyed));
});

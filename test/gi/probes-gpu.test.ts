// createGpuDiffuseGi under Node on a fake device: refusals, the batches it submits, what it publishes from sums written
// by hand, and cleanup. The kernels run only on a GPU: examples/gi-probe-check.
import assert from 'node:assert/strict';
import test from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { createGpuDiffuseGi } from '../../src/gi/gpu.ts';
import type { DiffuseGiOptions } from '../../src/gi/index.ts';
import { fakeComputeDevice } from '../support/fake-compute-device.ts';

const options: DiffuseGiOptions = {
  bounds: { min: [0, 0, 0], max: [1, 1, 1] }, size: [2, 2, 2], raysPerProbe: 64, maxRayDistance: 10,
  meshes: [{ ...box(1, 1, 1), albedo: [0.5, 0.5, 0.5], position: [5, 0, 0] }],
  lights: [{ kind: 'point', position: [0, 2, 0], intensity: 1 }],
};

/** What the reduce kernel would leave: per job, six lobes of weight 2 holding rgb, and the back faces. */
function results(fake: ReturnType<typeof fakeComputeDevice>, rgb: number[], backfaces: (job: number) => number): void {
  const [buffer] = fake.all('path.probe.results');
  const data = new Float32Array(buffer.bytes.buffer);
  data.fill(0);
  for (let job = 0; job < data.length / 56; job++) {
    for (let face = 0; face < 6; face++) {
      data.set([rgb[0] * 2, rgb[1] * 2, rgb[2] * 2, 2, 1, 0.5], job * 56 + face * 8);
    }
    data.set([backfaces(job), 0.2, 0, 0, 1, 0, 0, 0], job * 56 + 48);
  }
}

test('options and budgets the CPU producer refuses are refused', async () => {
  const fake = fakeComputeDevice();
  await assert.rejects(createGpuDiffuseGi({} as GPUDevice, options), /createGpuDiffuseGi needs a WebGPU device/);
  await assert.rejects(createGpuDiffuseGi(fake.device, { ...options, raysPerProbe: 8 }), /rays per probe/);
  await assert.rejects(createGpuDiffuseGi(fake.device, { ...options, size: [1, 2, 2] }), /grid size/);
  const producer = await createGpuDiffuseGi(fake.device, options);
  assert.throws(() => producer.update(-1), /budget/);
  assert.throws(() => producer.update(1.5), /budget/);
  assert.throws(() => producer.setMeshTransform(1, [0, 0, 0]), /mesh index/);
  producer.destroy();
});

test('a batch is published by the update after the GPU has finished it', async () => {
  const fake = fakeComputeDevice();
  const producer = await createGpuDiffuseGi(fake.device, options);
  const grid = producer.grid, irradiance = grid.irradiance;
  assert.equal(producer.pendingProbes, 8);
  assert.deepEqual(producer.update(3), { start: 0, count: 0, complete: false, rays: 0 });
  // Trace: 3 probes × 64 rays = 192 rays in workgroups of 64. Faces and reduce: 3 jobs in one workgroup.
  assert.deepEqual(fake.passes.map(p => [p.entry, p.groups]), [['trace', 3], ['faces', 1], ['reduce', 1]]);
  // The GPU is still busy: nothing more is submitted.
  assert.equal(producer.update(3).count, 0);
  assert.equal(fake.passes.length, 3);
  results(fake, [1, 2, 3], () => 0);
  // The copy to the staging buffer happened at submit, so these sums arrive with the next batch.
  await producer.settle();
  assert.deepEqual(producer.update(3), { start: 0, count: 3, complete: false, rays: 192 });
  await producer.settle();
  assert.deepEqual(producer.update(8), { start: 3, count: 3, complete: false, rays: 192 });
  assert.deepEqual([...irradiance.slice(3 * 18, 3 * 18 + 3)], [1, 2, 3]);
  assert.deepEqual([...grid.visibility.slice(3 * 12, 3 * 12 + 2)], [0.5, 0.25]);
  assert.equal(producer.pendingProbes, 2);
  await producer.settle();
  assert.deepEqual(producer.update(8), { start: 6, count: 2, complete: true, rays: 128 });
  assert.equal(grid.irradiance, irradiance);
  producer.destroy();
});

test('a probe most of whose rays meet back faces moves past the nearest and is traced again before its range', async () => {
  const fake = fakeComputeDevice();
  const producer = await createGpuDiffuseGi(fake.device, options);
  results(fake, [1, 1, 1], job => (job === 0 ? 40 : 0));
  producer.update(8);
  await producer.settle();
  // Probe 0 reported a move: its new origin is traced in a batch of its own, and the range waits for it.
  assert.equal(producer.update(8).count, 0);
  assert.deepEqual(fake.passes.slice(3).map(p => [p.entry, p.groups]), [['trace', 1], ['faces', 1], ['reduce', 1]]);
  await producer.settle();
  assert.equal(producer.update(0).count, 8);
  // Past the back face at 0.2 by a tenth of the probe spacing, in steps of 1/254 of it.
  assert.equal(producer.grid.offsets![0], Math.fround(Math.round(0.3 * 254) / 254));
  assert.deepEqual([...producer.grid.offsets!.slice(1, 3)], [0, 0]);
  producer.destroy();
});

test('changes restart the sweep, and destroy releases every buffer with a batch in flight', async () => {
  const fake = fakeComputeDevice();
  const producer = await createGpuDiffuseGi(fake.device, { ...options, bounces: 1 });
  assert.equal(producer.pendingProbes, 16);
  producer.update(8);
  await producer.settle();
  producer.update(8);
  assert.equal(producer.pendingProbes, 8);
  // The gather in flight predates the light, so it does not count; a generation 0 comes first again.
  producer.setLight(0, { kind: 'point', position: [0, 2, 0], intensity: 2 });
  assert.equal(producer.pendingProbes, 16);
  await producer.settle();
  assert.equal(producer.update(8).count, 8);
  assert.equal(producer.pendingProbes, 16);
  producer.destroy();
  producer.destroy();
  assert.ok(fake.buffers.every(b => b.destroyed));
  assert.throws(() => producer.update(8), /destroyed/);
  assert.throws(() => producer.setSky([1, 1, 1]), /destroyed/);
});

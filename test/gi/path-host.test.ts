// zorzajs/gi/gpu under Node: the refusals, the bytes the path tracer puts on the GPU for its scene and camera, its
// restarts and sample counts, and the release of every buffer. The kernels run only on a GPU: examples/gi-path-check.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPathTracer } from '../../src/gi/gpu.ts';
import { PathCameraStruct } from '../../src/gi/path/camera-records.ts';
import { PathLightStruct, PathMaterialStruct, PathSceneStruct } from '../../src/gi/path/records.ts';
import { fakeComputeDevice } from '../support/fake-compute-device.ts';

const triangle = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], albedo: [0.5, 0.25, 0.125] };
const scene = {
  meshes: [triangle, { ...triangle, emission: [2, 3, 4], doubleSided: true }],
  lights: [{ kind: 'point' as const, position: [1, 2, 3], intensity: 5, color: [1, 0.5, 0.25], range: 4 }],
  sky: [0.1, 0.2, 0.3],
};
const view = { position: [0, 0, 2], target: [0, 0, 0], up: [0, 1, 0], fovY: Math.PI / 2 };

test('the path structs have the byte layout the kernels read', () => {
  assert.deepEqual([PathLightStruct.size, PathMaterialStruct.size, PathSceneStruct.size, PathCameraStruct.size], [64, 32, 112, 80]);
  assert.deepEqual(Object.values(PathLightStruct.offset), [0, 12, 16, 28, 32, 44, 48, 52, 56, 60]);
  assert.deepEqual([PathSceneStruct.offset.lightCount, PathSceneStruct.offset.bias], [96, 104]);
});

test('WebGL 2, bad options and a bad scene are refused by name', async () => {
  const size = { width: 4, height: 4 };
  for (const target of [null, { getParameter() {} }]) {
    await assert.rejects(createPathTracer(target as unknown as GPUDevice, scene, size), /createPathTracer needs a WebGPU device.*WebGL 2/);
  }
  const fake = fakeComputeDevice();
  await assert.rejects(createPathTracer(fake.device, scene, { ...size, width: 0 }), /width must be an integer/);
  await assert.rejects(createPathTracer(fake.device, scene, { ...size, bounces: 17 }), /bounces must be an integer from 0 to 16/);
  await assert.rejects(createPathTracer(fake.device, scene, { ...size, pathsPerStep: 1 }), /pathsPerStep/);
  await assert.rejects(createPathTracer(fake.device, scene, { ...size, toneMapping: 'filmic' as never }), /unknown tone mapping 'filmic'/);
  await assert.rejects(createPathTracer(fake.device, { meshes: [{ ...triangle, albedo: [2, 0, 0] }] }, size), /albedo/);
  await assert.rejects(createPathTracer(fakeComputeDevice(1024).device, scene, { width: 64, height: 64 }), /storage binding limit of 1024/);
  await assert.rejects(createPathTracer(fakeComputeDevice(2 ** 27, 2048).device, scene, { width: 64, height: 64 }), /buffer size limit of 2048/);
  assert.equal(fake.buffers.length, 0);
});

test('a step uploads the lights, materials, sky and camera basis the kernels read', async () => {
  const fake = fakeComputeDevice();
  const tracer = await createPathTracer(fake.device, scene, { width: 8, height: 4, bounces: 2, seed: 9 });
  tracer.step(view);
  const [constants, lights, materials] = fake.all('path.scene').map(b => new Float32Array(b.bytes.buffer));
  const words = (floats: Float32Array) => new Uint32Array(floats.buffer);
  // Six sky faces from one triplet, then the light count.
  for (let face = 0; face < 6; face++) assert.deepEqual([...constants.subarray(face * 4, face * 4 + 3)], [0.1, 0.2, 0.3].map(Math.fround));
  assert.equal(words(constants)[24], 1);
  assert.equal(words(constants)[25], 0);
  assert.deepEqual([...lights.subarray(0, 3), words(lights)[3]], [1, 2, 3, 1]);
  assert.deepEqual([...lights.subarray(4, 8)], [1, 0.5, 0.25, 5]);
  assert.equal(lights[11], 1 / 16);
  assert.deepEqual([...materials.subarray(0, 3), words(materials)[3]], [0.5, 0.25, 0.125, 0]);
  assert.deepEqual([...materials.subarray(8, 16)].map((v, i) => (i === 3 ? words(materials)[11] : v)), [0.5, 0.25, 0.125, 1, 2, 3, 4, 0]);
  const camera = new Float32Array(fake.all('path.camera')[0].bytes.buffer);
  // fovY = 90 degrees: the image plane at distance 1 is 2 high and, at 8 × 4, 4 wide.
  assert.deepEqual([...camera.subarray(0, 3), words(camera)[3]], [0, 0, 2, 3]);
  assert.deepEqual([...camera.subarray(4, 7)].map(v => +v.toFixed(5) + 0), [2, 0, 0]);
  assert.deepEqual([...camera.subarray(8, 11)].map(v => +v.toFixed(5) + 0), [0, 1, 0]);
  assert.deepEqual([...camera.subarray(12, 15)].map(v => v + 0), [0, 0, -1]);
  assert.deepEqual([words(camera)[7], words(camera)[11], words(camera)[15]], [8, 4, 9]);
  tracer.destroy();
});

test('steps stay within their budget, count full samples and restart on a camera or scene change', async () => {
  const fake = fakeComputeDevice();
  // 128 pixels and 64 paths a step: two steps make a sample.
  const tracer = await createPathTracer(fake.device, scene, { width: 16, height: 8, pathsPerStep: 64 });
  const camera = () => new Uint32Array(fake.all('path.camera')[0].bytes.buffer).slice(16, 19);
  assert.equal(tracer.step(view), 0);
  assert.deepEqual([...camera()], [0, 64, 1]);
  assert.equal(tracer.step(view), 1);
  assert.deepEqual([...camera()], [64, 64, 1]);
  assert.deepEqual(fake.passes.map(p => [p.entry, p.groups]), [['samplePaths', 1], ['samplePaths', 1]]);
  assert.deepEqual(fake.clears, ['path.sums']);
  for (const change of [
    () => tracer.step({ ...view, position: [0, 0, 3] }),
    () => { tracer.setSky([1, 1, 1]); tracer.step({ ...view, position: [0, 0, 3] }); },
    () => { tracer.setMeshTransform(0, [1, 0, 0]); tracer.step({ ...view, position: [0, 0, 3] }); },
    () => { tracer.reset(); tracer.step({ ...view, position: [0, 0, 3] }); },
  ]) {
    const before = fake.clears.length;
    change();
    assert.equal(fake.clears.length, before + 1);
    assert.deepEqual([...camera()], [0, 64, 1]);
    assert.equal(tracer.samples, 0);
  }
  await tracer.accumulate({ ...view, position: [0, 0, 3] }, 3);
  assert.equal(tracer.samples, 3);
  await assert.rejects(tracer.accumulate(view, 5, { throwIfAborted() { throw new Error('aborted'); } }), /aborted/);
  assert.equal(tracer.samples, 3);
  assert.throws(() => tracer.step({ ...view, projection: 'orthographic' }), /perspective/);
  assert.throws(() => tracer.step({ ...view, safeArea: {} }), /safe area/);
  assert.throws(() => tracer.step({ ...view, target: view.position }), /distinct position and target/);
  assert.throws(() => tracer.present({} as GPUTextureView), /needs PathTracerOptions.format/);
  tracer.destroy();
  tracer.destroy();
  assert.ok(fake.buffers.every(b => b.destroyed));
  assert.throws(() => tracer.step(view), /destroyed/);
});

test('more than 65,535 workgroups are dispatched in rows, up to the largest pathsPerStep and image', async () => {
  const fake = fakeComputeDevice(2 ** 30);
  // 2560 × 1700 = 4,352,000 pixels: 68,000 workgroups for the image, 65,536 for a step of 4,194,304 paths.
  const tracer = await createPathTracer(fake.device, scene, { width: 2560, height: 1700, pathsPerStep: 4194304 });
  tracer.step(view);
  await tracer.read({ denoise: true });
  const dispatched = new Map(fake.passes.map(p => [p.entry, [p.groups, p.rows]]));
  assert.deepEqual(dispatched.get('samplePaths'), [65535, 2]);
  assert.deepEqual(dispatched.get('guides'), [65535, 2]);
  for (const entry of ['prepare', 'filterStep', 'resolve']) assert.deepEqual(dispatched.get(entry), [65535, 2], entry);
  tracer.destroy();
});

test('accumulate of a count the image already has adds nothing', async () => {
  const fake = fakeComputeDevice();
  const tracer = await createPathTracer(fake.device, scene, { width: 16, height: 8, pathsPerStep: 128 });
  await tracer.accumulate(view, 3);
  assert.equal(tracer.samples, 3);
  for (const count of [3, 1]) await tracer.accumulate(view, count);
  assert.equal(tracer.samples, 3);
  assert.equal(fake.passes.length, 3);
  // A moved camera restarts the image, which then needs its samples again.
  await tracer.accumulate({ ...view, position: [0, 0, 3] }, 1);
  assert.equal(tracer.samples, 1);
  tracer.destroy();
});

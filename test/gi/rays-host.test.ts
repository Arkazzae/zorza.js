// zorzajs/gi/rays under Node: the record layouts against the tracing core's, the refusals, and the host on a fake
// device that keeps the bytes written to it: what goes up at creation and after a move, the batch it encodes and the
// release of every buffer. The traversal itself runs only on a GPU: examples/gpu-rays-check.
import assert from 'node:assert/strict';
import test from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { buildBottomTree, createGpuRays, TraceScene } from '../../src/gi/rays.ts';
import { RayBatchStruct, RayHitStruct, RayInstanceStruct, RayStruct } from '../../src/gi/rays/records.ts';
import {
  INSTANCE_MIRRORED, NODE_COUNT, NODE_FIRST, NODE_WORDS, TRIANGLE_FLAGS, TRIANGLE_INDEX, TRIANGLE_WORDS,
} from '../../src/gi/trace/layout.ts';
import { writeInstanceRecords } from '../../src/gi/trace/scene.ts';
import { inspectMemory } from '../../src/gpu/memory-inspector.ts';
import { createMemory, releaseScope } from '../../src/gpu/resources.ts';
import { createBuffer } from '../../src/gpu/resources-webgpu.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
g.GPUMapMode ??= { READ: 1, WRITE: 2 };

interface FakeBuffer {
  readonly label: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  destroyed: boolean;
}

function fakeDevice(limit = 2 ** 27) {
  const buffers: FakeBuffer[] = [];
  const writes: { label: string; offset: number; size: number }[] = [];
  const passes: { groups: number; count: number; mode: number }[] = [];
  type Binding = { resource: { buffer: FakeBuffer; size?: number } };
  let bound: Binding[] = [];
  const constants: Record<string, number>[] = [];
  const device = {
    limits: { maxStorageBufferBindingSize: limit, maxComputeWorkgroupsPerDimension: 65535 },
    createBuffer(d: { label: string; size: number }) {
      const bytes = new Uint8Array(d.size);
      const buffer = {
        label: d.label, bytes, destroyed: false, destroy() { buffer.destroyed = true; },
        mapAsync: () => Promise.resolve(), getMappedRange: (at: number, size: number) => bytes.buffer.slice(at, at + size), unmap() {},
      };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroupLayout: (d: unknown) => d,
    createPipelineLayout: (d: unknown) => d,
    createBindGroup: (d: { entries: { resource: { buffer: FakeBuffer } }[] }) => {
      for (const entry of d.entries) assert.ok(!entry.resource.buffer.destroyed, 'bind group of a destroyed buffer');
      return d;
    },
    createShaderModule: () => ({ getCompilationInfo: () => Promise.resolve({ messages: [] }) }),
    createComputePipelineAsync: (d: { compute: { constants: Record<string, number> } }) => {
      constants.push(d.compute.constants);
      return Promise.resolve({});
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline() {}, end() {},
        setBindGroup(index: number, group: { entries: Binding[] }) { if (index === 1) bound = group.entries; },
        dispatchWorkgroups(groups: number) {
          const [mode, rays, hits] = bound.map(entry => entry.resource);
          assert.equal(hits.size, rays.size);
          passes.push({ groups, count: rays.size! / 32, mode: new Uint32Array(mode.buffer.bytes.buffer)[0] });
        },
      }),
      copyBufferToBuffer(from: FakeBuffer, a: number, to: FakeBuffer, b: number, size: number) {
        to.bytes.set(from.bytes.subarray(a, a + size), b);
      },
      finish: () => ({}),
    }),
    queue: {
      submit() {},
      writeBuffer(target: FakeBuffer, offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset = 0, size?: number) {
        assert.ok(!target.destroyed, `write to destroyed ${target.label}`);
        // For a typed array source, offset and size count elements; for an ArrayBuffer, bytes.
        const source = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset + dataOffset * (data as Uint32Array).BYTES_PER_ELEMENT,
            size === undefined ? data.byteLength : size * (data as Uint32Array).BYTES_PER_ELEMENT)
          : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
        target.bytes.set(source, offset);
        writes.push({ label: target.label, offset, size: source.byteLength });
      },
    },
  };
  const named = (label: string): FakeBuffer => buffers.filter(b => b.label === label).at(-1)!;
  return { device: device as unknown as GPUDevice, buffers, writes, passes, constants, named };
}

function twoMeshScene(): TraceScene {
  const cube = box(1, 1, 1), tree = buildBottomTree(cube.positions, cube.indices);
  const flat = buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2]);
  const scene = new TraceScene([tree, flat], [0, 1, 0, 0]);
  for (let i = 0; i < 4; i++) scene.setTransform(i, [i * 3, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
  return scene;
}

/** The records a scene should have on the GPU now. */
function records(scene: TraceScene): { instances: Uint8Array; nodes: Uint8Array } {
  scene.commit();
  const floats = new Float32Array(scene.instanceCount * 16);
  writeInstanceRecords(scene, floats, new Uint32Array(floats.buffer));
  return { instances: new Uint8Array(floats.buffer), nodes: new Uint8Array(scene.nodes.buffer.slice(0) as ArrayBuffer) };
}

test('the WGSL structs have the byte layout of the records the tracing core writes', () => {
  assert.deepEqual([RayStruct.size, RayStruct.offset.origin, RayStruct.offset.minimum, RayStruct.offset.direction, RayStruct.offset.maximum], [32, 0, 12, 16, 28]);
  assert.equal(RayHitStruct.size, 32);
  assert.deepEqual(Object.values(RayHitStruct.offset), [0, 4, 8, 12, 16, 20, 24, 28]);
  assert.equal(RayInstanceStruct.size, 64);
  assert.equal(RayBatchStruct.size, 16);
  // The shader reads these words as the fourth components of vec4s: 2 per node, 3 per triangle.
  assert.deepEqual([NODE_WORDS, NODE_FIRST, NODE_COUNT, TRIANGLE_WORDS, TRIANGLE_INDEX, TRIANGLE_FLAGS], [8, 3, 7, 12, 7, 11]);
  // writeInstanceRecords' 16 words: rows of (M, p), then root, mesh, flags.
  const scene = twoMeshScene();
  scene.setTransform(1, [5, 6, 7], [0, 0, 0, 1], [-2, 4, 8]);
  const floats = new Float32Array(64), words = new Uint32Array(floats.buffer);
  writeInstanceRecords(scene, floats, words);
  const at = (field: string) => (64 + RayInstanceStruct.offset[field]) / 4;
  assert.deepEqual([...floats.subarray(at('row0'), at('row0') + 4)].map(v => v + 0), [-0.5, 0, 0, 5]);
  assert.deepEqual([...floats.subarray(at('row1'), at('row1') + 4)].map(v => v + 0), [0, 0.25, 0, 6]);
  assert.deepEqual([...floats.subarray(at('row2'), at('row2') + 4)].map(v => v + 0), [0, 0, 0.125, 7]);
  assert.deepEqual([words[at('root')], words[at('mesh')], words[at('flags')]], [scene.meshRoots[1], 1, INSTANCE_MIRRORED]);
});

test('a missing device, WebGL 2 and a scene that is no TraceScene are refused', async () => {
  const scene = twoMeshScene();
  for (const target of [null, undefined, { getParameter() {} }]) {
    await assert.rejects(createGpuRays(target as unknown as GPUDevice, scene), /WebGPU device.*WebGL 2 does not have/);
  }
  await assert.rejects(createGpuRays(fakeDevice().device, {} as TraceScene), /needs a TraceScene/);
});

test('a scene larger than the storage binding limit is refused with the record that does not fit', async () => {
  const fake = fakeDevice(256);
  await assert.rejects(createGpuRays(fake.device, twoMeshScene()), /the scene's nodes take \d+ bytes, above the device's storage binding limit of 256/);
  assert.equal(fake.buffers.length, 0);
});

test('the whole scene goes up once, and a move uploads its instance and the top tree only', async () => {
  const scene = twoMeshScene(), fake = fakeDevice(), rays = await createGpuRays(fake.device, scene);
  const check = (): void => {
    const want = records(scene);
    assert.deepEqual(fake.named('rays.instances').bytes, want.instances);
    assert.deepEqual(fake.named('rays.nodes').bytes, want.nodes);
  };
  check();
  assert.deepEqual(fake.named('rays.triangles').bytes, new Uint8Array(scene.triangles.buffer));
  assert.deepEqual([...new Uint32Array(fake.named('rays.scene').bytes.buffer)], [scene.topRoot, 4, 0, 0]);
  fake.writes.length = 0;
  assert.equal(rays.update(), 0);
  assert.equal(fake.writes.length, 0);
  scene.setTransform(2, [6, 2, 0], [0, 0, 0, 1], [1, 1, 1]);
  // A CPU trace in between commits the top tree and clears `dirty`; the host must still notice the move.
  scene.commit();
  const bytes = rays.update();
  check();
  const instances = fake.writes.filter(w => w.label === 'rays.instances');
  assert.deepEqual(instances.map(w => [w.offset, w.size]), [[2 * 64, 64]]);
  const nodes = fake.writes.filter(w => w.label === 'rays.nodes');
  assert.ok(nodes.length > 0 && nodes.every(w => w.offset >= scene.topRoot * NODE_WORDS * 4), 'only top-tree nodes');
  assert.equal(bytes, fake.writes.reduce((sum, w) => sum + w.size, 0));
  assert.equal(rays.update(), 0);
});

test('each batch of an encoder keeps its own count and mode, and bad counts are refused', async () => {
  const fake = fakeDevice(), rays = await createGpuRays(fake.device, twoMeshScene());
  const encoder = fake.device.createCommandEncoder(), buffer = fake.device.createBuffer({ label: 'mine', size: 32, usage: 128 });
  rays.encode(encoder, buffer, buffer, 65);
  rays.encode(encoder, buffer, buffer, 64, { any: true });
  rays.encode(encoder, buffer, buffer, 1, { originFront: true });
  rays.encode(encoder, buffer, buffer, 0);
  assert.equal(fake.writes.filter(w => w.label === 'rays.batch').length, 4, 'the mode uniforms are written at creation only');
  assert.deepEqual(fake.passes, [{ groups: 2, count: 65, mode: 0 }, { groups: 1, count: 64, mode: 1 }, { groups: 1, count: 1, mode: 2 }]);
  assert.deepEqual(fake.constants, [{ RAY_STATS: 0 }]);
  assert.throws(() => rays.encode(encoder, buffer, buffer, 1.5), /whole number/);
  assert.throws(() => rays.encode(encoder, buffer, buffer, 65535 * 64 + 1), /at most 4194240 rays/);
});

test('trace uploads the rays with a finite maximum, reuses its buffers and refuses a partial ray and a second call', async () => {
  const fake = fakeDevice(), rays = await createGpuRays(fake.device, twoMeshScene(), { stats: true });
  const input = Float32Array.from([0, 0, 5, 0, 0, 0, -1, Infinity, 1, 2, 3, 0, 4, 5, 6, 7]);
  const first = rays.trace(input);
  await assert.rejects(rays.trace(input), /has not finished/);
  const hits = await first;
  assert.equal(hits.count, 2);
  assert.equal(hits.words.length, 16);
  assert.equal(hits.stats!.length, 8);
  const sent = new Float32Array(fake.named('rays.rays').bytes.buffer);
  assert.equal(sent[7], (2 - 2 ** -23) * 2 ** 127);
  assert.equal(input[7], Infinity, 'the caller\'s array is left alone');
  assert.deepEqual([...sent.subarray(8)], [1, 2, 3, 0, 4, 5, 6, 7]);
  const made = fake.buffers.length;
  await rays.trace(input);
  assert.equal(fake.buffers.length, made);
  await assert.rejects(rays.trace(new Float32Array(9)), /8 floats per ray/);
  assert.equal((await rays.trace(new Float32Array(0))).count, 0);
  const buffer = fake.device.createBuffer({ label: 'mine', size: 32, usage: 128 });
  assert.throws(() => rays.encode(fake.device.createCommandEncoder(), buffer, buffer, 1), /counts statistics/);
});

test('destroy releases every buffer the host made, once, and later calls fail', async () => {
  const fake = fakeDevice(), rays = await createGpuRays(fake.device, twoMeshScene());
  await rays.trace(new Float32Array(8));
  assert.ok(fake.buffers.length > 5);
  rays.destroy();
  rays.destroy();
  assert.ok(fake.buffers.every(b => b.destroyed), fake.buffers.filter(b => !b.destroyed).map(b => b.label).join());
  assert.throws(() => rays.update(), /was destroyed/);
  await assert.rejects(rays.trace(new Float32Array(8)), /was destroyed/);
});

test('a scene without instances uploads and traces', async () => {
  const fake = fakeDevice(), rays = await createGpuRays(fake.device, new TraceScene([], []));
  assert.equal(rays.update(), 0);
  assert.equal((await rays.trace(new Float32Array(8))).count, 1);
});

test('the memory inspector names what a ray query host holds, not as another engine', async () => {
  const inspector = inspectMemory();
  try {
    const { device } = fakeDevice();
    const engine = createMemory();
    createBuffer(device as never, engine, 'frame', 256, 0);
    const trace = twoMeshScene();
    const rays = await createGpuRays(device as never, trace);
    assert.deepEqual(inspector.snapshot().owners.map((o) => o.name), ['engine', 'rays']);
    const second = await createGpuRays(device as never, trace);
    assert.deepEqual(inspector.snapshot().owners.map((o) => o.name), ['engine', 'rays', 'rays 2']);
    rays.destroy(); second.destroy();
    releaseScope(engine);
  } finally {
    inspector.stop();
  }
});

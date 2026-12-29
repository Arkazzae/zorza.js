// SceneEdit.updateMesh on a mutable mesh with a compact vertex attribute (compactAttributes of zorzajs/geometry): the
// update is taken, and the hook that reads the attribute gets the changed vertex in its stream, converted or as stored.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { compactAttributes } from '../../src/asset/vertex-attributes.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

type Format = 'float32' | 'unorm8x4' | 'float16x2' | 'float16x4';
const BASE = [0, 51 / 255, 1, 0];
/** A quad whose attribute `tint` is stored in `format`; `changed` gives vertex 2 other values. */
function flag(format: Format, size: 2 | 3, changed: boolean): MeshDesc {
  const values = Array.from({ length: 4 * size }, (_, k) => BASE[k % 4]);
  if (changed) for (let k = 0; k < size; k++) values[2 * size + k] = 0.2 + 0.8 * (k % 2);
  const mesh = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3],
    attributes: [{ name: 'tint', size, values }], mutable: true, ranges: { aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1] } });
  return format === 'float32' ? mesh : compactAttributes(mesh, { tint: format });
}

const hook = (size: 2 | 3, stored: Format): HookDesc => ({
  name: 'tinted', maxDisplacement: 1, castShadows: true,
  attributes: { tint: { type: `vec${size}f` as 'vec2f' | 'vec3f', format: stored } },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.tint.x, 0.0), v.normal, v.tangent); }',
});

interface Write { offset: number; data: number[] }
const bytesOf = (data: ArrayBufferView, from = 0, count = data.byteLength): number[] =>
  Array.from(new Uint8Array(data.buffer, data.byteOffset + from, count));

async function webgpu() {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium' });
  const writes: Write[] = [];
  const queue = (fake.device() as unknown as { queue: { writeBuffer: (...a: unknown[]) => void } }).queue, write = queue.writeBuffer.bind(queue);
  queue.writeBuffer = (b: unknown, offset: unknown, data: unknown, from: unknown, size: unknown) => {
    const view = data as Uint8Array;
    writes.push({ offset: offset as number, data: bytesOf(view, (from as number | undefined ?? 0) * view.BYTES_PER_ELEMENT, size === undefined ? undefined : (size as number) * view.BYTES_PER_ELEMENT) });
    write(b, offset, data, from, size);
  };
  return { engine, writes: () => writes, clear: () => { writes.length = 0; }, misuse: fake.misuse, restore: () => fake.restore() };
}

async function webgl2() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', onError: () => {} });
  const writes = (): Write[] => fake.named('bufferSubData').map((c) => ({ offset: c[2] as number, data: bytesOf(c[3] as ArrayBufferView) }));
  return { engine, writes, clear: () => { fake.calls.length = 0; }, misuse: fake.misuse, restore: () => {} };
}

const CASES: readonly [Format, 2 | 3, Format][] = [
  ['float32', 3, 'float32'], ['unorm8x4', 3, 'float32'], ['float16x2', 2, 'float32'], ['float16x4', 3, 'float32'],
  ['unorm8x4', 3, 'unorm8x4'], ['float16x2', 2, 'float16x2'], ['float16x4', 3, 'float16x4'],
];

for (const [backend, start] of [['webgpu', webgpu], ['webgl2', webgl2]] as const) {
  for (const [format, size, stored] of CASES) {
    test(`${backend}: updateMesh of a ${format} attribute writes the changed vertex into a ${stored} hook stream`, async () => {
      const { engine, writes, clear, misuse, restore } = await start();
      try {
        const content = { meshes: [flag(format, size, false)], materials: [{ name: 'm', hook: 'tinted' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
        const scene = await engine.createScene(content, { hooks: [hook(size, stored)], editable: true, mergeStatics: false } as SceneOptions);
        const camera = engine.createCamera();
        engine.frame(scene, camera, 16);
        clear();
        const next = flag(format, size, true), edit = scene.edit();
        edit.updateMesh(0, next);
        const done = edit.commit();
        for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
        engine.frame(scene, camera, 32);
        await done;
        // Vertex 2 as the stream stores it: the values themselves, or the new mesh's own bytes.
        const values = Float32Array.from({ length: size }, (_, k) => 0.2 + 0.8 * (k % 2));
        const own = next.attributes![0].data, stride = own.byteLength / 4;
        const want = stored === 'float32' ? bytesOf(values) : bytesOf(own, 2 * stride, stride);
        if (stored === 'float32' && format.startsWith('float16')) {
          // Half floats hold 0.2 to 11 bits.
          const got = writes().filter((w) => w.data.length === want.length && w.offset === (scene.internal.arena.firstVertex[0] + 2) * want.length);
          assert.equal(got.length, 1);
          const read = new Float32Array(Uint8Array.from(got[0].data).buffer);
          read.forEach((v, k) => assert.ok(Math.abs(v - values[k]) < 1e-3, `${v} for ${values[k]}`));
        } else {
          const at = (scene.internal.arena.firstVertex[0] + 2) * want.length;
          assert.deepEqual(writes().filter((w) => w.offset === at && w.data.length === want.length).map((w) => w.data), [want]);
        }
        assert.deepEqual(misuse, []);
        engine.destroy();
      } finally {
        restore();
      }
    });
  }
}

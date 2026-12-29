// Instance fields together with per-axis instance scale (src/render/instance-fields.ts, shaders/stretch.wgsl.ts): the
// region behind the transform slots holds V vec4 a slot, the fields' and then the ratios, and the record's posOffset.w
// holds V. The fake device keeps every byte written, and the index each shader computes is evaluated on that image.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import taaDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import { forwardStretchPiece } from '../../shaders/stretch.wgsl.ts';
import { forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import {
  despawnDynamic, markFieldsRange, markStretchedRange, prepareDynamic, releaseDynamic, setDynamicField, setDynamicScale, spawnDynamic,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { INSTANCE_FLOATS } from '../../src/render/instance-layout.ts';
import { createFeatureTable, featureIndex } from '../../src/render/forward-variants.ts';
import { packInstanceFields } from '../../src/render/instance-fields.ts';
import { stretchedFields } from '../../src/render/instance-fields-stretched.ts';
import { FEATURE_MIRROR, FEATURE_STRETCH } from '../../src/render/materials.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { countingDevice, fakeContent, frustum, installFakeWebGpu } from './fakes.ts';

const FIELDS = { dir: 'vec3f', amount: 'f32', shade: { type: 'vec4f', default: [1, 0.5, 0.25, 1] } } as const;
/** V: two vec4 of fields and one of ratios. */
const V = 3;

/** A fake device whose buffers keep the bytes written to them. */
function imageDevice() {
  const counts = { bytes: -0 };
  const device = {
    createBuffer: (d: { label: string; size: number }) => ({ label: d.label, size: d.size, image: new Uint8Array(d.size), destroy() {} }),
    createBindGroup: () => ({}),
    queue: {
      writeBuffer: (b: { image: Uint8Array }, offset: number, data: ArrayBuffer, dataOffset: number, size: number) => {
        b.image.set(new Uint8Array(data, dataOffset, size), offset);
        // The draw order ('4 B an item) is not what these tests count.
        if ((b as unknown as { label: string }).label === 'dynamic transforms') counts.bytes += size;
      },
    },
  };
  return { device: device as unknown as GPUDevice, counts };
}

function makeSet(capacity: number, fake: { device: GPUDevice; counts: { bytes: number } } = imageDevice()) {
  const { device, counts } = fake;
  const { arena, materials } = fakeContent([1]);
  // Twin rows 1 (stretch) and 2 (mirror) behind the mesh's own row 0.
  const { arena: rows } = fakeContent([3]);
  Object.assign(arena, { geometry: rows.geometry, twinGeometry: Int32Array.from([1]) });
  const table = createFeatureTable();
  for (const w of [FEATURE_STRETCH, FEATURE_STRETCH | FEATURE_MIRROR]) featureIndex(table, w, 'm');
  const layout = stretchedFields(packInstanceFields(FIELDS)!);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, capacity, capacity, undefined, table,
    { arena, listed: Uint8Array.from([1]) }, 0, layout);
  const image = (): Float32Array => new Float32Array((set.stores.transformBuffer as unknown as { image: Uint8Array }).image.buffer);
  const records = (): Float32Array => new Float32Array((set.stores.recordBuffer as unknown as { image: Uint8Array }).image.buffer);
  const planes = frustum();
  const prepare = (): void => prepareDynamic(set, arena, planes, 0, 0, 10);
  return { set, arena, materials, counts, image, records, prepare };
}

/** The slot's fields and ratios in the uploaded image: 2·N vec4 of slots, then V vec4 a slot, N from the buffer's size. */
function region(image: Float32Array, h: number): { fields: number[]; ratios: number[] } {
  const n = image.length / 4 / (2 + V);
  assert.ok(Number.isInteger(n), 'the buffer holds whole slots');
  const at = (2 * n + h * V) * 4;
  return { fields: [...image.subarray(at, at + 8)], ratios: [...image.subarray(at + 8, at + 11)] };
}

test('the layout of a scene with both: one vec4 more a slot for the ratios, the fields\' view unchanged', () => {
  const plain = packInstanceFields(FIELDS)!;
  const both = stretchedFields(plain);
  assert.deepEqual([plain.vec4s, plain.floats, plain.tag, plain.both], [2, 8, 0, undefined]);
  assert.deepEqual([both.vec4s, both.floats, both.tag], [V, 8, V]);
  assert.deepEqual(both.fields, plain.fields);
});

test('fields and ratios reach the buffer where the shaders read them, through scales, bulk writes, growth and reuse', () => {
  const { set, arena, materials, counts, image, records, prepare } = makeSet(2);
  const slots = [spawnDynamic(set, arena, materials, 0), spawnDynamic(set, arena, materials, 0, { fields: { amount: 7, dir: [1, 2, 3] } })];
  setDynamicScale(set, slots[0], 2, -4, 1);
  prepare();
  const DEFAULTS = [0, 0, 0, 0, 1, 0.5, 0.25, 1];
  // (2, −4, 1): the largest |scale| is 4 in word 3, the ratios its parts.
  assert.equal(image()[slots[0] * 8 + 3], 4);
  assert.deepEqual(region(image(), slots[0]), { fields: DEFAULTS, ratios: [0.5, -1, 0.25] });
  assert.deepEqual(region(image(), slots[1]), { fields: [1, 2, 3, 7, 1, 0.5, 0.25, 1], ratios: [1, 1, 1] });
  for (const h of slots) assert.equal(records()[set.firstItem[h] * INSTANCE_FLOATS + 7], V, 'posOffset.w');

  // One field and one ratio: one region of 48 B each, and nothing else of the region.
  let before = counts.bytes;
  setDynamicField(set, slots[1], 'amount', 8);
  prepare();
  assert.equal(counts.bytes - before, V * 16);
  before = counts.bytes;
  setDynamicScale(set, slots[1], 3, 3, 1.5);
  prepare();
  assert.equal(counts.bytes - before, 32 + V * 16, 'the slot (word 3) and its region');
  assert.deepEqual(region(image(), slots[1]), { fields: [1, 2, 3, 8, 1, 0.5, 0.25, 1], ratios: [1, 1, 0.5] });

  // The bulk views keep their own strides: 4 floats of ratios, `floats` of fields.
  set.st!.ratios.set([0.25, 0.5, 1, 0], slots[0] * 4);
  markStretchedRange(set, slots[0], 1);
  set.fields!.values[slots[1] * 8 + 3] = 9;
  markFieldsRange(set, slots[1], 1);
  prepare();
  assert.deepEqual(region(image(), slots[0]).ratios, [0.25, 0.5, 1]);
  assert.equal(region(image(), slots[1]).fields[3], 9);

  // Growth moves the region: everything is in the new buffer.
  const many = Array.from({ length: 12 }, (_, k) => spawnDynamic(set, arena, materials, 0, { fields: { amount: 100 + k } }));
  many.forEach((h, k) => setDynamicScale(set, h, 1, 1, k + 2));
  prepare();
  assert.deepEqual(region(image(), slots[0]), { fields: DEFAULTS, ratios: [0.25, 0.5, 1] });
  assert.equal(region(image(), slots[1]).fields[3], 9);
  many.forEach((h, k) => {
    assert.equal(region(image(), h).fields[3], 100 + k);
    assert.deepEqual(region(image(), h).ratios, [Math.fround(1 / (k + 2)), Math.fround(1 / (k + 2)), 1]);
    assert.equal(records()[set.firstItem[h] * INSTANCE_FLOATS + 7], V);
  });

  // A reused slot starts from the defaults and unit ratios.
  despawnDynamic(set, slots[0]);
  releaseDynamic(set, arena, slots[0]);
  const again = spawnDynamic(set, arena, materials, 0);
  assert.equal(again, slots[0]);
  prepare();
  assert.deepEqual(region(image(), again), { fields: DEFAULTS, ratios: [1, 1, 1] });
});

test('every shader computes the address of the ratios the set writes; a scene without fields reads them as before', () => {
  const index = (text: string, fn: string): string => {
    const body = text.slice(text.indexOf(fn));
    return body.slice(0, body.indexOf('\n}'));
  };
  const piece = index(forwardStretchPiece(false), 'fn stretchRatios(');
  assert.ok(piece.includes('let v = max(u32(f.inst.posOffset.w), 1u);'));
  assert.ok(piece.includes('return transforms[arrayLength(&transforms) / (2u + v) * 2u + f.inst.transform * v + v - 1u].xyz;'));
  const velocity = index(taaDrawWgsl, 'fn ratioAt(');
  assert.ok(velocity.includes('let v = max(u32(f.inst.posOffset.w), 1u);\n  return n / (2u + v) * 2u + f.inst.transform * v + v - 1u;'));
  assert.ok(taaDrawWgsl.includes('return prev[ratioAt(f, n)].xyz;'));
  const gl = forwardVertexGlsl({ stretch: true } as Parameters<typeof forwardVertexGlsl>[0], '');
  assert.ok(gl.includes('uint sv = max(uint(f.inst.posOffset.w), 1u);'));
  assert.ok(gl.includes('tableCoord(stretchBase + f.inst.transform * sv + sv - 1u)'));
  // The same formula, in numbers: for w = 0 it is the stretch region's own address, 2·N + h.
  for (const [w, n, h] of [[0, 17, 5], [V, 17, 5], [5, 1000, 999]]) {
    const v = Math.max(w, 1), length = n * (2 + v);
    assert.equal(Math.floor(length / (2 + v)) * 2 + h * v + v - 1, w === 0 ? 2 * n + h : 2 * n + h * w + w - 1);
  }
});

test('changing fields and scales every frame allocates nothing', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const N = 500;
  // The image device makes a view for every write; the counting one makes nothing.
  const { set, arena, materials, prepare } = makeSet(N, countingDevice());
  const slots = new Int32Array(N);
  for (let i = 0; i < N; i++) slots[i] = spawnDynamic(set, arena, materials, 0);
  const values: number[] = [{} as unknown as number];
  values.length = 0;
  for (let k = 0; k < 64; k++) values.push(0.001 + k / 64);
  const now = performance.now;
  (performance as unknown as { now: () => number }).now = () => 0;
  try {
    const frame = (f: number): void => {
      for (let i = 0; i < N; i++) {
        const v = values[(f + i) & 63];
        setDynamicField(set, slots[i], 'amount', v);
        setDynamicScale(set, slots[i], v, 1, 1);
      }
      prepare();
    };
    for (let f = 0; f < 600; f++) frame(f);
    let best = Infinity;
    for (let round = 0; round < 3 && best >= 64 * 1024; round++) {
      gc();
      const heap = process.memoryUsage().heapUsed;
      for (let f = 0; f < 300; f++) frame(f);
      best = Math.min(best, process.memoryUsage().heapUsed - heap);
    }
    assert.ok(best < 64 * 1024, `the heap grew ${best} B over 300 frames`);
  } finally {
    (performance as unknown as { now: () => number }).now = now;
  }
});

const flag = buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 0 });
const content = (statics: unknown[], stretch = false): SceneContent => ({
  meshes: [{ ...flag, stretch }], materials: [{ name: 'flag' }], statics,
  lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
}) as SceneContent;
const MIRRORED = { mesh: 0, position: [0, 0, 0], scale: [-2, 1, 4], fields: { amount: 5 } };

test('a scene takes both, from a static\'s scale or from stretch: true, and a static\'s block holds fields then ratios', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  try {
    const images: (() => ArrayBuffer)[] = [];
    const dev = fake.device() as unknown as { createBuffer(d: { label?: string }): { getMappedRange(): ArrayBuffer } };
    const make = dev.createBuffer.bind(dev);
    dev.createBuffer = (d) => {
      const buffer = make(d);
      if (d.label === 'static transforms') {
        const range = buffer.getMappedRange.bind(buffer);
        buffer.getMappedRange = () => { const mapped = range(); images.push(() => mapped); return mapped; };
      }
      return buffer;
    };
    const scene = await engine.createScene(content([MIRRORED]), { instanceFields: FIELDS } as SceneOptions);
    const image = new Float32Array(images[0]!());
    // Slot 0 is the null slot, slot 1 the static: (−2, 1, 4) is 4 and ratios (−0.5, 0.25, 1).
    assert.equal(image[8 + 3], 4);
    assert.deepEqual(region(image, 1), { fields: [0, 0, 0, 5, 1, 0.5, 0.25, 1], ratios: [-0.5, 0.25, 1] });
    scene.destroy();

    const both = await engine.createScene(content([], true), { instanceFields: FIELDS } as SceneOptions);
    assert.equal(both.fieldStride, 8, 'the fields\' view keeps its stride');
    const a = both.add(0, { scale: [1, -2, 1], params: { amount: 3 } });
    assert.deepEqual([...both.stretch.subarray(a.slot * 4, a.slot * 4 + 3)], [0.5, -1, 0.5]);
    assert.equal(both.fields[a.slot * 8 + 3], 3);
    engine.frame(both, engine.createCamera(), 16);
    a.scale = [4, 4, 1];
    a.params.amount = 6;
    engine.frame(both, engine.createCamera(), 32);
    both.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    for (const [statics, stretch] of [[[MIRRORED], false], [[], true]] as const) {
      const scene = await glEngine.createScene(content([...statics], stretch), { instanceFields: FIELDS } as SceneOptions);
      if (stretch) scene.add(0, { scale: [1, -2, 1], params: { amount: 3 } });
      glEngine.frame(scene, glEngine.createCamera(), 16);
      scene.destroy();
    }
  } finally {
    glEngine.destroy();
  }
});

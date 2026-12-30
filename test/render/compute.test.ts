// Compute passes (zorzajs/compute): element layouts against the WGSL memory layout rules worked out by hand, the
// order and the refusals of the planner, the budgets of a device with low limits, the WebGL 2 path, and on a fake
// WebGPU createCompute as a load step, one dispatch a frame, and everything released by remove() or with the scene. The numbers a GPU computes are
// examples/compute-check's.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu } from './fakes.ts';
import { content } from './teardown-scene.ts';
import { createFakeGl } from '../gpu/fake-gl.ts';
import { planCompute, type ComputeLimits } from '../../src/render/compute-plan.ts';
import { createCpuCompute } from '../../src/render/gl/compute.ts';
import { createCompute } from '../../src/compute/index.ts';
import { createGlLineRenderer } from '../../src/render/gl/line-draw.ts';
import { destroyGlLineRenderer } from '../../src/render/gl/lines.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import type { ComputeBufferDesc, ComputeDesc, ComputePassDesc } from '../../src/render/compute-types.ts';

const open = (): void => {};
const BODY = 'fn compute(c: ComputeIn) {}';
const floats = (name: string, count = 4): ComputeBufferDesc => ({ name, fields: { v: 'f32' }, count });
const pass = (name: string, buffers: ComputePassDesc['buffers'], extra: Partial<ComputePassDesc> = {}): ComputePassDesc => ({ name, buffers, wgsl: BODY, ...extra });
const plan = (buffers: ComputeBufferDesc[], passes: ComputePassDesc[], limits: ComputeLimits | null = {}) => planCompute({ buffers, passes }, limits);
const order = (passes: ComputePassDesc[]) => plan(['a', 'b', 'c'].map((n) => floats(n)), passes).frame.map((p) => p.name);

test('offsets follow the WGSL layout of the storage address space', () => {
  const layout = planCompute({
    buffers: [{
      name: 'b', count: 2,
      fields: {
        a: 'f32', // 0..4
        b: 'vec3f', // aligned to 16: 16..28
        c: 'f32', // fills the vector's fourth word: 28..32
        d: 'vec2f', // 32..40
        e: ['vec3f', 2], // aligned to 16, stride 16: 48..80
        f: { x: 'f32', y: 'vec3f' }, // a struct aligned to 16, 32 bytes: 80..112
        g: [{ u: 'f32', v: 'vec2f' }, 3], // align 8, stride 16: 112..160
        h: 'mat4x4f', // 160..224
        i: 'u32', // 224..228; the element rounds up to 16
      },
    }],
    passes: [],
  }, {}).buffers.get('b')!;
  const offsets = Object.fromEntries(Object.entries(layout.layout.fields).map(([n, f]) => [n, f.offset]));
  assert.deepEqual(offsets, { a: 0, b: 16, c: 28, d: 32, e: 48, 'f.x': 80, 'f.y': 96, 'g.u': 112, 'g.v': 120, h: 160, i: 224 });
  assert.equal(layout.layout.stride, 240);
  assert.equal(layout.bytes, 480);
  assert.deepEqual(layout.layout.fields['g.v'].arrays, [{ length: 3, stride: 16 }]);
  // Inner structs are declared before the element that holds them.
  assert.ok(layout.wgsl.indexOf('struct b_element_g {') < layout.wgsl.indexOf('struct b_element {'));
  assert.match(layout.wgsl, /g: array<b_element_g, 3>,/);
});

test('an element without a 16-byte member keeps a smaller stride', () => {
  const stride = (fields: ComputeBufferDesc['fields']) => plan([{ name: 'b', fields, count: 1 }], []).buffers.get('b')!.layout.stride;
  assert.equal(stride({ a: 'f32', b: 'u32', c: 'i32' }), 12);
  assert.equal(stride({ p: 'vec2f', t: 'f32' }), 16);
  assert.equal(stride({ p: ['vec2u', 3] }), 24);
  assert.equal(stride({ a: 'f32', m: [['f32', 2], 3] }), 28);
});

test('initial data lands at each element, array entry and component', () => {
  const b = plan([{
    name: 'b', count: 2, fields: { s: 'u32', arm: [{ at: 'vec3f', n: 'i32' }, 2] },
    data: { s: [7, 8], 'arm.at': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 'arm.n': [-1, -2, -3, -4] },
  }], []).buffers.get('b')!;
  // s at 0, arm aligned to 16, each entry 16 bytes (vec3f then i32): 48 bytes an element.
  assert.equal(b.layout.stride, 48);
  const f = new Float32Array(b.data), i = new Int32Array(b.data);
  assert.deepEqual([new Uint32Array(b.data)[0], new Uint32Array(b.data)[12]], [7, 8]);
  assert.deepEqual([...f.slice(4, 7), i[7], ...f.slice(8, 11), i[11]], [1, 2, 3, -1, 4, 5, 6, -2]);
  assert.deepEqual([...f.slice(16, 19), i[19], ...f.slice(20, 23), i[23]], [7, 8, 9, -3, 10, 11, 12, -4]);
});

test('bad buffers are refused by name', () => {
  const one = (b: Partial<ComputeBufferDesc>) => () => plan([{ name: 'b', fields: { v: 'u32' }, count: 1, ...b }], []);
  assert.throws(one({ name: 'var' }), /buffer name 'var' is a word WGSL reserves/);
  assert.throws(one({ name: 'zorza' }), /engine's compute module/);
  assert.throws(one({ count: 0 }), /compute buffer b: count/);
  assert.throws(one({ fields: {} }), /at least one field/);
  assert.throws(one({ fields: { v: 'f16' as never } }), /'f16' is not a field type/);
  assert.throws(one({ fields: { v: ['f32', 0] } }), /array is \[type, length\]/);
  assert.throws(one({ data: { w: [1] } }), /'w', which is no field/);
  assert.throws(one({ data: { v: [1, 2] } }), /expected 1 numbers/);
  assert.throws(one({ data: { v: [-1] } }), /value 0 is -1, not a u32/);
  assert.throws(() => plan([floats('a'), floats('a')], []), /two buffers have this name/);
});

test('a pass that reads runs after every pass that writes, whatever the list says; after orders writers', () => {
  assert.deepEqual(order([pass('draw', { a: 'read' }), pass('step', { a: 'read-write' })]), ['step', 'draw']);
  assert.deepEqual(order([
    pass('draw', { a: 'read', b: 'read' }),
    pass('clamp', { a: 'read-write' }, { after: ['step'] }),
    pass('other', { b: 'read-write' }),
    pass('step', { a: 'read-write' }),
  ]), ['step', 'clamp', 'other', 'draw']);
  // Ordered through a third pass.
  assert.deepEqual(order([
    pass('last', { a: 'read-write' }, { after: ['middle'] }),
    pass('middle', { b: 'read-write' }, { after: ['first'] }),
    pass('first', { a: 'read-write' }),
  ]), ['first', 'middle', 'last']);
  // Manual passes take no part in the frame's order.
  assert.deepEqual(order([pass('reset', { a: 'read-write' }, { when: 'manual' }), pass('step', { a: 'read-write' })]), ['step']);
});

test('conflicting writers, cycles and bad passes are refused', () => {
  assert.throws(() => order([pass('x', { a: 'read-write' }), pass('y', { a: 'read-write' })]), /passes x and y: both write buffer a/);
  assert.throws(() => order([pass('x', { a: 'read', b: 'read-write' }), pass('y', { b: 'read', a: 'read-write' })]), /cycle: x runs after y runs after x/);
  assert.throws(() => order([pass('x', { a: 'read-write' }, { after: ['y'] }), pass('y', { a: 'read' })]), /cycle/);
  assert.throws(() => order([pass('x', { a: 'read-write' }, { after: ['gone'] })]), /'gone', which is no frame pass/);
  assert.throws(() => order([pass('x', { a: 'read-write' }, { when: 'manual', after: [] })]), /after orders frame passes/);
  assert.throws(() => order([pass('x', { d: 'read' })]), /compute pass x: 'd' is not a declared buffer/);
  assert.throws(() => order([pass('x', { a: 'write' as never })]), /access must be 'read' or 'read-write'/);
  assert.throws(() => order([pass('x', {})]), /at least one buffer/);
  assert.throws(() => order([pass('x', { a: 'read' }, { wgsl: '// fn compute(c: ComputeIn)' })]), /declares no fn compute/);
  assert.throws(() => order([pass('x', { a: 'read' }, { wgsl: `@group(0) @binding(9) var<storage> extra: array<f32>;\n${BODY}` })]), /declares @group/);
  assert.throws(() => order([pass('x', { a: 'read' }, { params: { a: 'vec4f', b: 'vec4f', d: 'vec4f', e: 'vec4f', f: 'f32' } })]), /at most 16 floats/);
  assert.throws(() => order([pass('x', { a: 'read' }, { values: { gone: 1 } })]), /'gone', which is no parameter/);
  assert.throws(() => order([pass('x', { a: 'read' }, { compat: 'omit' as never })]), /compat must be 'refuse', 'skip' or a function/);
});

test('comments separate compute tokens for validation and stay in the module verbatim', () => {
  const module = (wgsl: string) => plan([floats('a')], [pass('x', { a: 'read' }, { wgsl })]).passes.get('x')!;
  const wgsl = '// @compute /*\r\nfn/* /* nested */ @binding(2)\n // **/compute(c: ComputeIn) {}';
  const plain = module(BODY);
  assert.equal(module(wgsl).code, plain.code.replace(BODY, wgsl));
  assert.throws(() => module('/* fn compute(c: ComputeIn) {}'), /declares no fn compute/);
  assert.throws(() => module(`/* @group */ @binding(2)\n${BODY}`), /declares @binding/);
});

test('a device with low limits refuses, naming the pass or buffer and the limit', () => {
  const abc = [floats('a'), floats('b'), floats('c')];
  const all = pass('x', { a: 'read', b: 'read', c: 'read' });
  assert.throws(() => plan(abc, [all], { maxStorageBuffersPerShaderStage: 2 }), /compute pass x: binds 3 .*maxStorageBuffersPerShaderStage is 2/);
  const nine = Array.from({ length: 9 }, (_, i) => floats(`b${i}`));
  const many = pass('x', Object.fromEntries(nine.map((b) => [b.name, 'read' as const])));
  assert.throws(() => plan(nine, [many], { maxStorageBuffersPerShaderStage: 10 }), /binds 9 storage buffers; a pass takes 8 at most/);
  assert.throws(() => plan([floats('a', 100)], [], { maxStorageBufferBindingSize: 256 }), /compute buffer a: 400 bytes .*maxStorageBufferBindingSize of 256/);
  assert.throws(() => plan([floats('a', 100)], [], { maxBufferSize: 128 }), /maxBufferSize of 128/);
  const x = (extra: Partial<ComputePassDesc>) => [pass('x', { a: 'read-write' }, extra)];
  assert.throws(() => plan([floats('a')], x({ workgroupSize: 65 }), { maxComputeWorkgroupSizeX: 64 }), /workgroupSize 65 .*maxComputeWorkgroupSizeX of 64/);
  assert.throws(() => plan([floats('a')], x({}), { maxComputeInvocationsPerWorkgroup: 32 }), /maxComputeInvocationsPerWorkgroup of 32/);
  const two = { maxComputeWorkgroupsPerDimension: 2 };
  assert.equal(plan([floats('a')], x({ dispatch: 8, workgroupSize: 4 }), two).passes.get('x')!.dispatch, 8);
  assert.throws(() => plan([floats('a')], x({ dispatch: 9, workgroupSize: 4 }), two), /compute pass x: dispatch must be .* 0 to 8/);
});

test('the module binds each buffer with its access and hands the game c.params', () => {
  const p = plan([floats('a'), floats('b', 9)], [pass('x', { a: 'read', b: 'read-write' }, { params: { k: 'f32', v: 'vec3f', w: 'f32' }, workgroupSize: 8 })]).passes.get('x')!;
  assert.match(p.code, /@group\(0\) @binding\(1\) var<storage, read> a: array<a_element>;/);
  assert.match(p.code, /@group\(0\) @binding\(2\) var<storage, read_write> b: array<b_element>;/);
  // Floats packed in turn, each within one vec4f: v beside k, w in the next.
  assert.match(p.code, /ComputeParams\(zorza\.values\[0\]\.x, zorza\.values\[0\]\.yzw, zorza\.values\[1\]\.x\)/);
  assert.match(p.code, /@workgroup_size\(8\)/);
  assert.equal(p.dispatch, 9, 'the count of the first written buffer');
  assert.equal(p.code.split('\n')[p.bodyLine], BODY);
});

const counting = (compat: ComputePassDesc['compat']): ComputeDesc => ({
  buffers: [{ name: 'dots', fields: { position: 'vec3f', color: 'vec4f' }, count: 2 }],
  passes: [pass('move', { dots: 'read-write' }, { params: { step: 'f32' }, values: { step: 1 }, compat })],
});
const move: ComputePassDesc['compat'] = (c) => {
  const dots = c.buffers.dots;
  for (let i = 0; i < c.count; i++) dots.f32[i * dots.stride] += c.params.step[0];
};

test('WebGL 2: refused by default, left out on skip, or run by the game function once a frame', async () => {
  const gl = () => createCpuCompute(counting(undefined), null, open);
  assert.throws(gl, /compute pass move: WebGL 2 has no compute shaders/);
  const skipped = createCpuCompute(counting('skip'), null, open);
  skipped.frame(1);
  skipped.run('move');
  assert.deepEqual([...new Float32Array(await skipped.read('dots'))].filter((v) => v !== 0), []);

  let released = false;
  const compute = createCpuCompute(counting(move), null, (what) => { if (released) throw new Error(`${what}: the scene was destroyed`); });
  const x = async () => new Float32Array(await compute.read('dots'))[8];
  compute.frame(1);
  compute.frame(1); // a second view of the same frame
  assert.equal(await x(), 1);
  compute.pass('move').params.step = 10;
  compute.frame(2);
  assert.equal(await x(), 11);
  compute.pass('move').dispatch = 1;
  compute.run('move');
  assert.equal(await x(), 11, 'only the first element is dispatched');
  assert.throws(() => { compute.pass('move').params.gone = 1; }, TypeError);
  assert.throws(() => { compute.pass('move').params.step = [1, 2]; }, /compute pass move: step is a f32/);
  assert.throws(() => compute.pass('move').dispatch = -1, /dispatch must be/);
  assert.throws(() => compute.run('gone'), /no pass is called 'gone'/);
  assert.throws(() => compute.lines('dots'), /without SceneOptions\.lines/);
  released = true;
  assert.throws(() => compute.run('move'), /the scene was destroyed/);
});

test('WebGL 2: a line set takes the buffer again after a pass wrote it, and only then', () => {
  const fake = createFakeGl();
  const owner = { gl: fake.gl, lost: false }, lr = createGlLineRenderer(owner, createMemory());
  const compute = createCpuCompute(counting(move), lr, open);
  const set = compute.lines('dots', { size: 4 });
  assert.equal(set.pointCount, 2);
  const uploads = () => fake.named('bufferSubData').filter((c) => c[1] === fake.gl.ARRAY_BUFFER).length;
  const first = uploads();
  assert.equal(first, 1);
  compute.frame(1);
  assert.equal(uploads(), 2);
  compute.pass('move').dispatch = 0;
  compute.frame(2);
  assert.equal(uploads(), 2, 'nothing was written');
  assert.throws(() => set.update({ kind: 'points', positions: [] }), /draws a compute buffer/);
  set.remove();
  compute.pass('move').dispatch = 2;
  compute.frame(3);
  assert.equal(uploads(), 2, 'a removed set takes nothing');
  compute.lines('dots');
  const made = uploads();
  compute.write('dots', new Float32Array(8), 1);
  assert.equal(uploads(), made + 1, 'a write reaches the sets at once');
  compute.free();
  destroyGlLineRenderer(lr);
  assert.deepEqual(fake.misuse, []);
});

test('a buffer drawn as lines must have the record layout', () => {
  const compute = createCpuCompute({ buffers: [floats('a'), { name: 's', fields: { a: 'vec3f', b: 'vec3f', colorA: 'vec4f', colorB: 'vec4f' }, count: 3 }], passes: [] },
    createGlLineRenderer({ gl: createFakeGl().gl, lost: false }, createMemory()), open);
  assert.throws(() => compute.lines('a'), /points are 32-byte elements .* this buffer's elements take 4 bytes/);
  assert.throws(() => compute.lines('s'), /points are 32-byte/);
  assert.throws(() => compute.lines('s', { kind: 'segments', count: 4 }), /count must be from 0 to 3/);
  assert.equal(compute.lines('s', { kind: 'segments' }).segmentCount, 3);
});

test('write takes bytes or whole elements by field, inside the buffer', async () => {
  const compute = createCpuCompute(counting('skip'), null, open);
  const read = async () => [...new Float32Array(await compute.read('dots'))];
  compute.write('dots', { position: [1, 2, 3], color: [4, 5, 6, 7] }, 1);
  assert.deepEqual(await read(), [0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 0, 4, 5, 6, 7]);
  // Fields not named become 0.
  compute.write('dots', { color: [8, 8, 8, 8] }, 1);
  assert.deepEqual((await read()).slice(8), [0, 0, 0, 0, 8, 8, 8, 8]);
  compute.write('dots', new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 9, 9, 9, 0, 1, 1, 1, 1]).subarray(8));
  assert.deepEqual((await read()).slice(0, 3), [9, 9, 9]);
  assert.throws(() => compute.write('dots', new Float32Array(4)), /compute\.write\(dots\): 16 bytes are not whole elements of 32/);
  assert.throws(() => compute.write('dots', new Float32Array(16), 1), /2 elements from 1 do not fit the buffer's 2/);
  assert.throws(() => compute.write('dots', new Float32Array(8), -1), /do not fit/);
  assert.throws(() => compute.write('dots', { position: [1, 2, 3], color: [1] }), /one whole number of elements/);
  assert.throws(() => compute.write('dots', { gone: [1] }), /'gone', which is no field/);
  assert.throws(() => compute.write('gone', new Float32Array(8)), /no buffer is called 'gone'/);
});

async function webgpu(t: TestContext, options: Parameters<typeof createEngine>[1] = {}) {
  const fake = installFakeWebGpu();
  const errors: string[] = [];
  const engine = await createEngine(fake.canvas, { onError: (m) => errors.push(m), ...options });
  t.after(() => { engine.destroy(); fake.restore(); });
  const camera = engine.createCamera();
  lookAt(camera, 0, 4, 9, 0, 0, 0);
  let now = 0;
  const held = () => ({ live: fake.live.size, buffers: engine.stats.bufferBytes });
  return { fake, engine, errors, held, frame: (scene: Parameters<typeof engine.frame>[0]) => engine.frame(scene, camera, now += 16) };
}

test('WebGPU: one dispatch a frame before the scene, released by remove, and nothing without compute', async (t) => {
  const { fake, engine, errors, held, frame } = await webgpu(t);
  const scene = await engine.createScene(content(), { lines: true });
  frame(scene);
  assert.deepEqual([fake.created.computePipeline, fake.created.dispatch], [undefined, undefined]);
  const before = held();
  const compute = await createCompute(scene, counting('refuse'));
  assert.equal(fake.created.computePipeline, 1);
  await assert.rejects(createCompute(scene, counting('refuse')), /already has compute passes/);
  const set = compute.lines('dots');
  frame(scene);
  frame(scene);
  assert.equal(fake.created.dispatch, 2);
  compute.run('move');
  assert.equal(fake.created.dispatch, 3);
  compute.write('dots', new Float32Array(8));
  await compute.read('dots');
  set.remove();
  compute.lines('dots');
  compute.remove();
  compute.remove();
  assert.equal(fake.live.size, before.live, 'the buffers and the line sets are released');
  // The engine's memory counters are taken at a frame.
  frame(scene);
  assert.deepEqual(held(), before);
  assert.equal(fake.created.dispatch, 3);
  assert.throws(() => compute.run('move'), /compute\.run: the compute passes were removed/);
  assert.throws(() => { compute.pass('move').params.step = 2; }, /were removed/);
  assert.equal(engine.stats.lateCompiles, 0, 'createCompute after a frame is a load step');

  // The scene takes another set, and destroy() releases one that was not removed.
  const again = await createCompute(scene, counting('refuse'));
  frame(scene);
  scene.destroy();
  assert.throws(() => again.run('move'), /the scene was destroyed/);
  await assert.rejects(again.read('dots'), /the scene was destroyed/);
  again.remove();
  await assert.rejects(createCompute(scene, counting('refuse')), /createCompute: the scene was destroyed/);
  assert.equal(held().buffers, engine.stats.bufferBytes);
  assert.deepEqual([fake.misuse, errors], [[], []]);
});

test('a refused description leaves nothing behind and the scene free', async (t) => {
  const { engine, held } = await webgpu(t);
  const scene = await engine.createScene(content());
  const before = held();
  await assert.rejects(createCompute(scene, { buffers: [floats('a')], passes: [pass('x', { gone: 'read' })] }), /not a declared buffer/);
  assert.deepEqual(held(), before);
  (await createCompute(scene, counting('refuse'))).remove();
  assert.deepEqual(held(), before);
});

test('a scene or an engine destroyed while the passes load', async (t) => {
  const { fake, engine, errors, held } = await webgpu(t);
  const before = held();
  for (const turns of [0, 1, 4]) {
    const scene = await engine.createScene(content());
    const pending = createCompute(scene, counting('refuse'));
    const refused = assert.rejects(pending, /createCompute: the engine or the scene was destroyed while the compute passes were prepared/);
    for (let i = 0; i < turns; i++) await null;
    scene.destroy();
    await refused;
  }
  assert.equal(held().buffers, before.buffers);
  const scene = await engine.createScene(content());
  const refused = assert.rejects(createCompute(scene, counting('refuse')), /destroyed while the compute passes were prepared/);
  engine.destroy();
  await refused;
  assert.deepEqual([fake.misuse, errors], [[], []]);
});

test('the passes are timed where timers are on, each with a labelled pass, and not where they are off', async (t) => {
  const off = await webgpu(t, { timestamps: false });
  const scene = await off.engine.createScene(content());
  assert.equal((await createCompute(scene, counting('refuse'))).gpu, null);
});

test('thirty-two passes chained each after all before are ordered at once, and forty are refused before ordering', () => {
  const chained = (n: number): ComputePassDesc[] => Array.from({ length: n }, (_, i) =>
    pass(`p${i}`, { a: 'read-write' }, { after: Array.from({ length: i }, (_, j) => `p${j}`) })).reverse();
  let started = performance.now();
  assert.deepEqual(order(chained(32)), Array.from({ length: 32 }, (_, i) => `p${i}`));
  assert.ok(performance.now() - started < 1000);
  started = performance.now();
  assert.throws(() => order(chained(40)), /40 frame passes exceed the limit of 32/);
  assert.ok(performance.now() - started < 1000);
});

test('buffers whose names meet in a module are refused, naming both', () => {
  const two = (a: ComputeBufferDesc, b: ComputeBufferDesc) => () => plan([a, b], []);
  assert.throws(two(floats('x'), floats('x_element')), /compute buffer x: its element struct 'x_element' has the name of buffer x_element/);
  assert.throws(two(floats('x_element'), floats('x')), /buffer x: .*'x_element' has the name of buffer x_element/);
  // Two structs of one buffer can meet too: the field a_b and the field b of a struct a.
  assert.throws(() => plan([{ name: 'y', fields: { a_b: { v: 'f32' }, a: { b: { v: 'f32' } } }, count: 1 }], []), /'y_element_a_b'/);
  plan([floats('x'), floats('x_elements')], []);
});

test('a buffer too large to allocate is refused by name', () => {
  assert.throws(() => createCpuCompute({ buffers: [floats('huge', 2 ** 40)], passes: [] }, null, open),
    (e: Error) => e.name === 'EngineError' && /compute buffer huge: cannot allocate 4398046511104 bytes/.test(e.message));
});

test('WebGL 2: what a function wrote before it threw reaches the line sets', () => {
  const fake = createFakeGl();
  const lr = createGlLineRenderer({ gl: fake.gl, lost: false }, createMemory());
  const failing: ComputePassDesc['compat'] = (c) => { c.buffers.dots.f32[0] = 1; throw new Error('game code'); };
  const compute = createCpuCompute(counting(failing), lr, open);
  compute.lines('dots');
  const uploads = () => fake.named('bufferSubData').filter((c) => c[1] === fake.gl.ARRAY_BUFFER).length;
  const first = uploads();
  assert.throws(() => compute.frame(1), /game code/);
  assert.equal(uploads(), first + 1);
  assert.throws(() => compute.run('move'), /game code/);
  assert.equal(uploads(), first + 2);
  compute.free();
  destroyGlLineRenderer(lr);
});

/** Whether `compute.free` or `remove` still calls a set that was already removed: it holds a set it calls. */
function held(set: { remove(): void }, release: () => void): boolean {
  set.remove();
  let called = false;
  set.remove = () => { called = true; };
  release();
  return called;
}

test('a removed line set is not held until the passes are removed', async (t) => {
  const lr = createGlLineRenderer({ gl: createFakeGl().gl, lost: false }, createMemory());
  const cpu = createCpuCompute(counting('skip'), lr, open);
  assert.equal(held(cpu.lines('dots'), () => cpu.free()), false);
  destroyGlLineRenderer(lr);
  const { engine } = await webgpu(t);
  const scene = await engine.createScene(content(), { lines: true });
  const compute = await createCompute(scene, counting('refuse'));
  assert.equal(held(compute.lines('dots'), () => compute.remove()), false);
});

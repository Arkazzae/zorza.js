// Compute passes over 3D storage textures (zorzajs/compute): what the planner declares and refuses, the order the list and
// `repeats` give, and on a fake WebGPU one texture shared with the scene, one compute pass for a whole group of rounds,
// and the refusal on WebGL 2. The numbers a GPU computes are examples/compute-volume-check's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu } from './fakes.ts';
import { content } from './teardown-scene.ts';
import { planCompute, type ComputeLimits } from '../../src/render/compute-plan.ts';
import { createCpuCompute } from '../../src/render/gl/compute.ts';
import { createCompute, storageTexture } from '../../src/compute/index.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import type { ComputeDesc, ComputePassDesc } from '../../src/render/compute-types.ts';

const BODY = 'fn compute(c: ComputeIn) {}';
const pass = (name: string, textures: ComputePassDesc['textures'], extra: Partial<ComputePassDesc> = {}): ComputePassDesc =>
  ({ name, buffers: {}, textures, wgsl: BODY, ...extra });

/** A solver in small: move reads what correct left, two rounds swap p and q, correct closes the loop. */
function solver(times = 3): ComputeDesc {
  const texture = () => storageTexture({ width: 4, height: 4, depth: 4 });
  return {
    buffers: [],
    textures: { u: texture(), v: texture(), p: texture(), q: texture() },
    passes: [
      pass('move', { u: 'read', v: 'write' }),
      pass('there', { v: 'read', p: 'read', q: 'write' }),
      pass('back', { v: 'read', q: 'read', p: 'write' }),
      pass('correct', { v: 'read', p: 'read', u: 'write' }),
    ],
    repeats: [{ passes: ['there', 'back'], times }],
  };
}
const plan = (desc: ComputeDesc, limits: ComputeLimits | null = {}) => planCompute(desc, limits);

test('textures order the passes as the list has them, and a repeat is one step', () => {
  const p = plan(solver(10));
  assert.deepEqual(p.frame.map((x) => x.name), ['move', 'there', 'back', 'correct']);
  assert.deepEqual(p.steps.map((s) => [s.passes.map((x) => x.name), s.times]), [[['move'], 1], [['there', 'back'], 10], [['correct'], 1]]);
});

test('a pass of textures is declared with its bindings, the sampler and the cell of the first it writes', () => {
  const p = plan(solver()).passes.get('there')!;
  assert.match(p.code, /@group\(0\) @binding\(1\) var v: texture_3d<f32>;\n@group\(0\) @binding\(2\) var p: texture_3d<f32>;\n@group\(0\) @binding\(3\) var q: texture_storage_3d<rgba16float, write>;/);
  assert.match(p.code, /@group\(0\) @binding\(4\) var computeSampler: sampler;/);
  assert.match(p.code, /compute\(ComputeIn\(id\.x, zorza\.count\.x, vec3u\(id\.x % 4u, \(id\.x \/ 4u\) % 4u, id\.x \/ 16u\)\)\)/);
  assert.equal(p.dispatch, 64);
});

test('what cannot be bound or ordered is refused, naming it', () => {
  const t = storageTexture({ width: 4, height: 4, depth: 4 });
  const one = (desc: Partial<ComputeDesc>) => () => plan({ buffers: [], textures: { a: t }, passes: [pass('x', { a: 'write' })], ...desc });
  assert.throws(one({ textures: { a: { usage: 'data' } as never } }), /texture a: expected a texture made by storageTexture/);
  assert.throws(one({ textures: { computeSampler: t } }), /'computeSampler' is a name of the engine's compute module/);
  assert.throws(one({ passes: [pass('x', { gone: 'read' })] }), /'gone' is not a declared texture/);
  assert.throws(one({ passes: [pass('x', { a: 'read-write' as never })] }), /access must be 'read' or 'write'/);
  assert.throws(one({ textures: { a: t, b: t }, passes: [pass('x', { a: 'write', b: 'read' })] }), /binds one storage texture as 'a' and 'b'/);
  assert.throws(one({ passes: [pass('x', {})] }), /at least one buffer/);
  const many = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((n) => [n, storageTexture({ width: 1, height: 1, depth: 1 })]));
  assert.throws(one({ textures: many, passes: [pass('x', Object.fromEntries(Object.keys(many).map((n) => [n, 'write' as const])))] }), /writes 5 textures; .* is 4/);
  const two = [pass('x', { a: 'write' }), pass('y', { a: 'read' }), pass('z', { a: 'read' })];
  assert.throws(one({ passes: two, repeats: [{ passes: ['x', 'z'], times: 2 }] }), /stand one after another/);
  assert.throws(one({ passes: two, repeats: [{ passes: ['x'], times: 0 }] }), /times must be a whole number from 1 to 1000/);
  assert.throws(one({ passes: two, repeats: [{ passes: ['gone'], times: 2 }] }), /'gone' is no frame pass/);
  assert.throws(one({ passes: two, repeats: [{ passes: ['x', 'y'], times: 2 }, { passes: ['y'], times: 2 }] }), /pass y is in two repeats/);
  assert.throws(() => storageTexture({ width: 0, height: 1, depth: 1 }), /width 0 is not a whole number/);
});

test('WebGL 2: a pass that binds a texture is refused, or left out on skip', () => {
  const t = storageTexture({ width: 2, height: 2, depth: 2 });
  const desc = (compat?: ComputePassDesc['compat']): ComputeDesc => ({ buffers: [], textures: { a: t }, passes: [pass('x', { a: 'write' }, { compat })] });
  assert.throws(() => createCpuCompute(desc(), null, () => {}), /compute pass x: WebGL 2 has no compute shaders/);
  assert.throws(() => createCpuCompute(desc(() => {}), null, () => {}), /compute pass x: binds a storage texture/);
  createCpuCompute(desc('skip'), null, () => {}).frame(1);
});

test('WebGPU: the scene and the passes share one texture, and a group of rounds is one compute pass', async (t) => {
  const fake = installFakeWebGpu();
  const errors: string[] = [];
  const engine = await createEngine(fake.canvas, { onError: (m) => errors.push(m) });
  t.after(() => { engine.destroy(); fake.restore(); });
  const camera = engine.createCamera();
  lookAt(camera, 0, 4, 9, 0, 0, 0);
  const desc = solver(10);
  const scene = await engine.createScene({ ...content(), textures: [...(content().textures ?? []), desc.textures!.u] });
  engine.frame(scene, camera, 16);
  const before = fake.live.size;
  const made = () => fake.created.texture ?? 0;
  const count = made();
  const compute = await createCompute(scene, desc);
  assert.equal(made() - count, 3, 'u is the scene\'s already');
  engine.frame(scene, camera, 16);
  assert.equal(fake.created.dispatch, 22, 'move, ten rounds of two, correct');
  compute.remove();
  assert.equal(fake.live.size - before, 3, 'the textures stay with the scene');
  scene.destroy();
  assert.deepEqual([fake.misuse, errors], [[], []]);
});

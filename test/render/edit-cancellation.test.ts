import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { frameClock } from '../../src/scene/edits.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

const quad = (name: string, material = 0) => buildMesh({
  name, material, positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1],
  indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1],
});
const base = quad('base');
const content = { meshes: [base], materials: [{ name: 'plain' }], statics: [{ mesh: 0 }] };
const completionStatus = 0x91b1;

for (const destroy of [false, true]) {
  test(`WebGPU: ${destroy ? 'destroy stops the waiting prepare' : 'an aborted sliced prepare releases the next edit'}`, async t => {
    // The edit is looked at prepared, then published by the frame drawn here.
    holdEditTimer(t);
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    t.after(() => { engine.destroy(); fake.restore(); });
    const scene = await engine.createScene(content, { editable: true, chunkSize: 8 });
    const camera = engine.createCamera();
    engine.frame(scene, camera, 0);
    // Pause at the first macrotask of a sliced prepare. Each static is in a separate chunk.
    let now = 0;
    t.mock.method(performance, 'now', () => ++now);
    const slices: Array<() => void> = [];
    t.mock.method(globalThis, 'setImmediate', (resume: () => void) => { slices.push(resume); });
    const a = scene.edit();
    a.addStatics(Array.from({ length: 12 }, (_, i) => ({ mesh: 0, position: [16 * i, 0, 0] })));
    const aborted = assert.rejects(a.commit({ budgetMs: 1 }), /aborted/);
    await turn();
    assert.equal(a.state, 'preparing');
    assert.equal(slices.length, 1);
    a.abort();
    await aborted;

    const b = scene.edit();
    b.addMeshes([quad('late')]);
    const committed = b.commit();
    const settled = destroy ? assert.rejects(committed, /destroyed/) : committed;
    settled.catch(() => {});
    await turn();
    assert.equal(b.state, 'preparing');
    if (destroy) scene.destroy();
    const before = fake.created.buffer;

    // Let the pending slice wake up once and drain the microtasks leading to the next publish point.
    slices.shift()!();
    await turn();
    if (destroy) {
      // Drain even on the broken implementation so its delayed prepare can be observed.
      while (slices.length > 0) {
        slices.shift()!();
        await turn();
      }
      await settled;
      assert.deepEqual(fake.misuse, []);
      assert.equal(fake.created.buffer, before);
    } else {
      assert.equal(slices.length, 0);
      assert.equal(b.state, 'ready');
      engine.frame(scene, camera, 16);
      await settled;
      assert.equal(b.state, 'published');
      assert.deepEqual(fake.misuse, []);
    }
  });
}

for (const destroy of [false, true]) {
  test(`WebGL 2: ${destroy ? 'destroy stops the waiting prepare' : 'the next edit runs when the aborted compile settles'}`, async t => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
    const real = fake.gl.getProgramParameter.bind(fake.gl);
    let hold = false, polling = false;
    fake.gl.getProgramParameter = (program, name) => {
      if (name !== completionStatus) return real(program, name);
      polling = true;
      return !hold;
    };
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
    t.after(() => { hold = false; engine.destroy(); });
    const scene = await engine.createScene(content, { editable: true });
    const camera = engine.createCamera();
    engine.frame(scene, camera, 0);
    hold = true;
    polling = false;
    // Frames are taken to be coming: the last one is long ago on a loaded machine, and the edit would not wait for one.
    t.mock.method(frameClock, 'quiet', () => false);
    // Hold the parallel compile before resuming the exact poll it scheduled.
    const polls: Array<() => void> = [];
    t.mock.method(globalThis, 'setTimeout', (resume: () => void) => { polls.push(resume); });
    const a = scene.edit();
    const mat = a.addMaterials([{ name: 'glow', unlit: true, alphaMode: 'blend' }]);
    a.addMeshes([quad('a', mat)]);
    const aborted = assert.rejects(a.commit(), /aborted/);
    await turn();
    assert.ok(polling);
    assert.equal(polls.length, 1);
    assert.equal(a.state, 'preparing');
    a.abort();
    await aborted;

    const b = scene.edit();
    const first = b.addMeshes(Array.from({ length: 64 }, (_, i) => quad(`late${i}`)));
    b.addStatics([{ mesh: first }]);
    // The compile is the only wait under test. Keep all 64 meshes in one slice even on a busy machine.
    const committed = b.commit({ budgetMs: Number.MAX_VALUE });
    const settled = destroy ? assert.rejects(committed, /destroyed/) : committed;
    settled.catch(() => {});
    await turn();
    assert.equal(b.state, 'preparing');
    if (destroy) scene.destroy();
    const before = fake.calls.length;
    hold = false;
    polls.shift()!();
    await turn();
    assert.deepEqual(fake.misuse, []);
    if (destroy) {
      assert.deepEqual(fake.calls.slice(before).map(c => c[0]).filter(n =>
        n === 'createBuffer' || n === 'bufferSubData' || n === 'copyBufferSubData'), []);
    } else {
      assert.equal(b.state, 'ready');
      engine.frame(scene, camera, 16);
      assert.equal(b.state, 'published');
    }
    await settled;
    engine.destroy();
    assert.equal(fake.live.size, 0);
  });
}

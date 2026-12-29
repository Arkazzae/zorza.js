// WebGL 2: an edit hands its new programs to the driver one after another, with frames between them, and publishes
// after the last (render/gl/pacing.ts). createScene still hands all of them over at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Scene } from '../../src/engine.ts';
import { variantsAtOnce } from '../../src/render/gl/pacing.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const OPENGL = 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4070 SUPER/PCIe/SSE2, OpenGL 4.5.0)';
const D3D11 = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)';
/** Questions of COMPLETION_STATUS_KHR a program takes before it says done. */
const QUESTIONS = 3;

test('a few variants link at once only where ANGLE links on threads of its own', () => {
  assert.equal(variantsAtOnce(OPENGL), 1);
  assert.equal(variantsAtOnce('NVIDIA GeForce GTX 980, or similar'), 1);
  for (const r of [D3D11, 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', 'ANGLE (NVIDIA, Vulkan 1.3.277 (NVIDIA GeForce), NVIDIA)']) assert.equal(variantsAtOnce(r), 4);
});

async function open(renderer: string) {
  const fake = createFakeGl({ renderer, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
  const gl = fake.gl as unknown as Record<string, (...args: unknown[]) => unknown>;
  const asked = new Map<unknown, number>(), pending = new Set<unknown>();
  const state = { frame: 0, links: [] as number[], most: 0, lost: false, fail: false };
  const link = gl.linkProgram!.bind(gl), parameter = gl.getProgramParameter!.bind(gl);
  gl.linkProgram = (program) => {
    pending.add(program);
    state.links.push(state.frame);
    state.most = Math.max(state.most, pending.size);
    return link(program);
  };
  gl.getProgramParameter = (program, what) => {
    if (what === 0x91b1) {
      const n = (asked.get(program) ?? 0) + 1;
      asked.set(program, n);
      return n >= QUESTIONS;
    }
    pending.delete(program);
    return state.fail && what === (fake.gl as unknown as { LINK_STATUS: number }).LINK_STATUS ? false : parameter(program, what);
  };
  const deleteProgram = gl.deleteProgram!.bind(gl);
  gl.deleteProgram = (program) => { pending.delete(program); return deleteProgram(program); };
  gl.isContextLost = () => state.lost;
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'wall', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
    materials: [
      { name: 'plain' }, { name: 'flat', unlit: true }, { name: 'cut', alphaMode: 'mask' }, { name: 'flatcut', unlit: true, alphaMode: 'mask' },
      { name: 'pane', alphaMode: 'blend' }, { name: 'flatpane', unlit: true, alphaMode: 'blend' },
    ],
  }, { materialPairs: [], editable: true, keepMergedSources: true });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 8, 0, 0, 0);
  const frame = (): void => { state.frame++; engine.frame(scene, camera, state.frame * 16); };
  const commit = async (edit: ReturnType<Scene['edit']>, loop = true): Promise<void> => {
    let done = false, error: unknown;
    edit.commit({ budgetMs: 1e9 }).then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
    for (let k = 0; k < 3000 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); if (loop) frame(); }
    if (error !== undefined) throw error;
    assert.ok(done, 'the edit settled');
  };
  const ask = (): ReturnType<Scene['edit']> => {
    const edit = scene.edit();
    edit.materialPairs([['wall', 'flat'], ['wall', 'cut'], ['wall', 'flatcut'], ['wall', 'pane'], ['wall', 'flatpane']]);
    return edit;
  };
  return { fake, engine, scene, state, frame, commit, ask, close: (): void => { engine.destroy(); assert.deepEqual(fake.misuse, []); } };
}

test('an edit links one variant at a time, frames between them, and publishes after the last', async () => {
  const t = await open(OPENGL);
  t.frame();
  const atLoad = t.state.links.length;
  t.state.links.length = 0;
  t.state.most = 0;
  await t.commit(t.ask());
  assert.ok(t.state.links.length >= 4, `linked ${t.state.links.length} of the edit's programs after ${atLoad} at load`);
  // A variant's own programs at most: its forward one and its depth one.
  assert.ok(t.state.most <= 2, `${t.state.most} in flight`);
  assert.ok(new Set(t.state.links).size >= 3, `frames between them: ${t.state.links}`);
  t.scene.add('wall', { material: 'flatpane' });
  t.frame();
  assert.equal(t.engine.stats.lateCompiles, 0);
  t.close();
});

test('where ANGLE links on its own threads an edit hands over several at once', async () => {
  const t = await open(D3D11);
  t.frame();
  t.state.most = 0;
  await t.commit(t.ask());
  assert.ok(t.state.most > 2, `${t.state.most} in flight`);
  t.close();
});

test('an edit with no loop running links them all and settles', async () => {
  const t = await open(OPENGL);
  await t.commit(t.ask(), false);
  t.scene.add('wall', { material: 'flatpane' });
  t.close();
});

test('an aborted edit starts no further program, and the next one links the rest', async () => {
  const t = await open(OPENGL);
  t.frame();
  t.state.links.length = 0;
  const edit = t.ask();
  const done = edit.commit({ budgetMs: 1e9 }).then(() => 'published', () => 'aborted');
  for (let k = 0; k < 3000 && t.state.links.length === 0; k++) await new Promise((r) => setTimeout(r, 0));
  edit.abort();
  for (let k = 0; k < 20; k++) { await new Promise((r) => setTimeout(r, 1)); t.frame(); }
  assert.equal(await done, 'aborted');
  const after = t.state.links.length;
  assert.ok(after <= 2, `${after} programs started`);
  assert.throws(() => t.scene.add('wall', { material: 'flatpane' }), /materialPairs/);
  await t.commit(t.ask());
  t.scene.add('wall', { material: 'flatpane' });
  t.close();
});

test('a program that fails to link rejects the edit by name, and frees what it started', async () => {
  const t = await open(OPENGL);
  t.frame();
  t.state.fail = true;
  await assert.rejects(t.commit(t.ask()), /forward .*program failed to link/);
  t.state.fail = false;
  await t.commit(t.ask());
  t.close();
});

test('a lost context between two programs starts no further one', async () => {
  const t = await open(OPENGL);
  t.frame();
  t.state.links.length = 0;
  const done = t.ask().commit({ budgetMs: 1e9 }).then(() => 'published', (e: Error) => e.message);
  for (let k = 0; k < 3000 && t.state.links.length === 0; k++) await new Promise((r) => setTimeout(r, 0));
  t.state.lost = true;
  for (let k = 0; k < 400; k++) { await new Promise((r) => setTimeout(r, 1)); }
  assert.match(await done, /context is lost/);
  assert.ok(t.state.links.length <= 2);
  t.engine.destroy();
});

test('a context lost while a program links rejects the edit by naming the lost context', async () => {
  const t = await open(OPENGL);
  t.frame();
  const gl = t.fake.gl as unknown as Record<string, (...args: unknown[]) => unknown>;
  const parameter = gl.getProgramParameter!.bind(gl), location = gl.getUniformLocation!.bind(gl);
  // Lost at the question that reads the link: a lost context then answers null for what it is asked.
  gl.getProgramParameter = (program, what) => { if (what !== 0x91b1) t.state.lost = true; return t.state.lost ? null : parameter(program, what); };
  gl.getUniformLocation = (...args) => (t.state.lost ? null : location(...args));
  await assert.rejects(t.commit(t.ask()), /context is lost/);
  t.engine.destroy();
});

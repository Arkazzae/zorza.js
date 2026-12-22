// A scene with a list of screen passes that fails to load releases what the list made, the linked programs and the
// parameter buffers included, on both backends; so does one whose engine is destroyed while it loads.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
/** With `bad`, a static of a mesh the content does not have: the scene's build fails after the list is prepared. */
const content = (bad: boolean): SceneContent => ({ meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: bad ? 7 : 0 }] });
// A parameter gives the pass a uniform buffer of its own.
const list: ScreenPassDesc[] = [{ name: 'a', hook: { name: 'same', params: { k: 'f32' }, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.k; }' } }];

const programs = (fake: FakeGl): number => [...fake.live].filter((o) => o.kind === 'Program').length;

test('WebGL 2: a scene that fails after its screen passes linked keeps none of their programs', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    (await engine.createScene(content(false), { screen: list })).destroy();
    const before = programs(fake), bytes = engine.stats.bufferBytes;
    for (let i = 0; i < 2; i++) await assert.rejects(engine.createScene(content(true), { screen: list }), /static 0: mesh 7 out of range/);
    assert.equal(programs(fake), before);
    assert.equal(engine.stats.bufferBytes, bytes);
  } finally { engine.destroy(); }
  assert.equal(programs(fake), 0);
});

for (const wait of [0, 1, 4, 16]) {
  test(`WebGL 2: an engine destroyed ${wait} microtasks after a loading scene's screen passes linked leaves no program`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
    const gl = fake.gl as unknown as { shaderSource(shader: unknown, text: string): void };
    const source = gl.shaderSource.bind(gl);
    let linked = false;
    gl.shaderSource = (shader, text) => {
      source(shader, text);
      if (linked || !text.includes('// ---- screen pass')) return;
      linked = true;
      void (async () => { for (let i = 0; i < wait; i++) await null; engine.destroy(); })();
    };
    await engine.createScene(content(false), { screen: list }).then(() => assert.fail('loaded on a destroyed engine'), () => {});
    assert.ok(linked);
    assert.equal(programs(fake), 0);
  });
}

test('WebGPU: a scene that fails after its screen passes compiled holds nothing of them', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    (await engine.createScene(content(false), { screen: list })).destroy();
    const before = fake.live.size, bytes = engine.stats.bufferBytes;
    await assert.rejects(engine.createScene(content(true), { screen: list }), /static 0: mesh 7 out of range/);
    assert.equal(fake.live.size, before);
    assert.equal(engine.stats.bufferBytes, bytes);
    const load = engine.createScene(content(false), { screen: list }).then(() => null, (e: Error) => e);
    engine.destroy();
    await load;
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

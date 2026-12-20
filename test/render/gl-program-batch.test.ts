// A WebGL 2 scene load links its programs as one batch (gpu/gl.ts startProgram, render/gl/programs.ts
// startVariants): every forward, shadow depth and line program goes to the driver before any is asked about, the
// textures upload while they compile, and with KHR_parallel_shader_compile the load waits by asking
// COMPLETION_STATUS_KHR, which never blocks, between tasks. A load that fails meanwhile leaves no program behind.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { programsSettled, startProgram } from '../../src/gpu/gl.ts';
import { createGlPrograms, deleteGlPrograms } from '../../src/render/gl/program-store.ts';
import { GL_CASTERS, glVariantTable } from '../../src/render/gl/programs.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

const COMPLETION_STATUS_KHR = 0x91b1;
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const pixels = { width: 2, height: 2, data: new Uint8Array(16).fill(200) };
/** Lit and unlit, opaque, masked and blended materials, one textured: several forward and depth programs. */
const content = (): SceneContent => ({
  meshes: [panel],
  textures: [{ name: 'paint', usage: 'color', image: pixels }],
  materials: [
    { name: 'lit', colorTexture: 0 }, { name: 'flat', unlit: true },
    { name: 'cut', alphaMode: 'mask', colorTexture: 0 }, { name: 'veil', alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 },
  ],
  statics: [0, 1, 2, 3].map(m => ({ mesh: 0, position: [m, 0, 0] as [number, number, number], materials: [m] })),
  lights: [{ kind: 'spot', position: [0, 3, 3], direction: [0, -1, -1], range: 20, innerAngle: 0.3, outerAngle: 0.5, castShadows: true }],
});

/** Records the status queries the fake answers without recording, and lets a test answer them. */
function watchQueries(fake: FakeGl, answer: { completion?: () => boolean; compile?: () => boolean } = {}): void {
  const gl = fake.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  const program = gl.getProgramParameter, shader = gl.getShaderParameter;
  gl.getProgramParameter = (p: unknown, pname: unknown) => {
    fake.calls.push(['getProgramParameter', p, pname]);
    if (pname === COMPLETION_STATUS_KHR && answer.completion) return answer.completion();
    return program(p, pname);
  };
  gl.getShaderParameter = (s: unknown, pname: unknown) => {
    fake.calls.push(['getShaderParameter', s, pname]);
    return answer.compile ? answer.compile() : shader(s, pname);
  };
}

test('closing a GL program store empties the variant tables retained by scenes', () => {
  for (const lost of [false, true]) {
    const store = createGlPrograms(createFakeGl({ extensions: [] }).gl, false, true);
    const tables = [0, GL_CASTERS].flatMap(mode => [false, true].map(custom => glVariantTable(store, custom, mode)));
    assert.equal(new Set(tables).size, 4);
    // Variant keys are sparse. Test the live arrays without having to link a shader.
    for (const table of tables) table.length = 3;
    deleteGlPrograms(store, lost);
    for (const table of tables) assert.equal(table.length, 0);
  }
});

async function start(extensions: string[]) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...extensions] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  return { fake, engine };
}

const liveOf = (fake: FakeGl, kind: string): number => [...fake.live].filter(o => o.kind === kind).length;

test('a failed fragment shader allocation releases the vertex shader before linking', () => {
  const fake = createFakeGl();
  const make = fake.gl.createShader.bind(fake.gl);
  fake.gl.createShader = type => type === fake.gl.FRAGMENT_SHADER ? null : make(type);
  assert.throws(() => startProgram(fake.gl, 'quad', 'v', 'f'), /could not create a shader/);
  assert.equal(liveOf(fake, 'Shader'), 0);
  assert.equal(fake.named('deleteShader').length, 1);
  assert.equal(fake.named('linkProgram').length, 0);
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 reuses forward programs and links depth when the same materials later cast shadows', async () => {
  const { fake, engine } = await start([]);
  const depth = () => fake.named('shaderSource').filter(c => String(c[2]).includes('uniform mat4 shadowViewProj;')).length;
  const plain = await engine.createScene({ ...content(), lights: [] });
  assert.equal(depth(), 0);
  fake.calls.length = 0;
  const casting = await engine.createScene(content());
  assert.ok(depth() > 0);
  assert.equal(fake.named('linkProgram').length, depth());
  const first = depth();
  const next = await engine.createScene(content());
  assert.equal(depth(), first);
  next.destroy();
  casting.destroy();
  plain.destroy();
  engine.destroy();
});

for (const parallel of [true, false]) {
  test(`webgl2 scene load${parallel ? '' : ' without KHR_parallel_shader_compile'}: every program starts before any is asked about, and the textures upload meanwhile`, async () => {
    const { fake, engine } = await start(parallel ? ['KHR_parallel_shader_compile'] : []);
    let waits = 0;
    watchQueries(fake, { completion: () => waits++ >= 3 });
    fake.calls.length = 0;
    const scene = await engine.createScene(content(), { lines: true });
    const calls = fake.calls.map(c => c[0] === 'getProgramParameter' && c[2] === COMPLETION_STATUS_KHR ? 'completion' : c[0]);
    const links = calls.flatMap((c, i) => c === 'linkProgram' ? [i] : []);
    const firstStatus = calls.findIndex(c => c === 'getShaderParameter' || c === 'getProgramParameter');
    const firstUpload = calls.findIndex(c => c === 'texSubImage2D' || c === 'texImage2D');
    // Forward and depth programs of four materials, and the three line programs.
    assert.ok(links.length >= 6, `${links.length} programs`);
    assert.ok(links.at(-1)! < firstUpload && firstUpload < firstStatus, 'linked, uploaded, then checked');
    const completions = calls.filter(c => c === 'completion').length;
    if (parallel) {
      // Not done on the first three asks: the load waited, between tasks, then asked each remaining program once.
      assert.equal(completions, 3 + links.length);
      assert.ok(calls.lastIndexOf('completion') < firstStatus);
    } else {
      assert.equal(completions, 0, 'nothing asked that the context does not offer');
    }
    // Every program kept, every shader deleted once linked.
    assert.equal(liveOf(fake, 'Shader'), 0);
    assert.ok(scene.internal.lines !== null);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  });
}

test('webgl2 scene load: a texture that fails meanwhile leaves no program or shader of the load behind', async () => {
  const { fake, engine } = await start(['KHR_parallel_shader_compile']);
  const programs = liveOf(fake, 'Program');
  const bad = content();
  // BC7 levels on a context without EXT_texture_compression_bptc: refused while the programs compile.
  (bad.textures as unknown[])[0] = { name: 'blocks', usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 4, height: 4, levels: [new Uint8Array(16)] } };
  await assert.rejects(engine.createScene(bad, { lines: true }), (e: unknown) => e instanceof EngineError && /texture blocks: bc7-rgba-unorm-srgb needs EXT_texture_compression_bptc/.test(e.message));
  assert.equal(liveOf(fake, 'Program'), programs);
  assert.equal(liveOf(fake, 'Shader'), 0);
  // The renderer is unharmed: the same content without the bad texture loads, and its programs link again.
  const scene = await engine.createScene(content(), { lines: true });
  assert.ok(liveOf(fake, 'Program') > programs);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 scene load: a shader that does not compile fails the load, naming its program; only the programs finished before it stay', async () => {
  const { fake, engine } = await start(['KHR_parallel_shader_compile']);
  const programs = liveOf(fake, 'Program');
  let compiles = 0;
  // The third shader asked about fails (the second program's vertex shader); its log names the line.
  watchQueries(fake, { compile: () => ++compiles !== 3 });
  (fake.gl as unknown as { getShaderInfoLog: () => string }).getShaderInfoLog = () => 'ERROR: 0:12: syntax error\n';
  await assert.rejects(engine.createScene(content(), { lines: true }),
    (e: unknown) => e instanceof EngineError && /^(forward|shadow depth) \d+: vertex shader failed to compile: ERROR: 0:12: syntax error$/.test(e.message));
  // The first program passed its checks and stays with the renderer for later scenes, as a program linked before a
  // failure always did; the failed one, those after it and the line programs are gone, with every shader.
  assert.equal(liveOf(fake, 'Program'), programs + 1);
  assert.equal(liveOf(fake, 'Shader'), 0);
  engine.destroy();
  assert.equal(liveOf(fake, 'Program'), 0, 'the renderer deletes what it kept');
  assert.deepEqual(fake.misuse, []);
});

test('programsSettled asks each program in turn until the driver has it, without blocking, and stops on a lost context', async () => {
  const fake = createFakeGl({ extensions: ['KHR_parallel_shader_compile'] });
  const started = [startProgram(fake.gl, 'a', 'v', 'f'), startProgram(fake.gl, 'b', 'v', 'f')];
  const asked: string[] = [];
  let ticks = 0;
  const gl = fake.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  gl.getProgramParameter = (p: unknown) => {
    const name = p === started[0].program ? 'a' : 'b';
    asked.push(name);
    return name === 'a' ? ticks >= 2 : ticks >= 1;
  };
  const timer = setInterval(() => ticks++, 0);
  try {
    await programsSettled(fake.gl, true, started);
  } finally {
    clearInterval(timer);
  }
  // 'a' until it is done, then 'b' once (done meanwhile).
  assert.deepEqual(asked.slice(-2), ['a', 'b']);
  assert.ok(asked.filter(n => n === 'a').length >= 3);
  // A lost context ends the wait: nothing it holds will finish.
  gl.getProgramParameter = () => false;
  fake.lost = true;
  await programsSettled(fake.gl, true, started);
});

test('webgl2: two scene loads that overlap keep one program a key and leave none behind', async () => {
  const { fake, engine } = await start(['KHR_parallel_shader_compile']);
  // Both start before either finishes: each hands its own copy of every program to the driver.
  const [a, b] = await Promise.all([engine.createScene(content(), { lines: true }), engine.createScene(content(), { lines: true })]);
  const camera = engine.createCamera();
  engine.frame(a, camera, 0);
  engine.frame(b, camera, 16);
  a.destroy();
  b.destroy();
  engine.destroy();
  assert.equal(liveOf(fake, 'Program'), 0, 'the copy that lost the race is deleted, not orphaned');
  assert.deepEqual(fake.misuse, []);
});

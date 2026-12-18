// Portable vertex hooks on points and lines (src/render/line-hooks.ts): which hooks line sets may name, the
// composition at the line shader's three position lines, a set's hook block, and the engine's refusals. A scene
// without line hooks keeps its line module and pipelines.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import linesWgsl from '../../shaders/lines.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { checkHookDesc, engineModuleNames, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import {
  checkLineHook, composeLineHook, LINE_HOOK_FLOATS, LINE_POINT_ANCHOR, LINE_SEGMENT_A_ANCHOR, LINE_SEGMENT_B_ANCHOR, lineHookBlock,
  setLineHookParam, setLineHookUser,
} from '../../src/render/line-hooks.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { LINE_HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const LINE_NAMES = engineModuleNames(linesWgsl);
const WAVE: HookDesc = {
  name: 'wave', maxDisplacement: 1, params: { lift: 'f32', drift: 'vec3f' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position + vec3f(0.0, v.params.lift * v.user.y + sin(v.time), 0.0) + v.params.drift, v.normal, v.tangent);
}`,
};
const def = (d: HookDesc): HookDef => ({ id: 1, ...checkHookDesc(d, NAMES) });

test('the names a line hook may not take are written out as the WGSL line module declares them', () => {
  // On a mismatch, write [...engineModuleNames(linesWgsl)].sort() into hook-engine-names.ts LINE_HOOK_ENGINE_NAMES.
  assert.deepEqual([...LINE_HOOK_ENGINE_NAMES], [...LINE_NAMES].sort());
});

test('line sets take vertex hooks without a surface, attributes, instance fields or textures, nor a line shader name', () => {
  checkLineHook(def(WAVE), LINE_NAMES);
  const vertexOnly = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
  assert.throws(() => checkLineHook(def({ name: 's', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' }), LINE_NAMES), /declares no fn vertex/);
  assert.throws(() => checkLineHook(def({ name: 'b', maxDisplacement: 0, wgsl: `${vertexOnly}\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }` }), LINE_NAMES),
    /declares fn surface, which points and lines do not run/);
  assert.throws(() => checkLineHook(def({ name: 'a', maxDisplacement: 0, attributes: { bend: 'f32' }, wgsl: vertexOnly }), LINE_NAMES), /reads vertex attributes/);
  assert.throws(() => checkLineHook(def({ name: 'i', maxDisplacement: 0, instance: { phase: 'f32' }, wgsl: vertexOnly }), LINE_NAMES), /reads instance fields/);
  assert.throws(() => checkLineHook(def({ name: 't', maxDisplacement: 0, textures: ['noise'], wgsl: vertexOnly }), LINE_NAMES), /samples textures/);
  for (const taken of ['quadCorner', 'halfSize', 'band', 'lineHookMove']) {
    assert.throws(() => checkLineHook(def({ name: 'n', maxDisplacement: 0, wgsl: `fn ${taken}() -> f32 { return 1.0; }\n${vertexOnly}` }), LINE_NAMES), /rename it/, taken);
  }
});

test('composing moves the point and both segment ends through the hook, reads time, user and parameters, and keeps the base', () => {
  const text = composeLineHook(linesWgsl, def(WAVE));
  assert.ok(text.includes(LINE_POINT_ANCHOR.replace('position.xyz', 'lineHookMove(position.xyz)')));
  assert.ok(text.includes(LINE_SEGMENT_A_ANCHOR.replace('a.xyz', 'lineHookMove(a.xyz)')));
  assert.ok(text.includes(LINE_SEGMENT_B_ANCHOR.replace('b.xyz', 'lineHookMove(b.xyz)')));
  for (const a of [LINE_POINT_ANCHOR, LINE_SEGMENT_A_ANCHOR, LINE_SEGMENT_B_ANCHOR]) assert.ok(!text.includes(a), a);
  assert.match(text, /@group\(1\) @binding\(1\) var<uniform> lineHook: LineHook;/);
  assert.match(text, /VertexHookIn\(p, vec3f\(0\.0\), vec3f\(0\.0\), vec2f\(0\.0\), frame\.time\.x, lineHook\.v\[0\]\.xyz, HookParams\(lineHook\.v\[1\]\.x, lineHook\.v\[1\]\.yzw\)\)/);
  // The base module is the line shader's own: composing builds another text.
  assert.ok(linesWgsl.includes(LINE_POINT_ANCHOR) && !linesWgsl.includes('lineHook'));
  // The hook translates for WebGL 2's line programs.
  assert.match(hookGlsl(def(WAVE).module), /vertex\(VertexHookIn v\)/);
});

test('a set\'s hook block holds user then parameters; setParam and setUser report a change once', () => {
  const d = def(WAVE);
  const block = lineHookBlock(d, [0, 2, 0], { lift: 0.5, drift: [1, 2, 3] }, 'set');
  assert.equal(block.length, LINE_HOOK_FLOATS);
  assert.deepEqual([...block.subarray(0, 8)], [0, 2, 0, 0, 0.5, 1, 2, 3]);
  assert.equal(setLineHookParam(d, block, 'lift', 0.25), true);
  assert.equal(setLineHookParam(d, block, 'lift', 0.25), false);
  assert.equal(setLineHookUser(block, 0, 2, 0), false);
  assert.equal(setLineHookUser(block, 1, 2, 0), true);
  assert.deepEqual([...block.subarray(0, 5)], [1, 2, 0, 0, 0.25]);
  assert.throws(() => lineHookBlock(d, [1, 2], undefined, 'set'), /user must be three numbers/);
  assert.throws(() => lineHookBlock(d, undefined, { speed: 1 }, 'set'), /'speed' is not a parameter of hook 'wave' \(lift, drift\)/);
  assert.throws(() => setLineHookParam(d, block, 'drift', 1, 2), /drift is a vec3f: 3 finite numbers/);
});

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey', unlit: true }], statics: [{ mesh: 0, position: [0, 0, 0] }] });
const strip = { kind: 'strip', positions: [-1, 0, 0.5, 0, 1, 0.5, 1, 0, 0.5], size: 3 } as const;

test('webgpu: line hooks compile with the scene, hooked sets draw with them, and a scene without keeps its pipelines', async () => {
  const fake = installFakeWebGpu();
  const labels: string[] = [], hookWrites: string[] = [];
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Record<string, unknown>> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      for (const k of ['createRenderPipeline', 'createRenderPipelineAsync'] as const) {
        const f = device[k] as ((d: { label?: string }) => unknown) | undefined;
        if (f !== undefined) device[k] = (desc: { label?: string }) => { labels.push(desc.label ?? ''); return f(desc); };
      }
      const queue = device.queue as Record<string, unknown>;
      const writeBuffer = queue.writeBuffer as (...a: unknown[]) => void;
      queue.writeBuffer = (b: { label: string }, ...rest: unknown[]) => { if (b.label.endsWith('.hook')) hookWrites.push(b.label); writeBuffer(b, ...rest); };
      return device;
    };
    return adapter;
  };
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const plain = await engine.createScene(content(), { lines: true, hooks: [WAVE] });
    const plainLines = labels.filter((l) => l.startsWith('lines.')).sort();
    assert.equal(plainLines.length, 6);
    assert.ok(plainLines.every((l) => !l.includes('hook')));
    const unhooked = plain.createLines(strip, { label: 'route' });
    assert.equal(unhooked.hook, null);
    assert.throws(() => plain.createLines(strip, { hook: 'wave' }), /hook 'wave' is not one of the scene's line hooks \(SceneOptions\.lineHooks: none\)/);
    assert.throws(() => plain.createLines(strip, { user: [1, 2, 3] }), /hookParams and user need a hook/);
    engine.frame(plain, camera, 0);
    plain.destroy();

    const before = labels.length;
    const scene = await engine.createScene(content(), { lines: true, hooks: [WAVE], lineHooks: ['wave'] });
    const made = labels.slice(before).filter((l) => l.startsWith('lines.'));
    // The unhooked pipelines come from the cache as they are; the hook adds its own six.
    assert.deepEqual(made.map((l) => l.replace('lines.hook.wave.', 'lines.')).sort(), plainLines);
    const set = scene.createLines(strip, { label: 'wave', hook: 'wave', user: [0, 1, 0], hookParams: { lift: 0.5 } });
    assert.equal(set.hook!.name, 'wave');
    assert.throws(() => scene.createLines(strip, { hook: 'wave', pickable: true }), /a hooked set is not pickable/);
    engine.frame(scene, camera, 16);
    const writes = hookWrites.length;
    set.hook!.setParam('lift', 0.5);
    set.hook!.setUser(0, 1, 0);
    assert.equal(hookWrites.length, writes, 'unchanged values write nothing');
    set.hook!.setParam('lift', 1);
    set.hook!.setUser(0, 2, 0);
    assert.equal(hookWrites.length, writes + 2);
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.ok(set.alive);
    set.remove();
    assert.ok(!set.alive);
    set.remove();
    assert.throws(() => set.hook!.setParam('lift', 2), /the set was destroyed/);
    await assert.rejects(engine.createScene(content(), { hooks: [WAVE], lineHooks: ['wave'] }), /lineHooks: the scene draws no points or lines/);
    await assert.rejects(engine.createScene(content(), { lines: true, lineHooks: ['wave'] }), /lineHooks: 'wave' is not one of the scene's hooks/);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: line hooks link with the scene and hooked sets draw with them; the same names and refusals as on WebGPU', async () => {
  // test/render/gl-line-hooks.test.ts follows the programs and the draws; here the scene's side.
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const plain = await engine.createScene(content(), { lines: true, hooks: [WAVE] });
    assert.throws(() => plain.createLines(strip, { hook: 'wave' }), /hook 'wave' is not one of the scene's line hooks \(SceneOptions\.lineHooks: none\)/);
    plain.destroy();
    const sources = gl.calls.length;
    const scene = await engine.createScene(content(), { lines: true, hooks: [WAVE], lineHooks: ['wave'] });
    const hooked = gl.calls.slice(sources).filter((c) => c[0] === 'shaderSource' && (c[2] as string).includes('lineHookMove'));
    assert.equal(hooked.length, 3, 'the hook\'s segment, round and square vertex texts');
    const set = scene.createLines(strip, { label: 'wave', hook: 'wave', user: [0, 1, 0], hookParams: { lift: 0.5 } });
    assert.equal(set.hook!.name, 'wave');
    engine.frame(scene, camera, 16);
    set.hook!.setParam('lift', 1);
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    await assert.rejects(engine.createScene(content(), { hooks: [WAVE], lineHooks: ['wave'] }), /lineHooks: the scene draws no points or lines/);
    await assert.rejects(engine.createScene(content(), { lines: true, lineHooks: ['wave'] }), /lineHooks: 'wave' is not one of the scene's hooks/);
    const surface: HookDesc = { name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
    await assert.rejects(engine.createScene(content(), { lines: true, hooks: [surface], lineHooks: ['tint'] }), /lineHooks: hook 'tint' declares no fn vertex/);
  } finally {
    engine.destroy();
  }
  assert.deepEqual(gl.misuse, []);
});

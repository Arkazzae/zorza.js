// A scene's points and lines (SceneOptions.lines, Scene.createLines) on both backends: what the scene makes for them
// while it loads, where a frame draws them (after the opaque surfaces, before the blended ones), what the frame
// counts, and what destroying the scene frees. A scene without the option makes nothing and refuses createLines.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
/** An opaque panel and a veil in front of it: one opaque and one blended draw. */
const content = (): SceneContent => ({
  meshes: [panel],
  materials: [{ name: 'grey', unlit: true }, { name: 'veil', unlit: true, alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 }],
  statics: [{ mesh: 0, position: [0, 0, 0], materials: [0] }, { mesh: 0, position: [0, 0, 1], materials: [1] }],
});
const route = { kind: 'strip', positions: [-1, 0, 0.5, 0, 1, 0.5, 1, 0, 0.5], size: 3 } as const;
const glassLine = { kind: 'segments', positions: [-1, -1, 0.5, 1, 1, 0.5], color: [1, 1, 1, 0.5] } as const;

/** Records, per render pass label, the pass's pipelines, bundles and draws on the fake device. */
function recordPasses(): Map<string, string[]> {
  const passes = new Map<string, string[]>();
  type Device = Record<string, unknown>;
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createEncoder = device.createCommandEncoder as () => Record<string, unknown>;
      device.createCommandEncoder = () => {
        const encoder = createEncoder();
        const begin = encoder.beginRenderPass as (p: GPURenderPassDescriptor) => Record<string, (...a: unknown[]) => unknown>;
        encoder.beginRenderPass = (p: GPURenderPassDescriptor) => {
          const ops: string[] = [];
          passes.set(p.label ?? '', ops);
          const pass = begin(p);
          const wrap = (name: string, show: (...a: unknown[]) => string) => {
            const f = pass[name];
            pass[name] = (...a: unknown[]) => { ops.push(show(...a)); return f(...a); };
          };
          wrap('setPipeline', (pl) => `pipeline ${(pl as { label: string }).label}`);
          wrap('executeBundles', (b) => `bundles ${(b as unknown[]).length}`);
          wrap('draw', (v, n) => `draw ${v} × ${n}`);
          wrap('drawIndexed', () => 'drawIndexed');
          return pass;
        };
        return encoder;
      };
      return device;
    };
    return adapter;
  };
  return passes;
}

test('webgpu: line sets draw in the main pass after the opaque surfaces and before the blended ones, and count as draws', async () => {
  const fake = installFakeWebGpu();
  const passes = recordPasses();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const plain = await engine.createScene(content());
    assert.equal(plain.internal.lines, null, 'nothing made without SceneOptions.lines');
    assert.throws(() => plain.createLines(route), /createLines: the scene was created without SceneOptions\.lines/);
    plain.destroy();

    const scene = await engine.createScene(content(), { lines: true });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    const solidDraws = engine.stats.drawCalls;
    const a = scene.createLines(route, { label: 'route' });
    scene.createLines(glassLine, { label: 'glass' });
    assert.deepEqual([a.handle, a.pointCount, a.segmentCount], [1, 1, 2]);
    engine.frame(scene, camera, 16);
    const main = [...passes.entries()].find(([, ops]) => ops.some(o => o.startsWith('pipeline lines.')))!;
    const ops = main[1].filter(o => !o.startsWith('drawIndexed'));
    const first = ops.findIndex(o => o.startsWith('pipeline lines.')), last = ops.findLastIndex(o => o.startsWith('draw '));
    assert.ok(ops.slice(0, first).includes('bundles 1'), `the opaque surfaces first: ${ops.join(', ')}`);
    assert.deepEqual(ops.slice(first, last + 1), [
      'pipeline lines.segment.rg11b10ufloat.x4', 'draw 4 × 2', 'pipeline lines.round.rg11b10ufloat.x4', 'draw 4 × 1',
      'pipeline lines.segment.blend.rg11b10ufloat.x4', 'draw 4 × 1',
    ]);
    assert.ok(ops.slice(last + 1).includes('bundles 1'), `the blended surfaces after: ${ops.join(', ')}`);
    assert.equal(engine.stats.drawCalls, solidDraws + 3);

    // A main pass split around the glass: the opaque sets end part A (the glass shows them), the translucent ones
    // follow the glass in part B. A frame that skips the blended items skips the translucent sets with them.
    const lineOps = () => [...passes.values()].map(o => o.filter(x => x.startsWith('pipeline lines.')).map(x => x.slice(15))).filter(o => o.length > 0);
    const split = (scene.internal as { split: { force: boolean; skipBlended: boolean } }).split;
    split.force = true;
    passes.clear();
    engine.frame(scene, camera, 32);
    assert.deepEqual(lineOps(), [['segment.rg11b10ufloat.x4', 'round.rg11b10ufloat.x4'], ['segment.blend.rg11b10ufloat.x4']]);
    assert.equal(engine.stats.drawCalls, solidDraws + 3);
    for (const force of [true, false]) {
      split.force = force;
      split.skipBlended = true;
      passes.clear();
      engine.frame(scene, camera, 48);
      assert.deepEqual(lineOps(), [['segment.rg11b10ufloat.x4', 'round.rg11b10ufloat.x4']], `split ${force}`);
    }

    // Destroying the scene frees the sets' buffers with it.
    const live = fake.live.size;
    scene.destroy();
    assert.ok(!a.alive);
    assert.ok(fake.live.size < live);
    assert.throws(() => scene.createLines(route), /destroyed/);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

async function startGl(extensions: string[]) {
  const fake = createFakeGl({ extensions });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  return { fake, engine, camera };
}

test('webgl2: a scene with lines links their programs at load; a frame draws them, culling off, between the opaque and blended surfaces', async () => {
  const { fake, engine, camera } = await startGl(['EXT_color_buffer_float']);
  const plain = await engine.createScene(content());
  assert.equal(plain.internal.lines, null);
  assert.throws(() => plain.createLines(route), /createLines: the scene was created without SceneOptions\.lines/);
  plain.destroy();

  const programs = fake.named('linkProgram').length;
  const scene = await engine.createScene(content(), { lines: true });
  assert.equal(fake.named('linkProgram').length - programs >= 3, true, 'the three line programs');
  const line = scene.createLines(route);
  scene.createLines(glassLine);
  engine.frame(scene, camera, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  const gl = fake.gl;
  const ops = fake.calls
    .filter(c => c[0] === 'drawElementsInstanced' || c[0] === 'drawArraysInstanced' || (c[0] === 'disable' && c[1] === gl.CULL_FACE))
    .map(c => c[0] === 'disable' ? 'cull off' : c[0] === 'drawArraysInstanced' ? `line ${c[4]}` : 'surface');
  // The main pass: opaque panel, culling off, the opaque strip (segments, then joins), the translucent segment, the veil.
  const first = ops.indexOf('surface');
  assert.deepEqual(ops.slice(first, first + 6), ['surface', 'cull off', 'line 2', 'line 1', 'line 1', 'surface']);
  assert.equal(engine.stats.drawCalls, 2 + 3);

  const deleted = fake.named('deleteProgram').length;
  scene.destroy();
  assert.ok(!line.alive);
  assert.equal(fake.named('deleteProgram').length - deleted, 3, 'the line programs go with the scene');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 without EXT_color_buffer_float: line colours are written in the 8-bit target\'s compressed range', async () => {
  for (const float of [true, false]) {
    const { fake, engine } = await startGl(float ? ['EXT_color_buffer_float'] : []);
    const sources = fake.named('shaderSource').length;
    const scene = await engine.createScene(content(), { lines: true });
    const fragments = fake.named('shaderSource').slice(sources).map(c => c[2] as string).filter(s => s.includes('float band('));
    assert.equal(fragments.length, 3);
    for (const text of fragments) assert.equal(text.includes('color /= 1.0 + max(color.r, max(color.g, color.b));'), !float);
    scene.destroy();
    engine.destroy();
  }
});

// The diagnostic views of zorzajs/devtools: the arithmetic of their pictures, the frozen culling decisions, the BVH
// counters, and on both backends' fakes that opening a view ends, a recording frees what it made and detach leaves the
// engine as it was. The pictures themselves are checked on a GPU by examples/diagnostic-views-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bvhHeat, createDiagnostics, freezeCulling, inspectMemory } from '../../src/devtools/index.ts';
import { heatPixels } from '../../src/devtools/diag-panel.ts';
import { densityOf, motionOf } from '../../src/devtools/diagnostics.ts';
import { materialSamples } from '../../src/devtools/diag-types.ts';
import { createEngine, lookAt, type Engine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { material, mesh } from '../render/teardown-scene.ts';

const content = { meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})], statics: [] };

async function rig(backend: 'webgpu' | 'webgl2', run: (engine: Engine) => Promise<void>): Promise<void> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = fake ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl;
  const canvas = fake ? fake.canvas : new FakeCanvas(gl!, 64, 48).canvas;
  try {
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: m => assert.fail(m) });
    await run(engine);
    engine.destroy();
    assert.deepEqual(fake?.misuse ?? [], []);
  } finally {
    fake?.restore();
  }
}

test('density: points over three, averaged over each tile and clipped at the edges', () => {
  const points = new Float32Array(4 * 2);
  points[0] = 3;
  points[3] = 6;
  const { values, triangles } = densityOf(points, 4, 2, 2);
  assert.equal(triangles, 3);
  assert.deepEqual([...values], [0.25, 0.25, 0.5, 0.5, 0.25, 0.25, 0.5, 0.5]);
  assert.equal(densityOf(points, 4, 2, 3).triangles, 3);
});

test('motion: length in pixels, and history rejected for a reset, no previous position or one outside the frame', () => {
  // Two pixels: (3, -4), and a previous position left of the frame.
  const rgba = new Float32Array([0.3, -0.4, 0, 0, 5, 0, 0, 0]);
  const kept = motionOf(rgba, 2, 1, false);
  assert.ok(Math.abs(kept.values[0] - 0.5) < 1e-6);
  assert.deepEqual([...kept.rejected], [0, 1]);
  assert.deepEqual([...motionOf(rgba, 2, 1, true).rejected], [1, 1]);
  const invalid = motionOf(new Float32Array([1e8, 0, 0, 0]), 1, 1, false);
  assert.ok(Number.isNaN(invalid.values[0]));
  assert.deepEqual([...invalid.rejected], [1]);
});

test('the static estimate counts the material textures a variant declares', () => {
  const none = { MAP_BASE: 0, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0 };
  assert.equal(materialSamples(none), 0);
  assert.equal(materialSamples({ ...none, MAP_BASE: 1, MAP_EMISSIVE: 1 }), 2);
});

test('a heat picture: rejected pixels white, nothing to say transparent, the largest value red', () => {
  const { pixels, max } = heatPixels({ values: new Float32Array([0, 4, NaN, 2]), rejected: new Uint8Array([0, 0, 0, 1]) });
  assert.equal(max, 4);
  assert.deepEqual([...pixels.subarray(8, 12)], [0, 0, 0, 0]);
  assert.deepEqual([...pixels.subarray(12, 16)], [255, 255, 255, 255]);
  assert.ok(pixels[4] > pixels[6], 'red at the top');
  assert.ok(pixels[2] > pixels[0], 'blue at zero');
});

test('bvhHeat lays each ray counter out in ray order and refuses rays traced without counters', () => {
  // Three rays: visits, triangle tests, deepest stack, unused.
  const hits = { count: 3, stats: new Uint32Array([5, 2, 1, 0, 9, 4, 3, 0, 1, 0, 1, 0]) };
  const visits = bvhHeat(hits, 2);
  assert.deepEqual([visits.width, visits.height, visits.max, visits.mean], [2, 2, 9, 5]);
  assert.deepEqual([...visits.values], [5, 9, 1, NaN]);
  assert.deepEqual([...bvhHeat(hits, 3, 'triangles').values], [2, 4, 0]);
  assert.deepEqual([...bvhHeat(hits, 3, 'depth').values], [1, 3, 1]);
  assert.throws(() => bvhHeat({ count: 3, stats: null }, 2), /stats: true/);
  assert.throws(() => bvhHeat({ count: 4, stats: hits.stats }, 2), /do not cover/);
  assert.throws(() => bvhHeat(hits, 0), /width/);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: frozen culling names what rejected each bound and keeps it while the camera moves`, async () => {
    await rig(backend, async (engine) => {
      const scene = await engine.createScene(content, { dynamicCapacity: 8, lines: true, cutoff: { distance: { hideBeyond: 60, showWithin: 55 } } });
      for (const position of [[0, 0, 0], [0, 0, 40], [0, 0, -60], [40, 0, 0]] as const) scene.add('a', { position });
      const camera = engine.createCamera();
      assert.throws(() => freezeCulling(scene, camera), /draw a frame/);
      lookAt(camera, 0, 0, 20, 0, 0, 0);
      engine.frame(scene, camera, 16);
      const frozen = freezeCulling(scene, camera);
      assert.deepEqual(frozen.items.map(i => i.rejection?.reason ?? 'kept'), ['kept', 'behind', 'distance', 'right']);
      assert.equal(frozen.rejected.length, 3);
      assert.equal(frozen.items.length, 4);
      lookAt(camera, 0, 0, -200, 0, 0, 0);
      engine.frame(scene, camera, 32);
      assert.deepEqual(frozen.items.map(i => i.rejection?.reason ?? 'kept'), ['kept', 'behind', 'distance', 'right']);
      assert.throws(() => frozen.draw({ length: 0 }), /length/);
      frozen.draw()();
    });
  });

  test(`${backend}: opening every view ends, and detach puts the engine back`, async () => {
    await rig(backend, async (engine) => {
      const methods = () => [engine.frame, engine.frameViews, engine.start, engine.cut, engine.destroy];
      const before = methods();
      const diagnostics = createDiagnostics(engine);
      assert.throws(() => createDiagnostics(engine), /already attached/);
      const scene = await engine.createScene(content), camera = engine.createCamera();
      lookAt(camera, 0, 0, 20, 0, 0, 0);
      scene.add('a');
      engine.frame(scene, camera, 16);
      // A view's own pipeline must not be taken for one of the engine's, which would never end.
      for (const kind of ['overdraw', 'triangleDensity', 'lightCount', 'shaderComplexity', 'mipLevel', 'motion'] as const) {
        const view = await diagnostics.open(kind, { hidden: false });
        view.close();
        view.close();
        assert.throws(() => view.capture(() => {}), /closed/);
      }
      await assert.rejects(diagnostics.open('heat' as never), /unknown diagnostic/);
      await assert.rejects(diagnostics.open('overdraw', { tile: 0 }), /tile/);
      diagnostics.detach();
      diagnostics.detach();
      assert.deepEqual(methods(), before);
      await assert.rejects(diagnostics.open('overdraw'), /detached/);
    });
  });
}

test('WebGPU: a recording lists its targets in the ledger and frees them', async () => {
  const inspector = inspectMemory();
  try {
    await rig('webgpu', async (engine) => {
      const diagnostics = createDiagnostics(engine);
      const scene = await engine.createScene(content), camera = engine.createCamera();
      lookAt(camera, 0, 0, 20, 0, 0, 0);
      scene.add('a');
      engine.frame(scene, camera, 16);
      const view = await diagnostics.open('overdraw', { hidden: false });
      const held = () => inspector.snapshot().resources.filter(r => r.label.startsWith('diagnostic'));
      const images = view.capture(() => engine.frame(scene, camera, 32));
      assert.equal(held().length, 3, held().map(r => r.label).join());
      assert.equal((await images).length, 1);
      assert.deepEqual(held(), []);
      assert.throws(() => view.capture(() => {}), /no frame was drawn/);
      diagnostics.detach();
    });
  } finally {
    inspector.stop();
  }
});

test('WebGPU: a view that tests depth draws with the depth bias of the material', async () => {
  const fake = installFakeWebGpu();
  const made: GPURenderPipelineDescriptor[] = [];
  try {
    // Every descriptor the device is asked for, the views' own with the engine's.
    const adapterOf = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = async (options) => {
      const adapter = (await adapterOf(options))!, deviceOf = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (descriptor) => {
        const device = await deviceOf(descriptor), create = device.createRenderPipelineAsync.bind(device);
        device.createRenderPipelineAsync = (wanted) => { made.push(wanted); return create(wanted); };
        return device;
      };
      return adapter;
    };
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60, onError: (m) => assert.fail(m) });
    const diagnostics = createDiagnostics(engine);
    const scene = await engine.createScene({ ...content, materials: [material('decal', { depthBias: { constant: -4, slope: -1 } })] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 20, 0, 0, 0);
    scene.add('a');
    engine.frame(scene, camera, 16);
    for (const kind of ['overdraw', 'shaderComplexity', 'lightCount', 'mipLevel'] as const) {
      made.length = 0;
      const view = await diagnostics.open(kind, { hidden: false });
      const biased = made.filter((d) => d.label!.startsWith(`diagnostic ${kind} forward.`)).map((d) => [d.depthStencil!.depthBias ?? 0, d.depthStencil!.depthBiasSlopeScale ?? 0]);
      assert.ok(biased.some(([constant, slope]) => constant === -4 && slope === -1), `${kind}: ${JSON.stringify(biased)}`);
      view.close();
    }
    diagnostics.detach();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

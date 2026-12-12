import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = {
  meshes: [triangle],
  textures: [{ usage: 'baseColor' as const, image: { width: 2, height: 2, data: new Uint8Array(16) } }],
  materials: [{ name: 'textured', baseColorTexture: 0 }],
  statics: [{ mesh: 0 }],
  lights: [{ kind: 'point' as const, position: [0, 3, 0] as const, range: 10, castShadows: true }],
};
const particles: SceneOptions = { particles: [{ name: 'dust', capacity: 8, maxEmitters: 2, rate: 10, life: 1, size: 0.2 }] };

function glRig() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
  return { fake, canvas: new FakeCanvas(fake.gl, 64, 48).canvas };
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: destroying an engine at successive scene-load yields leaves no resources`, async () => {
    // Warm lazy modules so their promises resolve in microtasks during the sweep.
    for (const [options, taa] of [[{}, false], [{ lines: true }, true], [particles, false]] as const) {
      let interrupted = 0;
      for (let k = -1; k < 100; k++) {
        const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
        const gl = gpu === null ? glRig() : null;
        const fake = gpu ?? gl!.fake;
        const messages: string[] = [];
        const engine = await createEngine(gpu?.canvas ?? gl!.canvas, { backend, tier: 'high', onError: m => messages.push(m) });
        try {
          engine.post.taa = taa;
          const load = engine.createScene(content, options);
          if (k === -1) { await load; continue; }
          const outcome = load.then(() => null, (e: unknown) => e);
          for (let i = 0; i < k; i++) await Promise.resolve();
          engine.destroy();
          const error = await outcome;
          const where = `${Object.keys(options).join(',') || 'plain'} at turn ${k}`;
          assert.deepEqual([...fake.live].map(x => x.kind), [], where);
          assert.deepEqual(fake.misuse, [], where);
          assert.deepEqual(messages, [], where);
          assert.equal(engine.stats.bufferBytes + engine.stats.textureBytes + engine.stats.targetBytes, 0, where);
          if (error === null) break;
          assert.ok(error instanceof EngineError && /engine was destroyed/.test(error.message), where);
          interrupted++;
        } finally {
          engine.destroy();
          gpu?.restore();
        }
      }
      assert.ok(interrupted > 0 && interrupted < 100);
    }
  });
}

test('WebGL 2: destruction stops a scene compilation without waiting for driver completion', async t => {
  const { fake, canvas } = glRig();
  const engine = await createEngine(canvas, { backend: 'webgl2' });
  t.after(() => engine.destroy());
  const get = fake.gl.getProgramParameter.bind(fake.gl);
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let complete = false;
  fake.gl.getProgramParameter = (program, name) => {
    if (name !== 0x91b1) return get(program, name);
    started();
    return complete;
  };
  const load = engine.createScene(content, { lines: true });
  const result = assert.rejects(load, /engine was destroyed/);
  await ready;
  engine.destroy();
  // Fall back to a normal driver completion so a broken implementation can finish the test.
  const fallback = setTimeout(() => { complete = true; }, 25);
  try {
    await result;
    assert.equal(complete, false);
    assert.deepEqual([...fake.live], []);
    assert.deepEqual(fake.misuse, []);
  } finally { clearTimeout(fallback); }
});

test('WebGL 2: a volume validation error after building the scene frees its shadows and lines', async t => {
  const { fake, canvas } = glRig();
  const engine = await createEngine(canvas, { backend: 'webgl2', tier: 'high' });
  t.after(() => engine.destroy());
  await assert.rejects(engine.createScene(content, {
    lines: true,
    volumes: [{ size: { width: 0, height: 8, depth: 8 }, halfSize: [1, 1, 1], position: [0, 0, 0], medium: { scattering: [1, 1, 1], extinction: 1 } }],
  }), EngineError);
  engine.destroy();
  assert.deepEqual([...fake.live].map(o => o.kind), []);
});

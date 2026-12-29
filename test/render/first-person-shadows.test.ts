// A first-person layer with shadows of its own, on a fake WebGPU device: what is drawn and written each frame, what it
// takes of GPU memory and gives back. The picture is examples/first-person-check.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine } from '../../src/index.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { moveShadow } from '../../src/scene/shadow-slots.ts';
import { LIGHT_FLOATS, L_INFO } from '../../src/render/lights.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { until } from '../support/until.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = (name: string) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });

interface Frame {
  /** The labels of the frame's passes, with the indexed draws of each. */
  readonly passes: string[];
  /** Each light record's info.z as the layer's copy was last written. */
  records: number[];
}

/** `early` sees the device before the engine does: its first pipelines are made while the engine starts. */
async function rig(early?: (device: GPUDevice) => void, onError?: (message: string) => void) {
  const fake = installFakeWebGpu();
  if (early !== undefined) {
    const gpu = navigator.gpu, ask = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (options) => {
      const adapter = (await ask(options))!, want = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (descriptor) => { const device = await want(descriptor); early(device); return device; };
      return adapter;
    };
  }
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60, onError });
  const device = fake.device() as unknown as GPUDevice, create = device.createCommandEncoder.bind(device);
  const seen: Frame = { passes: [], records: [] };
  device.createCommandEncoder = (...args) => {
    const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder), compute = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (d) => { seen.passes.push(d!.label!); return compute(d); };
    encoder.beginRenderPass = (d) => {
      const pass = render(d), at = seen.passes.push(d.label!) - 1, indexed = pass.drawIndexed.bind(pass);
      let draws = 0;
      pass.drawIndexed = (...a) => { seen.passes[at] = `${d.label} ×${++draws}`; indexed(...a); };
      return pass;
    };
    return encoder;
  };
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer | ArrayBufferView) => {
    if (buffer.label === 'first person light records') {
      const words = new Uint32Array((data as Float32Array).buffer);
      seen.records = Array.from({ length: words.length / LIGHT_FLOATS }, (_, i) => words[i * LIGHT_FLOATS + L_INFO + 2]);
    }
    (write as (...a: unknown[]) => void)(buffer, offset, data);
  }) as GPUQueue['writeBuffer'];
  return { fake, engine, seen, close: () => { engine.destroy(); fake.restore(); } };
}

/** A sun and two lamps over a hand before the camera; the first lamp casts into the world. */
async function populate(engine: Engine, options: { stretch?: true } = {}) {
  const scene = await engine.createScene({
    meshes: [triangle('wall'), triangle('hand')], materials: [{}],
    statics: [{ mesh: 0, position: [0, 0, -5] as [number, number, number] }],
    lights: [
      { name: 'sun', kind: 'directional', direction: [0.3, -1, -0.2], castShadows: true },
      { name: 'near', kind: 'spot', position: [0, 2, 0], direction: [0, -1, -0.3], range: 8, innerAngle: 0.5, outerAngle: 0.9, intensity: 4, castShadows: true },
      { name: 'far', kind: 'spot', position: [1, 2, 0], direction: [0, -1, -0.3], range: 8, innerAngle: 0.5, outerAngle: 0.9, intensity: 2 },
    ],
  }, options);
  const hand = scene.add('hand', { visibility: 2, castShadows: false });
  hand.position.set(0, -0.2, -0.6);
  hand.scale = 0.2;
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  return { scene, hand, camera };
}

let time = 0;

test('the layer\'s maps take its casters, castShadows off included, and the world\'s share follows', async () => {
  const r = await rig();
  try {
    const { scene, camera } = await populate(r.engine);
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    const frame = (): string[] => {
      r.seen.passes.length = 0;
      r.engine.frame(scene, camera, (time += 16));
      return r.seen.passes.filter((p) => p.startsWith('first person'));
    };
    frame();
    // The sun's map and the one lamp the engine takes, the one with castShadows; then the world's share.
    assert.deepEqual(frame(), [
      'first person shadow map ×1', 'first person shadow map ×1', 'first person world shadow', 'first person ×1',
    ]);
    assert.deepEqual(r.seen.records.slice(0, 3), [1, 2, 0]);
    // Named: the second lamp too, which casts nothing into the world.
    layer.shadowLights = [scene.lights.far, scene.lights.near];
    frame();
    assert.equal(frame().filter((p) => p.startsWith('first person shadow map')).length, 3);
    // The lamp that had a map keeps it, so nothing jumps; the newly named one takes the other, its views from 7.
    assert.equal(r.seen.records[1] & 255, 2);
    assert.equal(r.seen.records[2] & 255, 8);
    assert.equal(r.engine.stats.lateCompiles, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('a named lamp whose world views move away keeps its layer map, and one that receives views while named', async () => {
  const r = await rig();
  try {
    const { scene, camera } = await populate(r.engine);
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    const { near: from, far: to } = scene.lights;
    const world = (i: number): number => scene.internal.lights.u32[i * LIGHT_FLOATS + L_INFO + 2];
    layer.shadowLights = [from];
    const frames = (): void => { for (let i = 0; i < 3; i++) r.engine.frame(scene, camera, (time += 16)); };
    frames();
    assert.ok(world(1) !== 0 && world(2) === 0);
    const mine = r.seen.records[1];
    moveShadow(scene, from, to);
    frames();
    // The world's record of the named lamp has no view, so its world share is 1; the layer's still names the layer's map.
    assert.equal(world(1), 0);
    assert.equal(r.seen.records[1], mine);
    layer.shadowLights = [to];
    frames();
    moveShadow(scene, to, from);
    moveShadow(scene, from, to);
    frames();
    assert.ok(world(2) !== 0, 'views received while named');
    assert.ok(r.seen.records[2] !== 0, 'the layer\'s own map');
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('the maps are the scene\'s: one set for two layers, gone with the last, and nothing without the option', async () => {
  const r = await rig();
  try {
    const { scene, camera } = await populate(r.engine);
    const memory = (): number[] => [r.engine.stats.bufferBytes, r.engine.stats.textureBytes, r.engine.stats.targetBytes];
    const frame = (): void => { r.engine.frame(scene, camera, (time += 16)); };
    frame();
    const plain = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8 });
    frame();
    assert.equal(r.seen.passes.filter((p) => /shadow map|world shadow/.test(p) && p.startsWith('first person')).length, 0);
    assert.throws(() => { plain.shadowLights = []; }, /needs a layer made with shadows/);
    plain.remove();
    frame();
    const before = memory();
    const one = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: { size: 256, lights: 1 } });
    frame();
    const held = memory();
    const two = await createFirstPersonLayer(scene, { visibility: 4, fovY: 0.8, shadows: { size: 256, lights: 1 } });
    frame();
    assert.deepEqual(memory(), held, 'a second layer takes no memory of the GPU');
    one.remove();
    two.remove();
    frame();
    assert.deepEqual(memory(), before);
    await assert.rejects(createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: { lights: 9 } }), /shadows\.lights/);
    // A refused layer leaves its bits free.
    (await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} })).remove();
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('on tier low, with no world maps, a layer with shadows draws without an error', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60, tier: 'low' });
  try {
    const { scene, camera } = await populate(engine);
    await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    for (let i = 0; i < 3; i++) engine.frame(scene, camera, (time += 16));
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

test('two layers with maps of different sizes and numbers share one atlas, and either can go', async () => {
  const r = await rig();
  try {
    const { scene, camera } = await populate(r.engine);
    const other = scene.add('hand', { visibility: 4 });
    other.position.set(0.1, -0.2, -0.6);
    other.scale = 0.2;
    camera.mask = 1 | 2;
    const small = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: { size: 256, lights: 1 } });
    const large = await createFirstPersonLayer(scene, { visibility: 4, fovY: 0.8, shadows: { size: 512, lights: 2 } });
    const maps = (mask: number): number => {
      camera.mask = mask;
      r.engine.frame(scene, camera, (time += 16));
      r.seen.passes.length = 0;
      r.engine.frame(scene, camera, (time += 16));
      return r.seen.passes.filter((p) => p.startsWith('first person shadow map')).length;
    };
    assert.equal(maps(1 | 2), 2, 'the sun and one lamp');
    assert.equal(maps(1 | 4), 2, 'the sun and the one lamp that asks for shadows');
    large.remove();
    assert.equal(maps(1 | 2), 2);
    small.remove();
    assert.equal(maps(1 | 2), 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

test('a stretched instance that comes into the layer after the load casts without a compile in a frame', async () => {
  const r = await rig();
  try {
    const { scene, camera } = await populate(r.engine, { stretch: true });
    await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    r.engine.frame(scene, camera, (time += 16));
    const wide = scene.add('hand', { visibility: 2 });
    wide.position.set(0, -0.1, -0.6);
    wide.scale.set(0.4, 0.2, 0.2);
    for (let i = 0; i < 6; i++) {
      r.engine.frame(scene, camera, (time += 16));
      await new Promise((next) => setTimeout(next));
    }
    assert.equal(r.engine.stats.lateCompiles, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally { r.close(); }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a scene destroyed while a layer with shadows loads keeps no GPU memory`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60 });
    try {
      const memory = (): number[] => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
      const cycle = async (layer: boolean): Promise<number[]> => {
        const { scene, camera } = await populate(engine);
        engine.frame(scene, camera, (time += 16));
        const made = layer ? createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} }) : null;
        scene.destroy();
        if (made !== null) await assert.rejects(made, /destroyed/);
        return memory();
      };
      await cycle(false);
      const without = await cycle(false);
      assert.deepEqual(await cycle(true), without);
    } finally { engine.destroy(); fake?.restore(); }
  });
}

test('webgl2: the last layer with shadows gives back what they took', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    const { scene, camera } = await populate(engine);
    const memory = (): number[] => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
    const frame = (): void => { engine.frame(scene, camera, (time += 16)); };
    frame();
    // The first layer also leaves what every layer of the scene's backend keeps, so it is made once before.
    (await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8 })).remove();
    frame();
    const before = memory();
    const one = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: { size: 256 } });
    frame();
    assert.ok(memory()[2] > before[2], 'the maps');
    one.remove();
    frame();
    assert.deepEqual(memory(), before);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(gl.misuse, []);
  } finally { engine.destroy(); }
});

test('webgpu: a layer with shadows lives through a lost device', async () => {
  const fake = installFakeWebGpu({ lostDeviceNoOps: true });
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    const { scene, camera } = await populate(engine);
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    engine.frame(scene, camera, (time += 16));
    fake.device()!.destroy();
    await new Promise((next) => setTimeout(next));
    assert.doesNotThrow(() => { engine.frame(scene, camera, (time += 16)); layer.remove(); scene.destroy(); });
  } finally { engine.destroy(); fake.restore(); }
});

test('webgl2: a layer with shadows lives through a lost context, and one asked for then is refused', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] }), canvas = new FakeCanvas(gl.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  try {
    const { scene, camera } = await populate(engine);
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    engine.frame(scene, camera, (time += 16));
    gl.lost = true;
    canvas.dispatchEvent(new Event('webglcontextlost'));
    assert.doesNotThrow(() => { engine.frame(scene, camera, (time += 16)); layer.remove(); });
    await assert.rejects(createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} }));
    assert.doesNotThrow(() => scene.destroy());
  } finally { engine.destroy(); }
});

test('a scene with no light that casts gets pipelines that read the layer\'s maps', async () => {
  const code = new WeakMap<object, string>(), texts = new WeakMap<object, string>();
  const r = await rig((device) => {
    const shader = device.createShaderModule.bind(device), make = device.createRenderPipelineAsync.bind(device);
    device.createShaderModule = (d) => { const module = shader(d); code.set(module, d.code); return module; };
    device.createRenderPipelineAsync = async (d) => {
      const pipeline = await make(d);
      if (d.fragment !== undefined) texts.set(pipeline, code.get(d.fragment.module) ?? '');
      return pipeline;
    };
  });
  try {
    const device = r.fake.device() as unknown as GPUDevice;
    const drawn: string[] = [], encoders = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = encoders(...args), render = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (d) => {
        const pass = render(d);
        if (d.label === 'first person') {
          const set = pass.setPipeline.bind(pass);
          pass.setPipeline = (p) => { drawn.push(texts.get(p) ?? ''); set(p); };
        }
        return pass;
      };
      return encoder;
    };
    const scene = await r.engine.createScene({
      meshes: [triangle('wall'), triangle('hand')], materials: [{}],
      statics: [{ mesh: 0, position: [0, 0, -5] as [number, number, number] }],
      lights: [{ name: 'torch', kind: 'point', position: [0, 2, 0], range: 8, intensity: 4 }],
    });
    scene.add('hand', { visibility: 2 }).position.set(0, -0.2, -0.6);
    const camera = r.engine.createCamera();
    lookAt(camera, 0, 0, 0, 0, 0, -1);
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    layer.shadowLights = [scene.lights.torch];
    r.engine.frame(scene, camera, (time += 16));
    assert.ok(drawn.length > 0);
    for (const text of drawn) assert.match(text, /if \(light\.info\.z != 0u\) \{/);
    assert.equal(r.engine.stats.lateCompiles, 0);
  } finally { r.close(); }
});

async function rejectedCaster(backend: 'webgpu' | 'webgl2') {
  const errors: string[] = [];
  const onError = (message: string): void => { errors.push(message); };
  if (backend === 'webgl2') {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] }), gl = fake.gl;
    const engine = await createEngine(new FakeCanvas(gl, 64, 48).canvas, { backend, fixedDt: 1 / 60, onError });
    const rejected = new WeakSet<WebGLShader>();
    gl.shaderSource = (shader, source) => {
      if (source.includes('shadowViewProj') && source.includes('hook bent')) rejected.add(shader);
    };
    gl.getShaderParameter = (shader) => !rejected.has(shader);
    gl.getShaderInfoLog = () => 'bad caster';
    const draws = (): number => fake.named('uniformMatrix4fv').filter(([, u]) => (u as { uniform: string }).uniform === 'shadowViewProj').length;
    return { engine, fake, errors, draws, clear: () => { fake.calls.length = 0; }, close: () => engine.destroy() };
  }
  const r = await rig((device) => {
    const make = device.createRenderPipelineAsync.bind(device);
    device.createRenderPipelineAsync = async (d) => {
      if (d.label === 'shadow.depth.static.opaque.hook-bent') throw new Error('bad caster');
      return make(d);
    };
  }, onError);
  const draws = (): number => r.seen.passes.filter((p) => p === 'first person shadow map ×1').length;
  return { ...r, errors, draws, clear: () => { r.seen.passes.length = 0; } };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a rejected depth pipeline leaves a later edit free to cast into the layer`, async () => {
    const r = await rejectedCaster(backend);
    try {
      // Nothing casts into the world, so the layer alone asks for the hooks' depth pipelines.
      const hooks = ['bent', 'lifted'].map((name, i) => ({
        name, castShadows: true, maxDisplacement: 0.02,
        wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.0${i + 1}, 0.0), v.normal, v.tangent); }`,
      }));
      const scene = await r.engine.createScene({
        meshes: [triangle('hand')], materials: [{}],
        lights: [{ name: 'lamp', kind: 'point', position: [0, 2, 0], range: 8, intensity: 4 }],
      }, { editable: true, hooks });
      const camera = r.engine.createCamera();
      lookAt(camera, 0, 0, 0, 0, 0, -1);
      const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
      layer.shadowLights = [scene.lights.lamp];
      const frame = (): void => {
        r.clear();
        r.engine.frame(scene, camera, (time += 16));
      };
      const add = async (hook: string): Promise<void> => {
        const edit = scene.edit(), material = edit.addMaterials([{ hook }]);
        const done = edit.commit();
        done.catch(() => {});
        assert.ok(await until(() => edit.state === 'published' || edit.state === 'failed', frame));
        await done;
        scene.add('hand', { visibility: 2, materials: [material], position: [0, -0.2, -0.6] });
        frame();
        await new Promise((resume) => setImmediate(resume));
        frame();
      };
      await add('bent');
      assert.match(r.errors[0] ?? '', /bad caster/);
      assert.equal(r.draws(), 0);
      await add('lifted');
      assert.equal(r.draws(), 1);
      assert.equal(r.engine.stats.lateCompiles, 0);
      assert.deepEqual(r.fake.misuse, []);
    } finally { r.close(); }
  });
}

test('the last layer with shadows may go at any moment of the next one\'s making', async () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    for (let ticks = 0; ticks < 40; ticks++) {
      const fake = backend === 'webgpu' ? installFakeWebGpu() : null, gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
      const engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, fixedDt: 1 / 60 });
      try {
        const { scene, camera } = await populate(engine);
        scene.add('hand', { visibility: 4 }).position.set(0.2, -0.2, -0.6);
        const one = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
        const making = createFirstPersonLayer(scene, { visibility: 4, fovY: 0.8, shadows: {} });
        for (let t = 0; t < ticks; t++) await null;
        one.remove();
        const two = await making;
        camera.mask = 1 | 4;
        for (let i = 0; i < 2; i++) engine.frame(scene, camera, (time += 16));
        two.remove();
        engine.frame(scene, camera, (time += 16));
        assert.deepEqual((fake?.misuse ?? gl!.misuse).slice(0, 2), [], `${backend}, after ${ticks} microtasks`);
      } finally { engine.destroy(); fake?.restore(); }
    }
  }
});

test('on tier low the maps\' size takes no memory, on either backend', async () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null, gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'low', fixedDt: 1 / 60 });
    try {
      const { scene, camera } = await populate(engine);
      const taken = async (size: number): Promise<number> => {
        const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: { size } });
        engine.frame(scene, camera, (time += 16));
        const bytes = engine.stats.textureBytes + engine.stats.targetBytes;
        layer.remove();
        return bytes;
      };
      assert.equal(await taken(1024), await taken(64), backend);
      assert.deepEqual((fake?.misuse ?? gl!.misuse).slice(0, 2), [], backend);
    } finally { engine.destroy(); fake?.restore(); }
  }
});

test('shadowPoint and shadowLights refuse what they cannot be, naming it', async () => {
  const r = await rig();
  try {
    const { scene, camera } = await populate(r.engine);
    const layer = await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8, shadows: {} });
    for (const [bad, named] of [[[], '[]'], [[Number.NaN, 0, 0], '[NaN, 0, 0]'], [[0, 0], '[0, 0]']] as const) {
      assert.throws(() => { layer.shadowPoint = bad; }, (error: Error) => error.message.includes(`not ${named}`));
    }
    assert.throws(() => { layer.shadowLights = [undefined as never]; }, /shadowLights\[0\] is undefined/);
    assert.throws(() => { layer.shadowLights = 'sun' as never; }, /not sun/);
    layer.shadowPoint = [0, 0, -1];
    layer.shadowLights = [null, scene.lights.near];
    r.engine.frame(scene, camera, (time += 16));
  } finally { r.close(); }
});

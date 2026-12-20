// Exercise both renderer paths including real camera state and lazy post resources on the fake devices.
// examples/flight-check/?native=1 probes resolved pixels on hardware.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { TAA_INVALID_VELOCITY, TAA_JITTER_LENGTH, TAA_PANEL, TP_PREV } from '../../src/render/taa-math.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

function content(): SceneContent {
  return {
    textures: [{ usage: 'color', target: { width: 65, height: 33 } }],
    meshes: [buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
    materials: [{ unlit: true }, { unlit: true, colorTexture: 0 }],
  };
}

test('only a native WebGPU texture view uses the filtered copy, including at a target offset', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60 });
  try {
    const device = fake.device() as unknown as GPUDevice;
    const recorded: string[] = [];
    const weights: number[] = [];
    const write = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
      if (buffer.label === 'taa params') weights.push(new Float32Array(data as ArrayBuffer, dataOffset ?? 0)[TP_PREV + 2]!);
      write(buffer, offset, data, dataOffset, size);
    };
    const createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = createEncoder(...args);
      const begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (desc) => {
        const pass = begin(desc);
        if (desc.label === 'taa copy') {
          const set = pass.setPipeline.bind(pass);
          pass.setPipeline = (pipeline) => { recorded.push(pipeline.label); set(pipeline); };
        }
        return pass;
      };
      return encoder;
    };
    const scene = await engine.createScene(content());
    scene.add(0, { visibility: 1 });
    scene.add(0, { visibility: 2, materials: [1] });
    const camera = engine.createCamera(), portal = engine.createCamera();
    const views = await engine.prepareViews(scene, [
      { camera: portal, destination: 0, mask: 1, rect: { x: 7, y: 3, width: 25, height: 23 }, temporalScale: 1 },
      { camera: portal, destination: 0, mask: 1, rect: { x: 32, y: 3, width: 25, height: 23 }, temporalScale: 0.75 },
      { camera, mask: 2, temporalScale: 1 },
    ]);
    engine.frameViews(scene, views, 16);
    engine.frameViews(scene, views, 32);
    assert.equal(recorded.length, 6);
    assert.match(recorded[0], /^post\.taa\.copy\.[^.]+\.view$/);
    const ordinary = recorded[0]!.replace(/\.view$/, '');
    assert.deepEqual(recorded, [recorded[0], ordinary, ordinary, recorded[0], ordinary, ordinary]);
    assert.deepEqual(weights, [0.2, 0.1, 0.1, 0.2, 0.1, 0.1].map(Math.fround));
    assert.deepEqual([views.temporal(0)!.renderWidth, views.temporal(1)!.renderWidth], [25, 19]);
    assert.equal(views.temporal(0)!.historyFrames, 1);
    const customWeights = [[0.0001, 0.0002249718785151856], [0.01, 1 / 45], [1, 1]] as const;
    for (const [index, [custom, target]] of customWeights.entries()) {
      engine.post.taaBlend = custom;
      weights.length = 0;
      engine.frameViews(scene, views, 48 + index * 16);
      assert.deepEqual(weights, [target, custom, custom].map(Math.fround));
      assert.equal(views.temporal(0)!.historyFrames, index + 2);
    }
    assert.equal(engine.stats.lateCompiles, 0);
    views.release();
    scene.destroy();
  } finally { engine.destroy(); fake.restore(); }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ' only a settled native view marks panels, even across a shared program and a cut', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!, 64, 48).canvas, { backend, tier: 'medium' });
    try {
      assert.ok(TAA_PANEL > TAA_INVALID_VELOCITY);
      let marked = false, draws = 0;
      if (gl) {
        const uniform = gl.uniform1i.bind(gl), draw = gl.drawElementsInstanced.bind(gl);
        gl.uniform1i = (loc, value) => {
          if ((loc as { uniform?: string } | null)?.uniform === 'panel') marked = !!value;
          uniform(loc, value);
        };
        // The last draw of the velocity pass uses the program's current flag.
        gl.drawElementsInstanced = (...args) => { draws++; draw(...args); };
      } else {
        const device = gpu!.device() as unknown as GPUDevice;
        const create = device.createCommandEncoder.bind(device);
        device.createCommandEncoder = (...args) => {
          const encoder = create(...args), begin = encoder.beginRenderPass.bind(encoder);
          encoder.beginRenderPass = desc => {
            const pass = begin(desc);
            if (desc.label === 'taa movers') {
              const pipeline = pass.setPipeline.bind(pass), draw = pass.drawIndexed.bind(pass);
              pass.setPipeline = p => { marked = p.label.endsWith('.panel'); pipeline(p); };
              pass.drawIndexed = (...a) => { draws++; draw(...a); };
            }
            return pass;
          };
          return encoder;
        };
      }
      const base = content();
      const scene = await engine.createScene({ ...base, textures: [...base.textures!, { usage: 'color', target: { width: 64, height: 48 } }] });
      scene.add(0, { visibility: 1 });
      const panel = scene.add(0, { visibility: 2, materials: [1] });
      const camera = engine.createCamera(), portal = engine.createCamera();
      const prepare = (temporalScale: number) => engine.prepareViews(scene, [
        { camera: portal, mask: 1, destination: 0, temporalScale: 1 },
        { camera, mask: 2, destination: 1, temporalScale },
      ]);
      const native = await prepare(1), small = await prepare(0.5);
      let frame = 0;
      const run = (views: typeof native, enabled: boolean) => {
        for (let i = 0; i <= 2 * TAA_JITTER_LENGTH; i++) {
          draws = 0;
          engine.frameViews(scene, views, frame++ * 16);
          assert.ok(draws > 0);
          assert.equal(marked, enabled && i === 2 * TAA_JITTER_LENGTH, 'history age ' + i);
        }
      };
      run(native, true);
      run(small, false);
      run(native, true);
      native.cut(1);
      run(native, true);
      panel.material = 0;
      engine.frameViews(scene, native, frame * 16);
      assert.equal(marked, false, 'ordinary material restores ordinary motion');
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
    } finally { engine.destroy(); gpu?.restore(); }
  });

  test(backend + ' temporal views isolate resets, raster sizes and single-camera stats', async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      const scene = await engine.createScene(content());
      const camera = engine.createCamera(), portal = engine.createCamera();
      const mover = scene.add(0, { visibility: 1 });
      scene.add(0, { visibility: 2, materials: [1] });
      const parked = engine.stats.taa;
      const bytes = () => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
      const ordinary = await engine.prepareViews(scene, [{ camera, mask: 1 }]);
      engine.frameViews(scene, ordinary, 0);
      assert.equal(ordinary.temporal(0), null);
      const baseline = bytes();
      for (const temporalScale of [NaN, Infinity, 0, 0.499, 1.01]) {
        await assert.rejects(engine.prepareViews(scene, [{ camera, destination: 0, mask: 1, temporalScale }]), /temporalScale/);
      }
      await assert.rejects(engine.prepareViews(scene, [{ camera, temporalScale: 0.5 }]), /temporalScale/);
      assert.deepEqual(bytes(), baseline);

      const views = await engine.prepareViews(scene, [
        { camera: portal, destination: 0, mask: 1, temporalScale: 0.5 },
        { camera, mask: 2, temporalScale: 1 },
      ]);
      assert.throws(() => views.temporal(2), /out of range/);
      const source = views.temporal(0)!, front = views.temporal(1)!;
      const age = () => [source.historyFrames, front.historyFrames];
      engine.frameViews(scene, views, 16);
      assert.deepEqual(age(), [0, 0]);
      assert.deepEqual([source.renderWidth, source.renderHeight], [33, 17]);
      assert.deepEqual([front.renderWidth, front.renderHeight], [canvas.width, canvas.height]);
      assert.ok(source.jitterY && front.jitterY);
      const warm = bytes();
      mover.position.set(0.2, 0, 0);
      engine.frameViews(scene, views, 32);
      assert.deepEqual(age(), [1, 1]);
      views.cut(0);
      engine.frameViews(scene, views, 48);
      assert.deepEqual(age(), [0, 2]);
      assert.notEqual(source.jitterX, front.jitterX);
      assert.deepEqual(bytes(), warm);
      assert.equal(engine.stats.taa, parked);
      assert.equal(parked.historyFrames, 0);

      engine.resize(80, 52, 1);
      engine.frameViews(scene, views, 64);
      assert.deepEqual(age(), [1, 0]);
      assert.deepEqual([front.renderWidth, front.renderHeight], [80, 52]);
      engine.frameViews(scene, views, 80);
      assert.deepEqual(age(), [2, 1]);
      // Alternate lists. Previous transforms have advanced without these two cameras.
      engine.frameViews(scene, ordinary, 96);
      engine.frameViews(scene, views, 112);
      assert.deepEqual(age(), [0, 0]);
      portal.fovY *= 0.8;
      engine.frameViews(scene, views, 120);
      assert.deepEqual(age(), [0, 1]);
      views.release(); views.release();
      const after = bytes();
      for (const temporalScale of [0.5, 0.75, 1]) {
        const again = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1, temporalScale }]);
        engine.frameViews(scene, again, 128 + 16 * temporalScale);
        assert.equal(again.temporal(0)!.renderWidth, Math.round(65 * temporalScale));
        again.release();
        assert.deepEqual(bytes(), after);
      }
      assert.equal(engine.stats.gpuErrors, 0);
      assert.equal(engine.stats.lateCompiles, 0);
      scene.destroy();
      assert.equal(ordinary.released, true);
    } finally {
      engine.destroy(); fake?.restore();
    }
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ' a half-scale view cycles 32 jitter phases and a native view keeps 8', async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      const scene = await engine.createScene({ ...content(), textures: [{ usage: 'color', target: { width: 64, height: 32 } }] });
      scene.add(0, { visibility: 1 });
      scene.add(0, { visibility: 2, materials: [1] });
      const views = await engine.prepareViews(scene, [
        { camera: engine.createCamera(), destination: 0, mask: 1, temporalScale: 0.5 },
        { camera: engine.createCamera(), mask: 2, temporalScale: 1 },
      ]);
      const half = views.temporal(0)!, native = views.temporal(1)!;
      const a: string[] = [], b: string[] = [];
      for (let i = 0; i < 40; i++) {
        engine.frameViews(scene, views, 16 * (i + 1));
        assert.deepEqual([half.historyFrames, native.historyFrames], [i, i]);
        a.push(`${half.jitterX} ${half.jitterY}`); b.push(`${native.jitterX} ${native.jitterY}`);
      }
      assert.deepEqual([half.renderWidth, native.renderWidth], [32, canvas.width]);
      // 64 output pixels from 32: ceil(8 × 2²) phases, all different, then the cycle again.
      assert.equal(new Set(a.slice(0, 32)).size, 32);
      assert.deepEqual(a.slice(32), a.slice(0, 8));
      assert.equal(new Set(b).size, 8);
      assert.deepEqual(b.slice(8, 16), b.slice(0, 8));
      assert.deepEqual(b.slice(0, 8), a.slice(0, 8));
      views.release();
      scene.destroy();
    } finally {
      engine.destroy(); fake?.restore();
    }
  });
}

// The fake WebGPU keeps no texture usage, so this records it and checks every copy into the previous depth: a browser
// refuses a copy from a texture made without COPY_SRC. Display-space fog gives the scene another colour format than the
// renderer's, the case where a view's frame drew into targets other than the ones it prepared.
for (const tier of ['low', 'medium', 'high'] as const) {
  test(tier + ' a temporal canvas view of a display-fog scene copies its depth from a texture made with COPY_SRC', async () => {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier, fixedDt: 1 / 60 });
    try {
      type Texture = { label: string };
      const device = fake.device() as unknown as {
        createTexture(d: { usage: number }): Texture;
        createCommandEncoder(d?: unknown): { copyTextureToTexture(a: { texture: Texture }, b: { texture: Texture }, size: unknown): void };
      };
      const usage = new WeakMap<object, number>();
      const createTexture = device.createTexture.bind(device);
      device.createTexture = (d) => { const t = createTexture(d); usage.set(t, d.usage); return t; };
      const copies: { from: string; usage: number }[] = [];
      const createCommandEncoder = device.createCommandEncoder.bind(device);
      device.createCommandEncoder = (d) => {
        const e = createCommandEncoder(d), copy = e.copyTextureToTexture.bind(e);
        e.copyTextureToTexture = (a, b, size) => {
          if (b.texture.label === 'taa previous depth') copies.push({ from: a.texture.label, usage: usage.get(a.texture) ?? 0 });
          copy(a, b, size);
        };
        return e;
      };
      const scene = await engine.createScene({ ...content(), textures: [], materials: [{ unlit: true }] }, { fog: { space: 'srgb', density: 0.05 } });
      scene.add(0);
      const views = await engine.prepareViews(scene, [{ camera: engine.createCamera(), temporalScale: 1 }]);
      for (let i = 1; i <= 4; i++) engine.frameViews(scene, views, 16 * i);
      assert.ok(views.temporal(0)!.historyFrames > 0, 'the resolve ran');
      assert.ok(copies.length >= 2, `depth copied every resolved frame (${copies.length})`);
      for (const c of copies) assert.ok((c.usage & GPUTextureUsage.COPY_SRC) !== 0, `'${c.from}' was made without COPY_SRC`);
      assert.equal(engine.stats.gpuErrors, 0);
      views.release();
      scene.destroy();
    } finally {
      engine.destroy(); fake.restore();
    }
  });
}

test('WebGL 2 refuses a temporal view without both framebuffers for previous poses', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const scene = await engine.createScene(content());
    const camera = engine.createCamera(), create = fake.gl.createFramebuffer.bind(fake.gl);
    const live = () => [...fake.live].filter(o => o.kind === 'Framebuffer' || o.kind === 'Buffer');
    const before = live();
    // Four view framebuffers, then the read and draw framebuffers for copying pose tables.
    for (const failAt of [5, 6]) {
      let n = 0;
      fake.gl.createFramebuffer = (() => ++n === failAt ? null : create()) as typeof create;
      await assert.rejects(engine.prepareViews(scene, [{ camera, temporalScale: 1 }]), /TAA framebuffer/);
      assert.deepEqual(live(), before);
    }
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); }
});

test('WebGL 2 retries a temporal view after an incomplete history allocation', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content());
    const views = await engine.prepareViews(scene, [{ camera: engine.createCamera(), temporalScale: 1 }]);
    const create = fake.gl.createFramebuffer.bind(fake.gl);
    const live = () => [...fake.live].filter(o => o.kind === 'Framebuffer' || o.kind === 'Texture').length;
    engine.frameViews(scene, views, 0);
    const before = live();
    let now = 0;
    // Two histories, velocity, depth, previous depth and the movers' framebuffer.
    for (let failAt = 1; failAt <= 6; failAt++) {
      engine.resize(64 + failAt, 48, 1);
      let n = 0;
      fake.gl.createFramebuffer = (() => ++n === failAt ? null : create()) as typeof create;
      assert.throws(() => engine.frameViews(scene, views, now += 16), /TAA framebuffer/);
      fake.gl.createFramebuffer = create;
      engine.frameViews(scene, views, now += 16);
      assert.equal(views.temporal(0)!.historyFrames, 0);
      assert.equal(live(), before, 'retry leaves one full set of targets');
      engine.frameViews(scene, views, now += 16);
      assert.equal(views.temporal(0)!.historyFrames, 1);
    }
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); }
});

test('WebGPU rebuilds the old temporal view size after a failed resize', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high' });
  try {
    const scene = await engine.createScene({ ...content(), textures: [], materials: [{ unlit: true }] });
    scene.add(0);
    const views = await engine.prepareViews(scene, [{ camera: engine.createCamera(), temporalScale: 1 }]);
    engine.resize(64, 48, 1);
    engine.frameViews(scene, views, 0);
    const device = fake.device() as unknown as GPUDevice;
    const create = device.createTexture.bind(device);
    const before = fake.live.size;
    let now = 0;
    for (const label of ['taa history 1', 'taa previous depth', 'taa velocity']) {
      device.createTexture = (d) => {
        if (d.label === label) throw new Error('injected allocation failure');
        return create(d);
      };
      engine.resize(80, 52, 1);
      assert.throws(() => engine.frameViews(scene, views, now += 16), /injected allocation failure/);
      device.createTexture = create;
      engine.resize(64, 48, 1);
      engine.frameViews(scene, views, now += 16);
      assert.equal(views.temporal(0)!.historyFrames, 0);
      engine.frameViews(scene, views, now += 16);
      assert.equal(views.temporal(0)!.historyFrames, 1);
      assert.equal(fake.live.size, before);
    }
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
});

test('WebGL 2 rejects temporal views before allocating floating-point histories without the extension', async () => {
  const engine = await createEngine(new FakeCanvas(createFakeGl({ extensions: [] }).gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const scene = await engine.createScene({ ...content(), textures: [], materials: [{ unlit: true }] });
    await assert.rejects(engine.prepareViews(scene, [{ camera: engine.createCamera(), temporalScale: 1 }]), /EXT_color_buffer_float/);
    scene.destroy();
  } finally { engine.destroy(); }
});

test('WebGL 2 temporal views and the canvas resolve link one set of TAA programs, deleted with their last user', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content());
    scene.add(0, { visibility: 1 });
    scene.add(0, { visibility: 2, materials: [1] });
    const camera = engine.createCamera();
    const made = () => fake.created.Program ?? 0;
    const live = () => [...fake.live].filter((o) => o.kind === 'Program').length;
    const start = made(), alive = live();
    // The velocity and resolve programs and the plain and skinned movers': the scene's meshes need no other kind. The
    // first temporal list also links material 1's variant without the jitter (view-unjitter.ts), which the scene keeps.
    const portal = 1;
    const two = await engine.prepareViews(scene, [
      { camera: engine.createCamera(), destination: 0, mask: 1, temporalScale: 0.5 },
      { camera, mask: 2, temporalScale: 1 },
    ]);
    assert.equal(made() - start, 4 + portal, 'two temporal views link one set');
    const one = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1, temporalScale: 0.75 }]);
    assert.equal(made() - start, 4 + portal, 'another list links none');
    two.release();
    assert.equal(live() - alive, 4 + portal, 'the other list still holds them');
    // It draws with them (the fake context throws on a deleted program).
    engine.frameViews(scene, one, 16);
    engine.frameViews(scene, one, 24);
    assert.equal(one.temporal(0)!.historyFrames, 1);
    one.release();
    assert.equal(live(), alive + portal, 'deleted with the last list');
    // The canvas's resolve shares them with the views too.
    engine.post.taa = true;
    for (let i = 0; i < 50 && engine.stats.taa.jitterX === 0; i++) {
      engine.frame(scene, camera, 32 + 16 * i);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.notEqual(engine.stats.taa.jitterX, 0, 'the canvas resolve loaded');
    assert.equal(made() - start, 8 + portal);
    const three = await engine.prepareViews(scene, [{ camera, mask: 2, temporalScale: 1 }]);
    assert.equal(made() - start, 8 + portal, 'a list beside the canvas resolve links none');
    engine.frameViews(scene, three, 1000);
    three.release();
    engine.frame(scene, camera, 1016);
    assert.equal(live() - alive, 4 + portal, 'the canvas resolve still holds them');
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally { engine.destroy(); }
  assert.equal([...fake.live].filter((o) => o.kind === 'Program').length, 0);
});

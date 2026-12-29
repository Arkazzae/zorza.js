// zorzajs/first-person: its matrices and lists against hand-computed values, then on fake devices what a frame draws,
// how it is refused and that it frees what it made. The picture itself is checked on a GPU (examples/first-person-check).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { createWaters } from '../../src/water/index.ts';
import { DECAL_DATA_BINDING } from '../../shaders/decals.wgsl.ts';
import { layerToWorld, layerViewProjection, LayerCore } from '../../src/render/first-person-core.ts';
import { MV_CURRENT, MV_PREVIOUS, TAA_MOVERS_VIEW } from '../../src/render/taa-math.ts';
import { LIGHT_FLOATS, type LightList } from '../../src/render/lights.ts';
import { F_PROJ, F_VIEW_PROJ, FRAME_FLOATS } from '../../src/render/material-layout.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';

const rad = (deg: number): number => deg * Math.PI / 180;
const near = (actual: number, expected: number, what: string): void => assert.ok(Math.abs(actual - expected) < 1e-5, `${what}: ${actual}, not ${expected}`);

/** NDC x, y, z of a world point under a column-major view-projection. */
function project(m: ArrayLike<number>, p: readonly number[]): number[] {
  const at = (row: number): number => m[row] * p[0] + m[4 + row] * p[1] + m[8 + row] * p[2] + m[12 + row];
  return [at(0) / at(3), at(1) / at(3), at(2) / at(3)];
}

/** A view-projection from an eye, with a jitter offset on both axes. */
function viewProjection(fovY: number, eye: number[], target: number[], jitter: number[]): { view: Float32Array; proj: Float32Array; m: Float32Array } {
  const view = mat4.lookAt(mat4.create(), eye, target, [0, 1, 0]) as Float32Array;
  const proj = mat4.perspectiveReverseZ(mat4.create(), fovY, 2, 0.1) as Float32Array;
  proj[8] = jitter[0];
  proj[9] = jitter[1];
  return { view, proj, m: mat4.mul(mat4.create(), proj, view) as Float32Array };
}

test('the layer matrix shows the layer angle of view and near plane and keeps the jitter', () => {
  // 90° of world, 60° of layer: the point 1 up and 2 ahead is at y 1/2 in the world and 1/(2 tan 30°) in the layer.
  const plain = viewProjection(rad(90), [0, 0, 0], [0, 0, -1], [0, 0]);
  const k = Math.tan(rad(45)) / Math.tan(rad(30));
  const out = new Float32Array(16);
  layerViewProjection(out, plain.m, k, 0.01);
  near(project(plain.m, [0, 1, -2])[1], 0.5, 'world y');
  near(project(out, [0, 1, -2])[1], 0.8660254, 'layer y');
  near(project(out, [0, 1, -2])[2], 0.005, 'depth: near over distance');

  // A turned, moved camera with jitter: the offset (−jitter in NDC, since w = −z) is added, not scaled.
  const eye = [3, 2, 1], target = [-1, 0, -4], jitter = [0.02, -0.03];
  const world = viewProjection(rad(75), eye, target, jitter), clean = viewProjection(rad(75), eye, target, [0, 0]);
  const point = [1, 0.5, -2];
  const base = project(clean.m, point), scaled = Math.tan(rad(37.5)) / Math.tan(rad(25));
  layerViewProjection(out, world.m, scaled, 0.01);
  near(project(out, point)[0], base[0] * scaled - jitter[0], 'x');
  near(project(out, point)[1], base[1] * scaled - jitter[1], 'y');
  // In place, as the movers' uniform is rewritten.
  const inPlace = new Float32Array(world.m);
  layerViewProjection(inPlace, inPlace, scaled, 0.01);
  assert.deepEqual([...inPlace], [...out]);
});

test('toWorld gives the point the world projection puts where the layer draws it, as far from the eye', () => {
  const { view } = viewProjection(rad(90), [0, 0, 0], [0, 0, -1], [0, 0]);
  const camera = { view, fovY: rad(90), projection: 'perspective' } as unknown as Camera;
  const out = [0, 0, 0];
  layerToWorld(out, [0.1, -0.2, -0.5], camera, rad(60));
  const k = Math.tan(rad(45)) / Math.tan(rad(30));
  near(out[0], 0.1 * k, 'x');
  near(out[1], -0.2 * k, 'y');
  near(out[2], -0.5, 'z');
  layerToWorld(out, [0.1, -0.2, -0.5], { ...camera, projection: 'orthographic' } as unknown as Camera, rad(60));
  assert.deepEqual(out, [0.1, -0.2, -0.5]);
});

test('the layer lists every light that reaches it, in order, and none that does not', () => {
  const lights = (at: number[][]): LightList => {
    const f32 = new Float32Array(at.length * LIGHT_FLOATS);
    at.forEach((l, i) => f32.set(l, i * LIGHT_FLOATS));
    return { capacity: at.length, count: at.length, f32 } as unknown as LightList;
  };
  const core = new LayerCore(2, 1, 0.01);
  core.bounds.set([-1, -1, -3, 1, 1, -1]);
  // x, y, z, range. Range 0 is a directional light, walked apart from the cells.
  core.cullLights(lights([[0, 0, 0, 2], [0, 0, 0, 0.9], [3, 0, -2, 2.1], [3, 0, -2, 1.9], [0, 0, 0, 0]]));
  assert.deepEqual([...core.lights.subarray(0, core.cell[1])], [0, 2]);
  core.cullLights(lights(Array.from({ length: 200 }, () => [0, 0, -2, 5])));
  assert.equal(core.cell[1], 200);
  assert.equal(core.lights[199], 199);
});

test("the layer's frame block fades nothing by the camera's cutoff", () => {
  const core = new LayerCore(2, 1, 0.01);
  const world = new Float32Array(FRAME_FLOATS);
  world.set(mat4.perspectiveReverseZ(mat4.create(), rad(75), 2, 0.1), F_PROJ);
  world.set(mat4.perspectiveReverseZ(mat4.create(), rad(75), 2, 0.1), F_VIEW_PROJ);
  // A world whose fade hides what is under 500 px or past 1 m.
  world.set([500, 0.01, 1, 1], FRAME_FLOATS - 4);
  core.buildFrame(world);
  const [size, perPixel, far, perMetre] = core.frame.subarray(FRAME_FLOATS - 4);
  const saturate = (v: number): number => Math.min(Math.max(v, 0), 1);
  // shaders/cutoff-fade.wgsl.ts's share of a part that is gone, at the smallest and the farthest part.
  for (const [height, distance] of [[0, 0], [1e-6, 1e4], [1e6, 0.01]]) {
    assert.equal(1 - Math.min(saturate((height - size) * perPixel), saturate((far - distance) * perMetre)), 0);
  }
});

const triangle = (name: string) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = (): SceneContent => ({
  meshes: [triangle('crate'), triangle('gun'), triangle('wall')],
  materials: [{}, { alphaMode: 'blend', alpha: 0.5 }, { glass: { transmission: 1 } }],
  statics: [{ mesh: 2, position: [0, 0, -5] }],
});

const medium = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0] as [number, number, number], halfSize: [3, 3, 3] as [number, number, number],
  medium: { scattering: [0.1, 0.1, 0.1] as [number, number, number], extinction: 2 }, density: new Uint8Array(8).fill(200),
};

/** A scene with a world crate and a weapon of the layer's bits, both before the camera. */
async function populate(engine: Engine, material = 0, editable = false) {
  const scene = await engine.createScene(content(), { maxLights: 8, editable });
  scene.add('crate').position.set(0, 0, -3);
  const gun = scene.add('gun', { visibility: 2, materials: [material] });
  gun.position.set(0.2, -0.2, -0.5);
  return { scene, camera: engine.createCamera(), gun };
}

async function withEngine(run: (engine: Engine, fake: FakeWebGpu, passes: string[]) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60 });
  try {
    const passes: string[] = [];
    const device = fake.device() as unknown as GPUDevice, create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (d) => { passes.push(d.label!); return render(d); };
      return encoder;
    };
    await run(engine, fake, passes);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); fake.restore(); }
}

let time = 0;
const draw = (engine: Engine, scene: Scene, camera: Camera): void => { engine.frame(scene, camera, (time += 16.7)); };
const memory = (e: Engine): number[] => [e.stats.bufferBytes, e.stats.textureBytes, e.stats.targetBytes];
const options = { visibility: 2, fovY: rad(50) };

test('a frame draws the layer in a pass of its own, out of the world draws, until remove()', async () => {
  await withEngine(async (engine, _fake, passes) => {
    const { scene, camera } = await populate(engine);
    draw(engine, scene, camera);
    assert.equal(engine.stats.dynamicDraws, 2);
    const before = memory(engine);
    const layer = await createFirstPersonLayer(scene, options);
    passes.length = 0;
    draw(engine, scene, camera);
    assert.equal(engine.stats.dynamicDraws, 1);
    assert.ok(passes.indexOf('first person') > passes.indexOf('forward'), passes.join());
    // Zooming is a value, not a load.
    layer.fovY = rad(30);
    draw(engine, scene, camera);
    layer.remove();
    layer.remove();
    passes.length = 0;
    draw(engine, scene, camera);
    assert.equal(engine.stats.dynamicDraws, 2);
    assert.ok(!passes.includes('first person'));
    assert.deepEqual(memory(engine), before);
    // Another may follow.
    await createFirstPersonLayer(scene, options);
  });
});

test('temporal antialiasing draws the layer velocity and reads its depth rewritten', async () => {
  await withEngine(async (engine, _fake, passes) => {
    engine.post.taa = true;
    const { scene, camera } = await populate(engine);
    await createFirstPersonLayer(scene, options);
    for (let i = 0; i < 4; i++) draw(engine, scene, camera);
    passes.length = 0;
    draw(engine, scene, camera);
    assert.equal(engine.stats.lateCompiles, 0);
    for (const label of ['first person', 'first person depth lift', 'first person depth store', 'first person velocity']) {
      assert.ok(passes.includes(label), `${label} in ${passes.join()}`);
    }
    assert.ok(passes.indexOf('first person velocity') > passes.indexOf('first person depth store'));
  });
});

test("the layer's group 0 follows the scene's: made again once per swap, never per frame, with no decals in it", async () => {
  await withEngine(async (engine, fake) => {
    const made: GPUBindGroupDescriptor[] = [];
    const device = fake.device() as unknown as GPUDevice, create = device.createBindGroup.bind(device);
    device.createBindGroup = (d) => {
      if (d.label === 'first person frame') made.push(d);
      return create(d);
    };
    const { scene, camera } = await populate(engine);
    await createFirstPersonLayer(scene, options);
    for (let i = 0; i < 3; i++) draw(engine, scene, camera);
    assert.equal(made.length, 1);
    await createDecals(scene, { materials: [{ name: 'soot', color: [0, 0, 0, 1] }], max: 4, textureSize: 4 });
    for (let i = 0; i < 3; i++) draw(engine, scene, camera);
    assert.equal(made.length, 2);
    const bound = (d: GPUBindGroupDescriptor, binding: number): string | undefined =>
      ([...d.entries].find((e) => e.binding === binding)?.resource as GPUBufferBinding | undefined)?.buffer?.label;
    assert.equal(bound(made[1], DECAL_DATA_BINDING), 'first person no decals');
    assert.equal(bound(made[1], 0), 'first person frame');
    assert.equal(bound(made[0], DECAL_DATA_BINDING), undefined);
  });
});

test('antialiasing turned on before the layer is made or after it moves the layer, with no late compile', async () => {
  for (const after of [false, true]) {
    await withEngine(async (engine, _fake, passes) => {
      const { scene, camera } = await populate(engine);
      draw(engine, scene, camera);
      if (!after) engine.post.taa = true;
      await createFirstPersonLayer(scene, options);
      engine.post.taa = true;
      // The engine's own load of antialiasing takes its turns between frames.
      for (let i = 0; i < 20; i++) { draw(engine, scene, camera); await new Promise((r) => setTimeout(r)); }
      passes.length = 0;
      draw(engine, scene, camera);
      assert.ok(passes.includes('first person'), passes.join());
      assert.ok(passes.includes('first person velocity'), `${after}: ${passes.join()}`);
      assert.equal(engine.stats.lateCompiles, 0);
    });
  }
});

test('the layer and the upscaler in either order: its velocity is drawn, and each is destroyed alone', async () => {
  for (const order of ['layer first', 'upscaler first'] as const) {
    for (const gone of ['upscaler', 'layer'] as const) {
      const fake = installFakeWebGpu();
      const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60, msaa: 1 });
      try {
        const passes: string[] = [];
        const device = fake.device() as unknown as GPUDevice, create = device.createCommandEncoder.bind(device);
        device.createCommandEncoder = (...args) => {
          const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder);
          encoder.beginRenderPass = (d) => { passes.push(d.label!); return render(d); };
          return encoder;
        };
        const { scene, camera } = await populate(engine);
        engine.post.taa = true;
        const frames = async (): Promise<string[]> => {
          for (let i = 0; i < 20; i++) { draw(engine, scene, camera); await new Promise((r) => setTimeout(r)); }
          passes.length = 0;
          draw(engine, scene, camera);
          return passes;
        };
        let layer = order === 'layer first' ? await createFirstPersonLayer(scene, options) : null;
        const upscaler = await createUpscaler(scene);
        engine.post.renderScale = 2 / 3;
        layer ??= await createFirstPersonLayer(scene, options);
        const both = await frames(), what = `${order}, ${gone} removed`;
        assert.ok(upscaler.active, upscaler.reason);
        assert.ok(both.includes('first person velocity'), `${what}: ${both.join()}`);
        // Disabled, the temporal resolve draws again, with the layer's vectors still.
        upscaler.enabled = false;
        assert.ok((await frames()).includes('first person velocity'), `${what}, disabled: ${passes.join()}`);
        upscaler.enabled = true;
        await frames();
        if (gone === 'upscaler') upscaler.remove();
        else layer.remove();
        const after = await frames();
        assert.equal(after.includes('first person velocity'), gone === 'upscaler', `${what}: ${after.join()}`);
        assert.equal(after.includes('first person'), gone === 'upscaler', `${what}: ${after.join()}`);
        if (gone === 'upscaler') layer.remove();
        else upscaler.remove();
        await frames();
        assert.deepEqual(fake.misuse, [], what);
      } finally { engine.destroy(); fake.restore(); }
    }
  }
});

test('a layer of another scene of the engine draws its velocity, made before the upscaler or after', async () => {
  for (const order of ['layer first', 'upscaler first'] as const) {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', fixedDt: 1 / 60, msaa: 1 });
    try {
      const passes: string[] = [];
      const device = fake.device() as unknown as GPUDevice, create = device.createCommandEncoder.bind(device);
      device.createCommandEncoder = (...args) => {
        const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder);
        encoder.beginRenderPass = (d) => { passes.push(d.label!); return render(d); };
        return encoder;
      };
      const first = await populate(engine), second = await populate(engine);
      engine.post.taa = true;
      if (order === 'layer first') await createFirstPersonLayer(second.scene, options);
      await createUpscaler(first.scene);
      engine.post.renderScale = 2 / 3;
      if (order === 'upscaler first') await createFirstPersonLayer(second.scene, options);
      for (let i = 0; i < 20; i++) { draw(engine, second.scene, second.camera); await new Promise((r) => setTimeout(r)); }
      passes.length = 0;
      draw(engine, second.scene, second.camera);
      assert.ok(passes.includes('first person velocity'), `${order}: ${passes.join()}`);
      second.scene.destroy();
      draw(engine, first.scene, first.camera);
      assert.deepEqual(fake.misuse, [], order);
    } finally { engine.destroy(); fake.restore(); }
  }
});

test('a medium is composited before the layer, whatever else is in view; without one the pass stays whole', async () => {
  for (const volumes of [undefined, [medium]]) {
    await withEngine(async (engine, fake, passes) => {
      (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
      const scene = await engine.createScene(content(), { maxLights: 8, volumes });
      scene.add('gun', { visibility: 2 }).position.set(0.2, -0.2, -0.5);
      const camera = engine.createCamera();
      await createFirstPersonLayer(scene, options);
      for (let i = 0; i < 3; i++) draw(engine, scene, camera);
      passes.length = 0;
      draw(engine, scene, camera);
      assert.equal(passes.includes('forward B'), volumes !== undefined, passes.join());
      if (volumes !== undefined) assert.ok(passes.indexOf('volume composite') < passes.indexOf('first person'), passes.join());
    });
  }
});

test('WebGL 2: a medium is composited before the layer is drawn', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const gl = fake.gl as unknown as Record<string, (...a: never[]) => unknown>;
  const texts = new Map<unknown, string>(), programs = new Map<unknown, string>(), events: string[] = [];
  const wrap = (name: string, seen: (...a: unknown[]) => void): void => {
    const call = gl[name].bind(gl);
    gl[name] = (...a: unknown[]) => { seen(...a); return call(...a as never[]); };
  };
  wrap('shaderSource', (shader, text) => texts.set(shader, text as string));
  wrap('attachShader', (program, shader) => programs.set(program, (programs.get(program) ?? '') + texts.get(shader)));
  wrap('useProgram', (program) => {
    const text = programs.get(program) ?? '';
    if (/froxel|march|volume/i.test(text) && !text.includes('shadeSurface')) events.push('medium');
  });
  wrap('depthRange', (from) => { if (from !== 0) events.push('layer'); });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content(), { maxLights: 8, volumes: [medium] });
    scene.add('gun', { visibility: 2 }).position.set(0.2, -0.2, -0.5);
    const camera = engine.createCamera();
    await createFirstPersonLayer(scene, options);
    for (let i = 0; i < 3; i++) draw(engine, scene, camera);
    events.length = 0;
    draw(engine, scene, camera);
    assert.ok(events.includes('medium') && events.lastIndexOf('medium') < events.indexOf('layer'), events.join());
  } finally { engine.destroy(); }
});

test('a glass part of the layer splits the main pass it reads from, and a blended one does not', async () => {
  for (const [material, split] of [[1, false], [2, true]] as const) {
    await withEngine(async (engine, _fake, passes) => {
      const { scene, camera } = await populate(engine, material);
      await createFirstPersonLayer(scene, options);
      for (let i = 0; i < 2; i++) draw(engine, scene, camera);
      passes.length = 0;
      draw(engine, scene, camera);
      assert.equal(passes.includes('forward B'), split, passes.join());
      assert.ok(passes.includes('first person'));
    });
  }
});

test('glass of the layer reads a picture with the water in it, with no other glass in view', async () => {
  await withEngine(async (engine, _fake, passes) => {
    const { scene, camera } = await populate(engine, 2);
    await createWaters(scene, [{ bounds: [-5, -8, 5, -1], height: -1 }]);
    await createFirstPersonLayer(scene, options);
    for (let i = 0; i < 2; i++) draw(engine, scene, camera);
    passes.length = 0;
    draw(engine, scene, camera);
    assert.ok(passes.includes('water picture'), passes.join());
    // Nothing after the layer reads the depth, so it is not rewritten for a water, which has read it by then.
    assert.ok(!passes.includes('first person depth lift'), passes.join());
  });
});

test('the layer is refused with a reason', async () => {
  await withEngine(async (engine) => {
    const { scene } = await populate(engine);
    const refused = (o: unknown, pattern: RegExp): Promise<void> => assert.rejects(createFirstPersonLayer(scene, o as never), pattern);
    await refused(undefined, /options is/);
    await refused({ ...options, fov: 1 }, /options is/);
    await refused({ ...options, visibility: 0 }, /visibility/i);
    await refused({ ...options, visibility: 3 }, /bit 0/);
    await refused({ ...options, fovY: 0 }, /fovY/);
    await refused({ ...options, fovY: 4 }, /fovY/);
    await refused({ ...options, near: 0 }, /near/);
    const [first, second] = [createFirstPersonLayer(scene, options), createFirstPersonLayer(scene, options)];
    await assert.rejects(second, /shares a bit with a layer of the scene whose visibility is 2/);
    const layer = await first;
    assert.throws(() => { layer.fovY = Number.NaN; }, /fovY/);
    await refused({ ...options, visibility: 6 }, /visibility 6 shares a bit .* visibility is 2/);
    const marked = await engine.createScene({ ...content(), statics: [{ mesh: 2, position: [0, 0, -5], visibility: 2 }] });
    await assert.rejects(createFirstPersonLayer(marked, options), /static/);
    const gone = createFirstPersonLayer(await engine.createScene(content()), options);
    scene.destroy();
    await assert.rejects(createFirstPersonLayer(scene, options), /destroyed/);
    await gone;
  });
});

test('destroying the scene frees what the layer made', async () => {
  await withEngine(async (engine) => {
    engine.post.taa = true;
    const empty = async (layer: boolean): Promise<number[]> => {
      const { scene, camera } = await populate(engine);
      if (layer) await createFirstPersonLayer(scene, options);
      for (let i = 0; i < 4; i++) draw(engine, scene, camera);
      scene.destroy();
      return memory(engine);
    };
    await empty(false);
    const without = await empty(false);
    assert.deepEqual(await empty(true), without);
  });
});

/** The column-major matrices the velocity movers were given, of this frame and the last, as their largest difference. */
function moved(data: ArrayLike<number>): number {
  let most = 0;
  for (let i = 0; i < 16; i++) most = Math.max(most, Math.abs(data[MV_CURRENT + i] - data[MV_PREVIOUS + i]));
  return most;
}

test('camera views of other sizes make nothing per frame', async () => {
  await withEngine(async (engine, fake) => {
    const { scene, camera } = await populate(engine);
    engine.post.taa = true;
    engine.post.depthOfField = true;
    await createFirstPersonLayer(scene, options);
    const list = await engine.prepareViews(scene, [
      { camera, temporalScale: 1, rect: { x: 0, y: 0, width: 32, height: 32 } },
      { camera, temporalScale: 1, rect: { x: 32, y: 0, width: 16, height: 16 } },
    ]);
    const frames = async (n: number): Promise<void> => {
      for (let i = 0; i < n; i++) { engine.frameViews(scene, list, (time += 16.7)); await new Promise((r) => setTimeout(r)); }
    };
    await frames(12);
    const device = fake.device() as unknown as GPUDevice, texture = device.createTexture.bind(device), group = device.createBindGroup.bind(device);
    const made: string[] = [];
    device.createTexture = (d) => { made.push(d.label!); return texture(d); };
    device.createBindGroup = (d) => { if (d.label?.startsWith('first person')) made.push(d.label); return group(d); };
    await frames(4);
    assert.deepEqual(made, []);
    list.release();
  });
});

test('WebGL 2: two temporal views of other angles keep their own last scale, and make no texture per frame', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    engine.post.taa = true;
    const { scene, camera } = await populate(engine);
    await createFirstPersonLayer(scene, options);
    const other = engine.createCamera({ fovY: rad(30) });
    const list = await engine.prepareViews(scene, [
      { camera, temporalScale: 1, rect: { x: 0, y: 0, width: 32, height: 32 } },
      { camera: other, temporalScale: 1, rect: { x: 32, y: 0, width: 16, height: 16 } },
    ]);
    const gl = fake.gl as unknown as { uniform4fv(location: unknown, data: ArrayLike<number>): void; bufferSubData(target: number, at: number, data: ArrayBufferView): void; texStorage2D(...a: unknown[]): void };
    const frames = async (n: number): Promise<void> => {
      for (let i = 0; i < n; i++) { engine.frameViews(scene, list, (time += 16.7)); await new Promise((r) => setTimeout(r)); }
    };
    await frames(8);
    let textures = 0;
    const store = gl.texStorage2D.bind(gl);
    gl.texStorage2D = (...a) => { textures++; store(...a); };
    const upload = gl.bufferSubData.bind(gl), most: number[] = [];
    gl.bufferSubData = (target, at, data) => {
      if (data.byteLength === TAA_MOVERS_VIEW.size) most.push(moved(data as Float32Array));
      upload(target, at, data);
    };
    await frames(3);
    assert.equal(textures, 0);
    assert.ok(most.length > 0 && Math.max(...most) < 1e-6, most.join());
    list.release();
  } finally { engine.destroy(); }
});

test('WebGL 2 keeps no program, vertex array or framebuffer of a destroyed scene', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    engine.post.taa = true;
    const live: number[] = [];
    for (let k = 0; k < 4; k++) {
      const { scene, camera } = await populate(engine);
      await createFirstPersonLayer(scene, options);
      for (let i = 0; i < 4; i++) { draw(engine, scene, camera); await new Promise((r) => setTimeout(r)); }
      scene.destroy();
      live.push(fake.live.size);
    }
    assert.equal(live[3], live[1], live.join());
  } finally { engine.destroy(); }
});

test('a scene edit that places a static of the layer is refused, on both backends', async () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60 });
    try {
      const { scene, camera } = await populate(engine, 0, true);
      await createFirstPersonLayer(scene, options);
      const commit = async (visibility: number): Promise<unknown> => {
        const edit = scene.edit();
        edit.addStatics([{ mesh: 0, position: [0, 1, -3], visibility }]);
        let done = false, failed: unknown = null;
        edit.commit().then(() => { done = true; }, (e: unknown) => { done = true; failed = e; });
        for (let i = 0; i < 300 && !done; i++) { draw(engine, scene, camera); await new Promise((r) => setTimeout(r)); }
        assert.ok(done, `${backend}: settled`);
        return failed;
      };
      assert.match(String(await commit(2)), /a static placement has a visibility bit of the layer/, backend);
      assert.equal(await commit(1), null, backend);
    } finally { engine.destroy(); fake?.restore(); }
  }
});

test('WebGL 2 draws the layer in its own depth range and rewrites it for the temporal resolve', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    engine.post.taa = true;
    const { scene, camera } = await populate(engine);
    const layer = await createFirstPersonLayer(scene, options);
    for (let i = 0; i < 4; i++) draw(engine, scene, camera);
    fake.calls.length = 0;
    draw(engine, scene, camera);
    assert.deepEqual(fake.named('depthRange').map((c) => c.slice(1)), [[1 - 1 / 64, 1], [0, 1]]);
    assert.ok(fake.named('colorMask').some((c) => c[1] === false), 'the depth is rewritten');
    // A WebGL 2 scene holds its statics in the set: the wall and the crate.
    assert.equal(engine.stats.dynamicDraws, 2);
    layer.remove();
    fake.calls.length = 0;
    draw(engine, scene, camera);
    assert.deepEqual(fake.named('depthRange'), []);
    assert.equal(engine.stats.dynamicDraws, 3);
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); }
});

/**
 * A cluster mesh of `groups` pairs of leaf quads, each pair with a coarse quad: every second pair is too coarse for any
 * view, so a cut is about one index range a pair.
 */
function clustered(name: string, groups: number): MeshDesc {
  const positions: number[] = [];
  const quad = (x0: number, x1: number): number[] => {
    const f = positions.length / 3;
    positions.push(x0, 0, 0, x1, 0, 0, x1, 0, 1, x0, 0, 1);
    return [f, f + 2, f + 1, f, f + 3, f + 2];
  };
  const at = (k: number): number => (k / groups) * 4 - 2;
  const leaves = Array.from({ length: groups * 2 }, (_, k) => quad(at(k / 2), at((k + 1) / 2)));
  const coarse = Array.from({ length: groups }, (_, k) => quad(at(k), at(k + 1)));
  const own = leaves.flat();
  const mesh = buildMesh({ name, positions, indices: [...own, ...own, ...coarse.flat()] });
  const clusters = [...leaves.map((_, k) => [-1, k >> 1, own.length + k * 6, 6]), ...coarse.map((_, k) => [k, -1, own.length * 2 + k * 6, 6])];
  return {
    ...mesh, submeshes: [{ ...mesh.submeshes[0], indexCount: own.length }],
    clusterLod: {
      pixelError: 1, radius: 3, groups: Float64Array.from(Array.from({ length: groups }, (_, k) => [0, 0, 0.5, 3, k % 2 ? 1e-9 : 10]).flat()),
      clusters: Int32Array.from(clusters.flat()),
    },
  };
}

interface Drawing { list: { count: number; data: Uint32Array; ranges?: Uint32Array }; drawOrder: Uint32Array; itemInstance: Uint32Array }

/** Every instance each world draw of the last frame draws, with what it draws it with. */
function drawn(scene: Scene): string[] {
  const { list, drawOrder, itemInstance } = (scene as unknown as { internal: { dynamic: Drawing } }).internal.dynamic;
  const out: string[] = [];
  for (let i = 0; i < list.count; i++) {
    const [pipeline, group, geometry, first, count] = list.data.subarray(i * 5, i * 5 + 5);
    const range = `${list.ranges![i * 2]}+${list.ranges![i * 2 + 1]}`;
    for (let j = first; j < first + count; j++) out.push(`${pipeline} ${group} ${geometry} ${range} of ${itemInstance[drawOrder[j]]}`);
  }
  return out.sort();
}

test("cluster cuts beside the layer: the world's draws are those without it", async () => {
  const cluster: SceneContent = {
    meshes: [triangle('crate'), clustered('rock', 6), triangle('lamp'), buildMesh({
      name: 'gun', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 1, 2, 0, 1, 2],
    })],
    materials: [{ doubleSided: true }, { alphaMode: 'blend', alpha: 0.5 }],
  };
  for (const backend of ['webgpu', 'webgl2'] as const) {
    for (const rocks of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
      const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
      const engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, fixedDt: 1 / 60 });
      try {
        const scene = await engine.createScene(cluster, { maxLights: 8, maxInstances: 16 });
        const camera = engine.createCamera({ position: [0, 4, 9], target: [0, 0, 0] });
        for (let k = 0; k < rocks; k++) scene.add('rock', { position: [0, 0, -k] });
        for (let k = 0; k < 3; k++) {
          scene.add('crate', { position: [k, 1, 0] });
          scene.add('lamp', { position: [k, 2, 0], materials: [1] });
        }
        draw(engine, scene, camera);
        const without = drawn(scene), triangles = engine.stats.triangles;
        assert.ok(without.length > rocks * 2 + 6, `a cut of many ranges: ${without.length}`);
        scene.add('gun', { position: [0.2, 3.6, 8], visibility: 2 });
        await createFirstPersonLayer(scene, options);
        const counts: number[] = [];
        if (gl !== null) {
          const native = gl.gl as unknown as { drawElementsInstanced(...a: number[]): void };
          const call = native.drawElementsInstanced.bind(native);
          native.drawElementsInstanced = (...a) => { counts.push(a[1]); call(...a); };
        }
        for (let i = 0; i < 2; i++) {
          counts.length = 0;
          draw(engine, scene, camera);
        }
        const what = `${backend}, ${rocks} rocks`;
        assert.deepEqual(drawn(scene), without, what);
        // Both count the layer's three triangles with the world's.
        assert.equal(engine.stats.triangles, triangles + 3, what);
        if (gl !== null) assert.equal(counts.filter((c) => c === 9).length, 1, `${what}: the layer is drawn once: ${counts}`);
        assert.deepEqual(fake?.misuse ?? gl!.misuse, []);
      } finally { engine.destroy(); fake?.restore(); }
    }
  }
});

test("the layer's velocity draws whole meshes beside cluster cuts", async () => {
  await withEngine(async (engine, fake) => {
    engine.post.taa = true;
    const counts: number[] = [];
    let label = '';
    const device = fake.device() as unknown as GPUDevice, create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (d) => {
        label = d.label!;
        const pass = render(d), indexed = pass.drawIndexed.bind(pass), own = label;
        pass.drawIndexed = (...a) => { if (own === 'first person velocity') counts.push(a[0]); indexed(...a); };
        return pass;
      };
      return encoder;
    };
    const scene = await engine.createScene({
      meshes: [clustered('rock', 6), buildMesh({ name: 'gun', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
      materials: [{}],
    });
    const camera = engine.createCamera({ position: [0, 4, 9], target: [0, 0, 0] });
    scene.add('rock');
    const gun = scene.add('gun', { position: [0.2, 3.6, 8], visibility: 2 });
    await createFirstPersonLayer(scene, options);
    for (let i = 0; i < 4; i++) {
      gun.position.set(0.2 + i / 100, 3.6, 8);
      counts.length = 0;
      draw(engine, scene, camera);
    }
    assert.deepEqual(counts, [3]);
  });
});

test('WebGL 2: the layer is drawn behind cluster cuts that fill the draw list', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene({
      meshes: [clustered('rock', 11), buildMesh({ name: 'gun', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 1, 2, 0, 1, 2] })],
      materials: [{ doubleSided: true }],
    }, { maxInstances: 128 });
    const camera = engine.createCamera({ position: [0, 4, 9], target: [0, 0, 0] });
    // 93 cuts of 11 ranges and the one draw of both guns are the list's 1024 draws. Apart, the guns are two.
    for (let i = 0; i < 93; i++) scene.add('rock');
    scene.add('gun');
    scene.add('gun', { position: [0.2, 3.6, 8], visibility: 2 });
    await createFirstPersonLayer(scene, options);
    let guns = 0, draws = 0;
    const native = gl.gl as unknown as { drawElementsInstanced(...a: number[]): void };
    const call = native.drawElementsInstanced.bind(native);
    native.drawElementsInstanced = (...a) => { draws++; if (a[1] === 9) guns++; call(...a); };
    for (let i = 0; i < 2; i++) {
      guns = draws = 0;
      draw(engine, scene, camera);
    }
    assert.deepEqual([draws, guns], [1025, 2]);
    assert.deepEqual(gl.misuse, []);
  } finally { engine.destroy(); }
});

// Shadow maps on the WebGL 2 renderer (src/render/gl/shadows.ts, shadow-views.ts) on a call-recording context
// (test/gpu/fake-gl.ts): every view drawn into its tile on the first frame with the WebGPU depth state, nothing drawn
// while nothing moves, a moved, hidden, spawned or despawned caster redrawing its views, the frame's shadow fields
// and the lights' shadow words, and the cascades fitted against the same static box as the WebGPU scene's. The
// pictures are compared with WebGPU's in a browser (viewer scene=compat-shadows).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { sphere } from '../../src/asset/primitives.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { F_SHADOW_ATLAS, F_SHADOW_MATRICES, F_SHADOW_PARAMS, F_SHADOW_RECTS, FrameStruct } from '../../src/render/material-layout.ts';
import { LIGHT_FLOATS, L_INFO } from '../../src/render/lights.ts';
import { SHADOW_CONSTANT_BIAS } from '../../src/render/shadow-views.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** A box from `min` to `max` (eight corners, twelve triangles). */
function box(name: string, min: readonly number[], max: readonly number[]) {
  const positions: number[] = [];
  for (let i = 0; i < 8; i++) positions.push(i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
  const indices = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5];
  return buildMesh({ name, positions, indices, uvs: new Array(16).fill(0) });
}

function content(): SceneContent {
  return {
    meshes: [box('floor', [-8, -0.1, -8], [8, 0, 8]), box('crate', [-0.5, 0, -0.5], [0.5, 1, 0.5])],
    textures: [],
    materials: [{ name: 'grey', color: [0.6, 0.6, 0.6] }],
    // The crate placed twice and stretched once: instanced statics on WebGPU (no merge), a per-axis box.
    statics: [
      { mesh: 0, position: [0, 0, 0] },
      { mesh: 1, position: [1, 0, 0] },
      { mesh: 1, position: [-2, 0, 1], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [2, 1, 0.5] },
    ],
    lights: [
      { kind: 'spot', position: [0, 5, 2], direction: [0, -1, -0.2], intensity: 50, range: 20, innerAngle: 0.6, outerAngle: 0.75, castShadows: true },
      { kind: 'point', position: [2, 2, 2], intensity: 20, range: 8, castShadows: true },
      { kind: 'directional', direction: [-0.3, -1, -0.4], intensity: 2, castShadows: true, shadow: { cascades: 2, distance: 30 } },
    ],
  };
}

async function start(): Promise<{ fake: FakeGl; engine: Engine }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: () => {} });
  return { fake, engine };
}

/** The renderer's scene behind a WebGL 2 engine's Scene (Scene.internal is typed as the WebGPU one). */
const glScene = (scene: Scene): GlRenderScene => scene.internal as unknown as GlRenderScene;

/** The frame block as the last frame uploaded it (the post block is the other uniform upload). */
function frameFloats(fake: FakeGl): Float32Array {
  return fake.named('bufferSubData').filter(c => c[1] === fake.gl.UNIFORM_BUFFER && c[5] === FrameStruct.size >> 2).at(-1)![3] as Float32Array;
}

test('webgl2 shadows: the first frame draws every active view into its tile with the WebGPU depth state; the frame and lights say where', async () => {
  const { fake, engine } = await start();
  const gl = fake.gl;
  fake.calls.length = 0;
  const scene = await engine.createScene(content());
  const rs = glScene(scene), sh = rs.shadows;
  // Spot 1, point 6, cascades 2; one framebuffer per page, each on its layer; a complete compare sampler.
  assert.equal(sh.viewCount, 9);
  const layers = fake.named('framebufferTextureLayer');
  assert.deepEqual(layers.map(c => c[5]), Array.from({ length: sh.pages }, (_, p) => p));
  assert.ok(layers.every(c => c[2] === gl.DEPTH_ATTACHMENT));
  assert.ok(fake.named('texStorage3D').some(c => c[3] === gl.DEPTH_COMPONENT32F && c[4] === 1024 && c[6] === sh.pages));
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 10, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  const sampler = fake.named('samplerParameteri');
  assert.equal(engine.stats.shadowViews, 9);
  assert.equal(engine.stats.shadowPasses, sh.updateCount);
  assert.equal(sh.updateCount, 9, 'every view is active and drawn');
  assert.ok(engine.stats.shadowDraws > 0);
  // Each drawn view: its tile as viewport and scissor, cleared to 0 (reverse-Z far), with its matrix.
  const scissors = fake.named('scissor').map(c => c.slice(1).join());
  const tiles = Array.from(sh.updateList.subarray(0, sh.updateCount), v => [sh.x[v], sh.y[v], sh.size[v], sh.size[v]].join());
  assert.deepEqual(scissors, tiles);
  const matrices = fake.named('uniformMatrix4fv').filter(c => (c[1] as { uniform: string }).uniform === 'shadowViewProj');
  assert.ok(matrices.length >= sh.updateCount);
  for (const v of sh.updateList.subarray(0, sh.updateCount)) assert.ok(matrices.some(c => c[3] === sh.viewProjOf[v]));
  // No slope-scaled bias, as on WebGPU (shadow-pipelines.ts DEPTH_STATE): the receivers' offset scales with their slope.
  assert.deepEqual(fake.named('polygonOffset').map(c => c.slice(1)), [[0, SHADOW_CONSTANT_BIAS]]);
  const order = fake.calls.map(c => c[0]);
  assert.ok(order.indexOf('polygonOffset') < order.lastIndexOf('drawArrays'));
  const offOff = fake.calls.findIndex(c => c[0] === 'disable' && c[1] === gl.POLYGON_OFFSET_FILL);
  const scissorOff = fake.calls.findIndex(c => c[0] === 'disable' && c[1] === gl.SCISSOR_TEST);
  const mainClear = fake.calls.findLastIndex(c => c[0] === 'clearBufferfv' && c[1] === gl.COLOR);
  assert.ok(offOff >= 0 && offOff < mainClear && scissorOff >= 0 && scissorOff < mainClear, 'the main pass starts without the bias or the scissor');
  assert.deepEqual(sampler, [], 'the compare sampler was made at start');
  // The frame block: the atlas size, every view's sampling matrix, clamp rectangle and parameters.
  const f = frameFloats(fake);
  assert.deepEqual([f[F_SHADOW_ATLAS], f[F_SHADOW_ATLAS + 1]], [1024, 1 / 1024]);
  assert.deepEqual(Array.from(f.subarray(F_SHADOW_MATRICES, F_SHADOW_MATRICES + 9 * 16)), Array.from(sh.sampleMatrix.subarray(0, 9 * 16)));
  assert.deepEqual(Array.from(f.subarray(F_SHADOW_RECTS, F_SHADOW_RECTS + 36)), Array.from(sh.rectData.subarray(0, 36)));
  assert.deepEqual(Array.from(f.subarray(F_SHADOW_PARAMS, F_SHADOW_PARAMS + 36)), Array.from(sh.paramData.subarray(0, 36)));
  // Each light's shadow word is its first view + 1.
  assert.deepEqual([0, 1, 2].map(i => rs.lights.u32[i * LIGHT_FLOATS + L_INFO + 2]), [1, 2, 8]);
  // The forward programs sample the atlas at unit 12 through the compare sampler.
  const atUnit = fake.calls.findLastIndex(c => c[0] === 'bindTexture' && c[1] === gl.TEXTURE_2D_ARRAY && c[2] === sh.atlas!.handle);
  assert.ok(atUnit > offOff);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.equal(fake.live.size, 0, 'the atlas, its framebuffers, the order table and the sampler are deleted');
});

test('webgl2 shadows: the compare sampler is linear, GEQUAL, reference-to-texture', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: () => {} });
  const gl = fake.gl;
  const params = fake.named('samplerParameteri').map(c => [c[2], c[3]]);
  const shadow = params.filter(([p]) => p === gl.TEXTURE_COMPARE_MODE || p === gl.TEXTURE_COMPARE_FUNC);
  assert.deepEqual(shadow, [[gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE], [gl.TEXTURE_COMPARE_FUNC, gl.GEQUAL]]);
  engine.destroy();
});

test('webgl2 shadows: nothing moving draws nothing; a moved, spawned, hidden or despawned caster redraws only its views', async () => {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { dynamicCapacity: 4 });
  const sh = glScene(scene).shadows;
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 10, 0, 0, 0);
  let now = 0;
  engine.frame(scene, camera, (now += 16));
  const frame = (): number => {
    fake.calls.length = 0;
    engine.frame(scene, camera, (now += 16));
    return engine.stats.shadowPasses;
  };
  assert.equal(frame(), 0, 'a second frame with nothing moved draws no view');
  assert.equal(engine.stats.shadowDraws, 0);
  assert.deepEqual(fake.named('polygonOffset'), []);
  // A crate spawned near the point light: the point light's faces that see it, and the cascades.
  const h = scene.add('crate');
  h.position.set(2, 0.5, 2.6);
  const spawned = frame();
  assert.ok(spawned > 0 && spawned < sh.viewCount, `${spawned} views redrawn`);
  assert.equal(frame(), 0);
  h.position.set(2.2, 0.5, 2.6);
  assert.ok(frame() > 0, 'moved');
  assert.equal(frame(), 0);
  h.visible = false;
  assert.ok(frame() > 0, 'hidden');
  assert.equal(frame(), 0);
  h.visible = true;
  assert.ok(frame() > 0, 'shown');
  h.remove();
  assert.ok(frame() > 0, 'despawned');
  assert.equal(frame(), 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.equal(fake.live.size, 0);
});

test('webgl2 shadows: a view never fitted samples as lit (a light idle from the start), not 0 / 0', async () => {
  const { fake, engine } = await start();
  const c = content();
  const scene = await engine.createScene({ ...c, lights: c.lights!.map((l, i) => (i === 0 ? { ...l, layer: 1 } : l)) });
  scene.setLayerIntensity(1, 0);
  const sh = glScene(scene).shadows, camera = engine.createCamera();
  lookAt(camera, 0, 6, 10, 0, 0, 0);
  engine.frame(scene, camera, 0);
  assert.equal(sh.liveValid[0], 0, 'the idle spot is not drawn');
  const m = Array.from(frameFloats(fake).subarray(F_SHADOW_MATRICES, F_SHADOW_MATRICES + 16));
  assert.deepEqual(m, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1], 'every point to depth 1 at w 1: lit');
  scene.setLayerIntensity(1, 1);
  engine.frame(scene, camera, 16);
  assert.equal(sh.liveValid[0], 1);
  assert.notEqual(frameFloats(fake)[F_SHADOW_MATRICES + 14], 1, 'fitted once the light contributes');
  engine.destroy();
});

test('a shadowed light hidden at load keeps its view through activation and changes on both backends', async () => {
  async function check(engine: Engine) {
    try {
      const c = content();
      const scene = await engine.createScene({ ...c, lights: [{ ...c.lights![0], visible: false }] });
      const camera = engine.createCamera(), spot = scene.lights[0];
      lookAt(camera, 0, 6, 10, 0, 0, 0);
      engine.frame(scene, camera, 0);
      assert.equal(engine.stats.shadowViews, 1);
      assert.equal(engine.stats.shadowPasses, 0);
      spot.visible = true;
      engine.frame(scene, camera, 16);
      assert.ok(engine.stats.shadowPasses > 0);
      spot.set({ castShadows: false });
      engine.frame(scene, camera, 32);
      assert.equal(engine.stats.shadowPasses, 0);
      spot.set({ castShadows: true });
      spot.position.x += 1;
      engine.frame(scene, camera, 48);
      assert.ok(engine.stats.shadowPasses > 0);
    } finally {
      engine.destroy();
    }
  }
  await check((await start()).engine);
  const gpu = installFakeWebGpu();
  try { await check(await createEngine(gpu.canvas, { tier: 'high' })); }
  finally { gpu.restore(); }
});

// Last: it installs WebGPU's globals, which the tests above run without.
test('webgl2 shadows: the cascades fit against the same static box as the WebGPU scene (StaticWorld.bounds)', async () => {
  const { engine } = await start();
  const first = await engine.createScene(content());
  const glBounds = Array.from(glScene(first).shadows.bounds);
  engine.destroy();
  const webgpu = installFakeWebGpu();
  const gpu = await createEngine(webgpu.canvas, { tier: 'high' });
  const gpuScene = await gpu.createScene(content());
  const internal = gpuScene.internal;
  assert.equal(internal.backend, 'webgpu');
  const gpuBounds = Array.from(internal.backend === 'webgpu' ? internal.world.bounds : []);
  assert.deepEqual(glBounds, gpuBounds);
  assert.ok(glBounds[3] - glBounds[0] >= 16, 'the floor spans the box');
  gpu.destroy();
});

/** The frame's copies of cached depth (the renderer's own blits copy colour). */
const depthCopies = (fake: FakeGl) => fake.named('blitFramebuffer').filter(c => c[9] === fake.gl.DEPTH_BUFFER_BIT);

/** A scene with one mover under the point light, its frames after the first with the calls they made. */
async function withMover() {
  const { fake, engine } = await start();
  const scene = await engine.createScene(content(), { dynamicCapacity: 4, editable: true });
  const sh = glScene(scene).shadows, camera = engine.createCamera();
  lookAt(camera, 0, 6, 10, 0, 0, 0);
  let now = 0;
  const frame = (): void => {
    fake.calls.length = 0;
    engine.frame(scene, camera, (now += 16));
  };
  frame();
  const still = engine.stats.shadowBytes;
  // The content is far below the cost rule.
  sh.cache!.force = true;
  const mover = scene.add('crate');
  mover.position.set(2, 0.5, 2.6);
  frame();
  let x = 2;
  /** One frame with the mover somewhere new. */
  const move = (): void => {
    mover.position.set((x += 0.05), 0.5, 2.6);
    frame();
  };
  return { fake, engine, scene, sh, camera, frame, move, still, mover };
}

test('webgl2 shadow cache: made for the first mover, then only the movers are drawn over a copy of the still depth', async () => {
  const { fake, engine, sh, move, still } = await withMover();
  assert.equal(engine.stats.shadowBytes, 2 * still, 'a second atlas');
  assert.ok(depthCopies(fake).length > 0);
  const filled = engine.stats.shadowStaticRenders;
  move();
  assert.ok(filled > 0);
  assert.equal(engine.stats.shadowStaticRenders, 0, 'no still caster is drawn again');
  assert.ok(depthCopies(fake).length > 0);
  const cached = engine.stats.shadowDraws;
  sh.cache!.on = false;
  move();
  assert.deepEqual(depthCopies(fake), []);
  assert.ok(engine.stats.shadowDraws > cached, `${engine.stats.shadowDraws} draws without the cache, ${cached} with it`);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.equal(fake.live.size, 0);
});

test('webgl2 shadow cache: a view whose static depth went stale draws everything straight into the atlas', async () => {
  const { fake, engine, scene, move } = await withMover();
  const edit = scene.edit();
  edit.addStatics([{ mesh: 1, position: [2, 0, 3] }]);
  const done = edit.commit();
  let settled = false;
  void done.then(() => { settled = true; });
  // The frame that publishes the edit: the only one of these without a copy.
  let without = 0;
  for (let f = 0; f < 200 && !settled; f++) {
    move();
    if (depthCopies(fake).length === 0) without++;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  await done;
  move();
  if (depthCopies(fake).length === 0) { without++; move(); }
  assert.ok(without >= 1, 'the stale views drew directly');
  assert.ok(depthCopies(fake).length > 0, 'the cache fills again after');
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

test('webgl2 shadow cache: a driver that refuses the depth copy draws the still casters every time, with one warning', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { fake, engine, scene, sh, camera } = await withRefusal();
  assert.equal(sh.cache!.on, false);
  assert.equal(engine.stats.shadowBytes, sh.pageSize * sh.pageSize * sh.pages * 4, 'the cache was released');
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /refuses the copy of static shadow depth \(error 0x502\)/);
  fake.calls.length = 0;
  scene.add('crate').position.set(2.5, 0.5, 2.6);
  engine.frame(scene, camera, 1000);
  assert.deepEqual(depthCopies(fake), []);
  assert.ok(engine.stats.shadowStaticRenders > 0);
  engine.destroy();
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(fake.live.size, 0);
});

/** As withMover, on a context whose depth blit raises INVALID_OPERATION. */
async function withRefusal() {
  const { fake, engine } = await start();
  const gl = fake.gl as unknown as { getError(): number };
  // The error is raised from the copy on; the drain before it reads none.
  gl.getError = () => (depthCopies(fake).length > 0 ? 0x502 : 0);
  const scene = await engine.createScene(content(), { dynamicCapacity: 4 });
  const sh = glScene(scene).shadows, camera = engine.createCamera();
  lookAt(camera, 0, 6, 10, 0, 0, 0);
  engine.frame(scene, camera, 16);
  sh.cache!.force = true;
  scene.add('crate').position.set(2, 0.5, 2.6);
  engine.frame(scene, camera, 32);
  return { fake, engine, scene, sh, camera };
}

test('webgl2 shadow cache: a view uses it only while its still casters cost more than the copy, decided again by an edit', async () => {
  const { fake, engine } = await start();
  const c = content();
  // 80,000 triangles a ball, against some 580,000 for a tile of the high tier's side.
  const ball = sphere(0.3, 200, 201);
  const meshes = [...c.meshes, buildMesh({ name: 'ball', positions: ball.positions, indices: ball.indices })];
  const scene = await engine.createScene({ ...c, meshes }, { dynamicCapacity: 4, editable: true });
  const sh = glScene(scene).shadows, camera = engine.createCamera();
  lookAt(camera, 0, 6, 10, 0, 0, 0);
  let now = 0, x = 0;
  const mover = scene.add('crate');
  const move = (): void => {
    mover.position.set((x += 0.05), 0.5, 2);
    fake.calls.length = 0;
    engine.frame(scene, camera, (now += 16));
  };
  const commit = async (edit: ReturnType<typeof scene.edit>): Promise<void> => {
    const done = edit.commit();
    let settled = false;
    void done.then(() => { settled = true; });
    for (let f = 0; f < 200 && !settled; f++) { move(); await new Promise(resolve => setTimeout(resolve, 0)); }
    await done;
    move();
    move();
  };
  move();
  move();
  const bytes = engine.stats.shadowBytes;
  assert.equal(sh.cache!.texture, null, 'no view passes, no second atlas');
  assert.deepEqual(depthCopies(fake), []);
  const heavy = scene.edit();
  heavy.addStatics(Array.from({ length: 40 }, (_, i) => ({ mesh: 2, position: [(i % 8) * 0.4 - 1.5, 0.5, Math.floor(i / 8) * 0.4], group: 2 })));
  await commit(heavy);
  assert.ok(sh.cache!.use.includes(1));
  assert.equal(engine.stats.shadowBytes, 2 * bytes);
  assert.ok(depthCopies(fake).length > 0);
  const light = scene.edit();
  light.removeStatics(2);
  await commit(light);
  assert.ok(!sh.cache!.use.includes(1), sh.cache!.use.join(''));
  assert.deepEqual(depthCopies(fake), []);
  engine.destroy();
  assert.equal(fake.live.size, 0);
});

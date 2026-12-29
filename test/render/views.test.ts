// Camera views on WebGPU (views-webgpu.ts, Engine.prepareViews / frameViews), on the fake WebGPU: masks pick what each
// view draws and picks, statics keep their bits apart, a list is checked against its targets and released back to
// the memory it started from, a frame runs the update once, and WebGL 2 needs float colour for view targets.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** A unit quad in x-y at z 0, facing +z. */
function quad(name: string, material = 0): MeshDesc {
  const stride = 24, vertices = new Uint8Array(4 * stride), dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * stride, u * 65535, true);
    dv.setUint16(k * stride + 2, v * 65535, true);
    dv.setUint16(k * stride + 6, 65535, true);
    dv.setInt16(k * stride + 12, 32767, true);
  });
  return {
    name, layout: 'static', vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  } as unknown as MeshDesc;
}

const PLAIN: MaterialDesc = { name: 'plain', color: [1, 1, 1] };
const SCREEN: MaterialDesc = { name: 'screen', color: [0, 0, 0], emissive: [1, 1, 1], emissiveTexture: 0 };

function content(statics: SceneContent['statics'] = [], withTarget = false, pick = false): SceneContent {
  return {
    meshes: [{ ...quad('q'), pick }, quad('screen', 1)],
    textures: withTarget ? [{ name: 'map', usage: 'emissive', target: { width: 64, height: 32 } }] : [],
    materials: withTarget ? [PLAIN, SCREEN] : [PLAIN, PLAIN],
    statics, lights: [],
  } as unknown as SceneContent;
}

async function engineOn(fake: ReturnType<typeof installFakeWebGpu>) {
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0.5, 0.5, 3, 0.5, 0.5, 0);
  return { engine, camera };
}

test('a camera mask draws the statics and instances whose bits it admits; statics of other bits get chunks of their own', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, camera } = await engineOn(fake);
    const scene = await engine.createScene(content([{ mesh: 0, position: [0, 0, 0] }, { mesh: 0, position: [0.2, 0, 0], visibility: 2 }]), { mergeStatics: false });
    scene.add('q', { position: [0, 0.1, 0] });
    scene.add('q', { position: [0.1, 0.1, 0], visibility: 4 });
    engine.frame(scene, camera, 0);
    const all = { statics: engine.stats.staticDraws, dynamic: engine.stats.dynamicDraws, chunks: engine.stats.chunks };
    assert.equal(all.chunks, 2, 'the static with bits 2 has a chunk of its own');
    const list = async (mask: number) => engine.prepareViews(scene, [{ camera, mask }]);
    const counts = async (mask: number) => {
      const views = await list(mask);
      engine.frameViews(scene, views, 16);
      const out = [engine.stats.staticDraws, engine.stats.dynamicDraws];
      views.release();
      return out;
    };
    assert.deepEqual(await counts(0xffffffff), [all.statics, all.dynamic]);
    assert.deepEqual(await counts(1), [1, 1], 'the default bit only');
    assert.deepEqual(await counts(2), [1, 0], 'the static with bits 2 alone');
    assert.deepEqual(await counts(4), [0, 1], 'the instance with bits 4 alone');
    assert.deepEqual(await counts(0), [0, 0], 'a zero mask draws nothing');
    assert.throws(() => scene.add('q', { visibility: 0 }), /visibility 0 is not a non-zero 32-bit integer/);
    await assert.rejects(engine.createScene(content([{ mesh: 0, visibility: 0 }])), /static 0: visibility 0/);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('an editable scene keeps its statics\' visibility bits through edits and its view targets as built', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, camera } = await engineOn(fake);
    // The screen (mesh 1) samples the map target; a static with bits 2 has a chunk of its own, as without edits.
    const scene = await engine.createScene(content([{ mesh: 0, position: [0, 0, 0] }, { mesh: 0, position: [0.2, 0, 0], visibility: 2 }, { mesh: 1, position: [3, 0, 0] }], true),
      { editable: true, mergeStatics: false });
    const counts = async (mask: number): Promise<number> => {
      const views = await engine.prepareViews(scene, [{ camera, mask }]);
      engine.frameViews(scene, views, 16);
      const n = engine.stats.staticDraws;
      views.release();
      return n;
    };
    const publish = async (stage: (e: ReturnType<typeof scene.edit>) => void): Promise<void> => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      for (let k = 0; k < 4; k++) { await new Promise((r) => setImmediate(r)); engine.frame(scene, camera, 16 * (k + 2)); }
      await done;
    };
    engine.frame(scene, camera, 0);
    assert.equal(await counts(2), 1, 'the build\'s static with bits 2 alone');
    // An edit adds a static with bits 4: its chunk keeps them, so a mask of 4 draws it alone and 2 still draws the other.
    await publish((e) => e.addStatics([{ mesh: 0, position: [0.4, 0, 0], visibility: 4 }]));
    assert.equal(await counts(4), 1, 'the edit\'s static with bits 4 alone');
    assert.equal(await counts(2), 1);
    // An edit may add what samples the target: its materials are recorded as the build's are, and its statics give the
    // view planner their visibility bits, as a spawned instance does.
    const dynamic = scene.internal.dynamic, version = dynamic.targetBitsVersion;
    let glow = -1;
    await publish((e) => {
      glow = e.addMaterials([{ name: 'screen2', emissiveTexture: 0, emissive: [1, 1, 1] }, { name: 'matte' }]);
      e.addStatics([{ mesh: 1, position: [5, 0, 0], visibility: 8 }, { mesh: 0, position: [6, 0, 0], materials: [glow], visibility: 16 },
        { mesh: 0, position: [7, 0, 0], materials: [glow + 1], visibility: 32 }]);
    });
    const slot = (i: number): number => scene.internal.materialSlot![i];
    assert.deepEqual([dynamic.targetMaterials![slot(glow)], dynamic.targetMaterials![slot(glow + 1)]], [1, 0]);
    assert.equal(dynamic.targetBits[0] & (8 | 16 | 32), 8 | 16, 'the two that draw with a sampling material');
    assert.notEqual(dynamic.targetBitsVersion, version);
    // The target itself stays the scene's.
    const edit = scene.edit();
    assert.throws(() => edit.release({ textures: [0] }), /texture 0/);
    edit.abort();
    assert.throws(() => scene.edit().addStatics([{ mesh: 0, visibility: 0 }]), /visibility 0/);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' a material reusing a released screen slot does not sample the old view target', async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high' });
    try {
      const scene = await engine.createScene({ ...content([], true), meshes: [quad('q')] }, { editable: true });
      const camera = engine.createCamera();
      const views = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }]);
      const remove = scene.edit();
      remove.release({ materials: [1] });
      await remove.commit();
      const add = scene.edit();
      const first = add.addMaterials([{ name: 'recycled' }, { name: 'extra' }]);
      await add.commit();
      const dynamic = scene.internal.dynamic;
      const version = dynamic.targetBitsVersion;
      scene.add(0, { materials: [first], visibility: 1 });
      engine.frameViews(scene, views, 16);
      scene.add(0, { materials: [first + 1], visibility: 1 });
      engine.frameViews(scene, views, 32);
      assert.equal(dynamic.targetBitsVersion, version, 'neither ordinary material is a new sampler');
    } finally { engine.destroy(); fake?.restore(); }
  });
}

test('one view of the whole canvas draws what frame draws; a frame of views runs the update once', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, camera } = await engineOn(fake);
    const scene = await engine.createScene(content([{ mesh: 0 }]), { mergeStatics: false });
    for (let k = 0; k < 3; k++) scene.add('q', { position: [k * 0.2, 0, 0] });
    // The effects nobody asked for are issued after the first frame, one pipeline a frame: let them all go out first.
    for (let f = 0; f < 8; f++) engine.frame(scene, camera, f);
    const pipelines = engine.stats.pipelines, draws = engine.stats.drawCalls;
    const views = await engine.prepareViews(scene, [{ camera }]);
    let updates = 0;
    engine.frameViews(scene, views, 16, () => { updates++; });
    assert.equal(updates, 1);
    assert.equal(engine.stats.drawCalls, draws);
    assert.equal(engine.stats.pipelines, pipelines, 'a view compiles nothing of its own');
    // Two views: the update still runs once, each view draws.
    const split = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 32, height: 48 } },
      { camera, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    engine.frameViews(scene, split, 32, () => { updates++; });
    assert.equal(updates, 2);
    assert.equal(engine.stats.drawCalls, 2 * draws);
    assert.deepEqual(split.rects, [{ x: 0, y: 0, width: 32, height: 48 }, { x: 32, y: 0, width: 32, height: 48 }]);
    // A cut restarts one view's history only.
    engine.frameViews(scene, split, 48);
    split.cut(0);
    assert.deepEqual([split.framesSince(0), split.framesSince(1)], [0, 2]);
    engine.frameViews(scene, split, 64);
    assert.deepEqual([split.framesSince(0), split.framesSince(1)], [1, 3]);
    assert.equal(engine.stats.lateCompiles, 0);
    views.release(); split.release();
    assert.throws(() => engine.frameViews(scene, split, 80), /released/);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: view counters include the first camera's uploads and each camera's visibility`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high' });
    try {
      const scene = await engine.createScene(content());
      const camera = engine.createCamera();
      lookAt(camera, 0.5, 0.5, 3, 0.5, 0.5, 0);
      const a = scene.add('q'), b = scene.add('q', { visibility: 2 });
      scene.add('q', { position: [1000, 0, 0] });
      engine.frame(scene, camera, 0);
      let time = 0;
      for (const masks of [[1, 3], [3, 1]]) {
        const views = await engine.prepareViews(scene, masks.map(mask => ({ camera, mask })));
        engine.frameViews(scene, views, time += 16);
        const baseline = engine.stats.uploadBytes;
        a.position.x += 0.01;
        b.position.x += 0.01;
        engine.frameViews(scene, views, time += 16);
        const s = engine.stats;
        assert.equal(s.dynamicMoved, 2);
        assert.equal(s.uploadBytes - baseline, 64);
        assert.equal(s.dynamicVisible, 3);
        assert.equal(s.culled, 2);
        assert.equal(s.dynamicTriangles, 6);
        engine.frameViews(scene, views, time += 16);
        assert.equal(s.dynamicMoved, 0);
        views.release();
      }
    } finally { engine.destroy(); fake?.restore(); }
  });

  test(`${backend}: a camera cut after a portal restarts TAA without resetting other prepared views`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      engine.post.taa = true;
      const scene = await engine.createScene(content([{ mesh: 0 }], true), { mergeStatics: false });
      const camera = engine.createCamera(), portal = engine.createCamera();
      lookAt(camera, 0.5, 0.5, 3, 0.5, 0.5, 0);
      lookAt(portal, 1, 2, 3, 0.5, 0.5, 0);
      const views = await engine.prepareViews(scene, [{ camera: portal, destination: 0 }, { camera }]);
      let updates = 0;
      const step = (): void => { updates++; };
      const taa = engine.stats.taa;
      engine.frame(scene, camera, 0, step);
      engine.frame(scene, camera, 16, step);
      assert.equal(taa.historyFrames, 1);
      engine.frameViews(scene, views, 32, step);
      // A prepared view has its own counter. The single-camera history stays parked until explicitly cut.
      assert.equal(taa.historyFrames, 1);
      views.cut(0);
      engine.frameViews(scene, views, 48, step);
      engine.cut();
      engine.frame(scene, camera, 64, step);
      assert.equal(taa.historyFrames, 0, 'returning to the same camera must not reuse the pre-portal shot');
      engine.frame(scene, camera, 80, step);
      assert.equal(taa.historyFrames, 1);
      assert.deepEqual([views.framesSince(0), views.framesSince(1)], [1, 2]);
      assert.equal(updates, 6);
      assert.equal(engine.stats.lateCompiles, 0);
      views.release();
      scene.destroy();
    } finally {
      engine.destroy();
      fake?.restore();
    }
  });
}

test('a view target read through the sheen colour map or a hook texture is a sample as the base colour is', async () => {
  const shows: [string, MaterialDesc, object][] = [
    ['sheen', { name: 'screen', sheen: { color: [1, 1, 1], colorTexture: 0, roughness: 0.5 } } as MaterialDesc, {}],
    ['hook', { name: 'screen', hook: 'show', hookTextures: { feed: 0 } }, {
      hooks: [{ name: 'show', textures: ['feed'], wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSample(feed, hookSampler, s.uv).rgb; return o; }' }],
    }],
  ];
  for (const [through, material, options] of shows) {
    const fake = installFakeWebGpu();
    // Room for a material's maps beyond the base ones; the fake adapter names no limit, so the sheen would be left out.
    (await navigator.gpu.requestAdapter() as unknown as { limits: Record<string, number> }).limits.maxSampledTexturesPerShaderStage = 16;
    try {
      const { engine, camera } = await engineOn(fake);
      const scene = await engine.createScene({ ...content([], true), textures: [{ name: 'map', usage: 'color', target: { width: 64, height: 32 } }], materials: [PLAIN, material] } as SceneContent, options);
      scene.add('screen', { visibility: 4 });
      engine.frame(scene, camera, 0);
      // Without the note the plan would not know: the view would read the texture it draws into, and no resolve would precede a later reader.
      await assert.rejects(engine.prepareViews(scene, [{ camera, destination: 0 }]), /view 0 samples target 0, which it draws into/, through);
      await assert.rejects(engine.prepareViews(scene, [{ camera, mask: 4 }, { camera, destination: 0, mask: 1 }]), /view 0 samples target 0, which view 1 draws later/, through);
      scene.destroy();
      engine.destroy();
    } finally {
      fake.restore();
    }
  }
});

test('a list is checked against its targets, and its resources go back when it is released or its scene is', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, camera } = await engineOn(fake);
    const scene = await engine.createScene(content([], true));
    // The screen samples the map: a view drawing the map may not see it.
    scene.add('screen', { visibility: 4 });
    engine.frame(scene, camera, 0);
    await assert.rejects(engine.prepareViews(scene, [{ camera, destination: 0 }]), /view 0 samples target 0, which it draws into/);
    await assert.rejects(engine.prepareViews(scene, [{ camera, mask: 4 }, { camera, destination: 0, mask: 1 }]), /view 0 samples target 0, which view 1 draws later/);
    await assert.rejects(engine.prepareViews(scene, [{ camera, rect: { x: 600, y: 0, width: 100, height: 10 } }]), /does not lie inside the canvas/);
    const before = { targets: engine.stats.targetBytes, buffers: engine.stats.bufferBytes, textures: engine.stats.textureBytes };
    const views = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }, { camera, mask: 5 }]);
    engine.frameViews(scene, views, 16);
    assert.ok(engine.stats.targetBytes > before.targets, 'the views made targets');
    views.release();
    assert.deepEqual({ targets: engine.stats.targetBytes, buffers: engine.stats.bufferBytes, textures: engine.stats.textureBytes }, before);
    // A scene released with a list still out releases it too.
    const again = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }, { camera, mask: 5 }]);
    engine.frameViews(scene, again, 32);
    scene.destroy();
    assert.equal(again.released, true);
    // An instance that starts sampling the map with bits the drawing view admits breaks the list before it draws.
    const scene2 = await engine.createScene(content([], true));
    const ok = await engine.prepareViews(scene2, [{ camera, destination: 0, mask: 1 }, { camera, mask: 5 }]);
    engine.frameViews(scene2, ok, 48);
    scene2.add('screen', { visibility: 1 });
    assert.throws(() => engine.frameViews(scene2, ok, 64), /view 0 samples target 0, which it draws into/);
    assert.equal(engine.stats.gpuErrors, 0);
    scene2.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

for (const change of ['canvas size', 'target sampler']) {
  test('WebGPU rechecks a change in ' + change + ' while preparing a view list', async () => {
    const fake = installFakeWebGpu();
    const { engine, camera } = await engineOn(fake);
    try {
      const scene = await engine.createScene(content([], true));
      const device = fake.device() as unknown as GPUDevice;
      const create = device.createBuffer.bind(device);
      let scheduled = false;
      // The first post buffer is made after planning but before the asynchronous pipeline work.
      device.createBuffer = desc => {
        if (!scheduled && desc.label === 'post') {
          scheduled = true;
          queueMicrotask(() => {
            if (change === 'canvas size') engine.resize(93, 51, 1);
            else scene.add('screen', { visibility: 1 });
          });
        }
        return create(desc);
      };
      const list = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }, { camera, mask: 5 }]);
      assert.ok(scheduled);
      if (change === 'canvas size') {
        engine.frameViews(scene, list, 16);
        assert.deepEqual(list.rects[1], { x: 0, y: 0, width: 93, height: 51 });
      } else {
        assert.throws(() => engine.frameViews(scene, list, 16), /view 0 samples target 0, which it draws into/);
        assert.equal(list.framesSince(0), 0);
      }
      list.release();
      scene.destroy();
    } finally { engine.destroy(); fake.restore(); }
  });
}

test('WebGL 2 restores canvas scissoring and output uniforms when a view fails to draw', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const gl = fake.gl;
  const engine = await createEngine(new FakeCanvas(gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const camera = engine.createCamera(), scene = await engine.createScene(content());
    const list = await engine.prepareViews(scene, [{ camera, rect: { x: 7, y: 1, width: 20, height: 24 } }]);
    const draw = gl.drawArrays.bind(gl);
    gl.drawArrays = (mode, first, count) => {
      if (fake.named('scissor').at(-1)?.[1] === 7) throw new Error('injected canvas draw failure');
      draw(mode, first, count);
    };
    assert.throws(() => engine.frameViews(scene, list, 16), /injected canvas draw failure/);
    gl.drawArrays = draw;
    const scissor = fake.calls.filter(([op, what]) => (op === 'enable' || op === 'disable') && what === gl.SCISSOR_TEST);
    assert.deepEqual(scissor.slice(-2).map(call => call[0]), ['enable', 'disable']);
    assert.deepEqual(fake.named('uniform2i').slice(-2).map(call => call.slice(-2)), [[7, 23], [0, 0]]);
    assert.deepEqual(fake.named('uniform1f').slice(-2).map(call => call.at(-1)), [48, 0]);
    engine.frame(scene, camera, 32);
  } finally { engine.destroy(); }
});

test('WebGL 2 releases partial view framebuffers when allocation fails', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const camera = engine.createCamera(), scene = await engine.createScene(content());
    const retained = await engine.prepareViews(scene, [{ camera }]);
    const live = () => [...fake.live].filter(o => o.kind === 'Framebuffer');
    const before = live(), create = fake.gl.createFramebuffer.bind(fake.gl);
    for (const failAt of [1, 3, 5, 8]) {
      let calls = 0;
      fake.gl.createFramebuffer = (() => ++calls === failAt ? null : create()) as typeof create;
      await assert.rejects(engine.prepareViews(scene, [{ camera }, { camera }]), /view framebuffer/);
      assert.deepEqual(live(), before);
    }
    fake.gl.createFramebuffer = create;
    engine.frameViews(scene, retained, 16);
    assert.equal(retained.framesSince(0), 1);
    retained.release();
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally { engine.destroy(); }
});

test('a pick through a mask skips the placements it does not admit', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine } = await engineOn(fake);
    const scene = await engine.createScene(content([{ mesh: 0, position: [0, 0, 0], visibility: 2 }], false, true), { mergeStatics: false });
    const near = scene.add('q', { position: [0, 0, 1], visibility: 4 });
    const hit = createMeshHit();
    const ray = new Float32Array([0.5, 0.5, 5, 0, 0, -1]);
    assert.equal(scene.pick(ray, hit), true);
    assert.ok(hit.object === near, 'every bit: the nearer instance');
    assert.equal(scene.pick(ray, hit, 2), true);
    assert.ok(hit.object === null, 'bits 2: the static behind it');
    assert.equal(scene.pick(ray, hit, 1), false, 'bit 1: neither');
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('view target limits reflect the active device and reject invalid sizes and usage before drawing', async () => {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureSize: 4096 }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'low' });
    try {
      const limit = backend === 'webgpu' ? 16384 : 4096;
      assert.equal(engine.caps.viewTargetMaxSize, limit);
      const target = (width: number, height: number, usage: 'color' | 'normal' = 'color') =>
        engine.createScene({ ...content(), textures: [{ name: 'portal', usage, target: { width, height } }] });
      const scene = await target(limit, 1);
      scene.destroy();
      for (const [w, h] of [[limit + 1, 16], [1, 0], [1, 1.5]]) {
        await assert.rejects(target(w, h), new RegExp(`portal: view target .*1 to ${limit} whole pixels`));
      }
      await assert.rejects(target(64, 64, 'normal'), /portal: a view target is sampled as color or emissive/);
    } finally {
      engine.destroy();
      fake?.restore();
    }
  }
});

test('WebGL 2 draws camera views and view targets with float colour targets, and refuses a target without them', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = glEngine.createCamera(), map = glEngine.createCamera();
    lookAt(camera, 0.5, 0.5, 3, 0.5, 0.5, 0);
    lookAt(map, 0.5, 3, 0.5, 0.5, 0, 0.5);
    // The screen sampling the map target has bits 2, which the map's own camera leaves out.
    // Unmerged, as on WebGPU above: the instance spawns the static's mesh.
    const scene = await glEngine.createScene(content([{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0.2, 0, 0], visibility: 2 }], true), { mergeStatics: false });
    scene.add('q', { position: [0.1, 0.1, 0], visibility: 4 });
    glEngine.frame(scene, camera, 0);
    const before = glEngine.stats.targetBytes;
    const views = await glEngine.prepareViews(scene, [
      { camera: map, destination: 0, mask: 1 },
      { camera, rect: { x: 0, y: 0, width: 32, height: 48 }, mask: 1 | 2 },
      { camera, rect: { x: 32, y: 0, width: 32, height: 48 }, mask: 4 },
    ]);
    glEngine.frameViews(scene, views, 16);
    glEngine.frameViews(scene, views, 32);
    // Each view drew what its mask admits: the map the plain static, the left view both statics, the right the instance.
    assert.equal(glEngine.stats.dynamicDraws, 1 + 2 + 1);
    assert.equal(views.framesSince(1), 2);
    assert.ok(glEngine.stats.targetBytes > before, 'the views made targets of their own');
    views.release();
    assert.equal(glEngine.stats.targetBytes, before, 'their release gives the bytes back');
    scene.destroy();
  } finally {
    glEngine.destroy();
  }
  const plain = createFakeGl({ extensions: [] });
  const plainEngine = await createEngine(new FakeCanvas(plain.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    assert.equal(plainEngine.caps.viewTargetMaxSize, 0);
    const fallback = await plainEngine.createScene(content());
    fallback.destroy();
    await assert.rejects(plainEngine.createScene(content([], true)), /a view target needs float colour targets \(EXT_color_buffer_float\)/);
  } finally {
    plainEngine.destroy();
  }
});

test('lazyViews: first prepare calls racing each other make the views once, and every list goes to them', async () => {
  const { lazyViews } = await import('../../src/render/backend.ts');
  let made = 0, prepared = 0, rendered = 0;
  let resolve: (m: { tag: string }) => void = () => {};
  const loading = new Promise<{ tag: string }>((r) => { resolve = r; });
  const views = lazyViews(() => loading, (m) => {
    made++;
    return {
      prepare: async () => ({ plan: { rects: [] }, released: false, by: m.tag, n: ++prepared }) as never,
      render: () => { rendered++; },
      release: () => {},
    };
  });
  const a = views.prepare(null as never, []), b = views.prepare(null as never, []);
  resolve({ tag: 'module' });
  const [la, lb] = await Promise.all([a, b]);
  assert.equal(made, 1, 'one views for both first calls');
  assert.equal(prepared, 2);
  views.render(la, null as never);
  views.render(lb, null as never);
  assert.equal(rendered, 2);
  await views.prepare(null as never, []);
  assert.equal(made, 1, 'and none later');
});

test('WebGL 2: two view lists prepared at once on first use both draw and give their bytes back', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = glEngine.createCamera();
    lookAt(camera, 0.5, 0.5, 3, 0.5, 0.5, 0);
    const scene = await glEngine.createScene(content([{ mesh: 0, position: [0, 0, 0] }], true), { mergeStatics: false });
    glEngine.frame(scene, camera, 0);
    const before = glEngine.stats.targetBytes;
    const [left, right] = await Promise.all([
      glEngine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }]),
      glEngine.prepareViews(scene, [{ camera, rect: { x: 32, y: 0, width: 32, height: 48 } }]),
    ]);
    glEngine.frameViews(scene, left, 16);
    glEngine.frameViews(scene, right, 32);
    assert.equal(left.framesSince(0), 1);
    assert.equal(right.framesSince(0), 1);
    left.release();
    right.release();
    assert.equal(glEngine.stats.targetBytes, before, 'both lists give their bytes back');
    scene.destroy();
  } finally {
    glEngine.destroy();
  }
});

test('an edit cannot add or replace a view target texture', async () => {
  const { editDescChecks } = await import('../../src/render/edit-checks.ts');
  assert.throws(() => editDescChecks().texture({ name: 't', target: { width: 64, height: 64 } } as never, 3), /texture 3: .*cannot be a view target/);
});

test('every frame draws its visible chunks nearest the eye first, from last frame\'s order', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine } = await engineOn(fake);
    const n = 64;
    const statics = Array.from({ length: n }, (_, i) => ({ mesh: 0, position: [i * 8, 0, 0] }));
    const scene = await engine.createScene(content(statics as SceneContent['statics']), { mergeStatics: false, chunkSize: 4 });
    type Internal = { vis: { visible: Int32Array; visibleCount: number }; chunkCenter: Float32Array; chunkSortShifts: number };
    const internal = (scene as unknown as { internal: Internal }).internal;
    const cam = engine.createCamera();
    // The eye walks along the row 60 m to its side, looking across it, so which chunk is nearest changes from frame to
    // frame.
    for (let f = 0; f < 41; f++) {
      const x = 40 + f * 11;
      lookAt(cam, x, 2, 60, x, 0, -600);
      engine.frame(scene, cam, f * 16);
      const list = [...internal.vis.visible.subarray(0, internal.vis.visibleCount)];
      assert.ok(list.length > 4, `frame ${f}: the camera sees part of the row`);
      const d = list.map((c) => Math.hypot(internal.chunkCenter[c * 3] - x, internal.chunkCenter[c * 3 + 1] - 2, internal.chunkCenter[c * 3 + 2] - 60));
      for (let i = 1; i < d.length; i++) assert.ok(d[i - 1] <= d[i], `frame ${f}: chunk ${list[i]} at ${d[i]} after one at ${d[i - 1]}`);
    }
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('each view keeps its own chunk order: two far-apart cameras in turn sort in linear time, the scene\'s order untouched', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine } = await engineOn(fake);
    const n = 64;
    const statics = Array.from({ length: n }, (_, i) => ({ mesh: 0, position: [i * 8, 0, 0] }));
    const scene = await engine.createScene(content(statics as SceneContent['statics']), { mergeStatics: false, chunkSize: 4 });
    const internal = (scene as unknown as { internal: { chunkSortShifts: number; nearOrder: Int32Array; nearCount: number; world: { chunkCount: number } } }).internal;
    assert.equal(internal.world.chunkCount, n);
    // A at the row's low end looking along it, B at its high end looking back: each one's order is the other's reversed.
    const a = engine.createCamera(), b = engine.createCamera();
    lookAt(a, -40, 2, 0, 600, 0, 0);
    lookAt(b, n * 8 + 40, 2, 0, -600, 0, 0);
    engine.frame(scene, a, 0);
    const own = Int32Array.from(internal.nearOrder.subarray(0, internal.nearCount));
    const views = await engine.prepareViews(scene, [
      { camera: a, rect: { x: 0, y: 0, width: 32, height: 48 } },
      { camera: b, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    // The first frame turns B's copy of A's order round (quadratic once); after it each view's order is its own.
    engine.frameViews(scene, views, 16);
    const perFrame: number[] = [];
    for (let f = 0; f < 6; f++) {
      const before = internal.chunkSortShifts;
      engine.frameViews(scene, views, 32 + f * 16);
      perFrame.push(internal.chunkSortShifts - before);
    }
    // A shared order re-sorted between the cameras moves about n² / 2 = 2048 entries per view; each its own, none.
    assert.ok(perFrame.every((s) => s <= n), `moves per frame ${perFrame.join(', ')}`);
    assert.deepEqual([...internal.nearOrder.subarray(0, internal.nearCount)], [...own], 'frame()\'s order is left as frame() left it');
    const before = internal.chunkSortShifts;
    engine.frame(scene, a, 200);
    assert.equal(internal.chunkSortShifts - before, 0, 'and frame() finds it sorted for its camera');
    assert.equal(engine.stats.lateCompiles, 0);
    views.release();
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a view with volumes: false marches none, the other views do, and the flag turns back without a compile', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, camera } = await engineOn(fake);
    (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    const scene = await engine.createScene(content([{ mesh: 0 }], true), {
      volumes: [{
        size: { width: 2, height: 2, depth: 2 }, position: [0.5, 0.5, 0], halfSize: [1, 1, 1],
        medium: { scattering: [0, 0, 0], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
      }],
    });
    let marches = 0;
    const device = fake.device() as unknown as GPUDevice, createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (...args) => {
      const encoder = createEncoder(...args), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (d) => { if (d.label === 'volume march') marches++; return begin(d); };
      return encoder;
    };
    const mirror = { camera, destination: 0, volumes: false };
    const views = await engine.prepareViews(scene, [mirror, { camera }]);
    let time = 0;
    const frame = (): number => { marches = 0; engine.frameViews(scene, views, time += 16); return marches; };
    for (let f = 0; f < 4; f++) frame();
    const pipelines = engine.stats.pipelines;
    assert.equal(frame(), 1, 'the canvas view alone');
    mirror.volumes = true;
    assert.equal(frame(), 2, 'both views');
    mirror.volumes = false;
    assert.equal(frame(), 1);
    assert.equal(engine.stats.pipelines, pipelines);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally { fake.restore(); }
});

test('camera views grade with the engine\'s colour table: a view list makes none of its own, and a new table reaches them', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, camera } = await engineOn(fake);
    const scene = await engine.createScene(content());
    const device = fake.device() as unknown as { createTexture(d: GPUTextureDescriptor): GPUTexture; createBindGroup(d: GPUBindGroupDescriptor): GPUBindGroup };
    const make = device.createTexture.bind(device), tables: GPUTextureDescriptor[] = [];
    device.createTexture = (d) => { if (d.label === 'colour lut') tables.push(d); return make(d); };
    const views = await engine.prepareViews(scene, [{ camera }, { camera }]);
    engine.frameViews(scene, views, 16);
    assert.equal(tables.length, 0);
    engine.setColorLut({ size: 4, data: new Uint8Array(256).fill(128) });
    engine.frameViews(scene, views, 32);
    views.release();
    const again = await engine.prepareViews(scene, [{ camera }]);
    engine.frameViews(scene, again, 48);
    assert.equal(tables.length, 1, 'the engine\'s own, at the new size');
    again.release();
    assert.deepEqual([fake.misuse, engine.stats.gpuErrors], [[], 0]);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

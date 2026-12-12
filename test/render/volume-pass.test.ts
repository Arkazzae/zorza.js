// The WebGPU volume pass (src/render/volume-pass.ts) through createEngine on the fake WebGPU of fakes.ts. A scene whose
// blended items fade through its volume routes the pass on every frame, also before any volume is in view, and the
// scene depth is made readable only on frames that march: such a frame clears the coverage and binds no view of a
// texture made without TEXTURE_BINDING (the fake does not check usage; this file's device wrapper does, as WebGPU
// validation would). A camera view draws through a renderer of its own whose temporal antialiasing is off: its
// volume composite takes no history even when the canvas frame before it did. Canvas frames and views of other sizes
// keep their volume targets and groups, here and in the WebGL 2 pass (gl/volume-pass.ts) on the fake of fake-gl.ts.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type SceneContent, type Tier, type VolumeDesc } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';

const sprite = buildMesh({ name: 'sprite', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

function content(): SceneContent {
  return {
    meshes: [sprite],
    materials: [{ name: 'mist', unlit: true, alphaMode: 'blend', baseColorFactor: [0, 0, 0.8, 0.6], volumeFade: true }],
  };
}

function volume(z: number): VolumeDesc {
  return {
    size: { width: 2, height: 2, depth: 2 }, position: [0, 0, z], halfSize: [1, 1, 1],
    medium: { scattering: [0, 0, 0], extinction: 0.5, emission: [0.5, 0, 0] }, density: new Uint8Array(8).fill(200),
  };
}

/** One render pass or copy of a frame: its label, the pipelines it set, or the textures a copy reads and writes. */
interface Logged { label: string; pipelines: string[]; copy?: { from: string; to: string } }

interface Rig {
  fake: FakeWebGpu;
  engine: Engine;
  log: Logged[];
  /** Bind groups that reference a view of a texture created without TEXTURE_BINDING. */
  unreadable: string[];
  /** Bind groups and textures made so far. */
  made: { bindGroups: number; textures: number };
}

async function rig(tier: Tier, taa: boolean): Promise<Rig> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier, fixedDt: 1 / 60 });
  engine.post.taa = taa;
  engine.post.directOutput = false;
  const device = fake.device() as unknown as Record<string, (d: never) => unknown>;
  // The density grid is a 3D texture; the fake's limits have no 3D entry (WebGPU's default is 2048).
  (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
  const usage = new WeakMap<object, number>();
  const made = { bindGroups: 0, textures: 0 };
  const label = (o: unknown): string => (o as { label?: string } | null)?.label ?? '';
  const createTexture = device.createTexture.bind(device);
  device.createTexture = ((d: { usage: number }) => {
    made.textures++;
    const texture = createTexture(d as never) as object;
    usage.set(texture, d.usage);
    return texture;
  }) as never;
  const unreadable: string[] = [];
  const createBindGroup = device.createBindGroup.bind(device);
  device.createBindGroup = ((d: { label?: string; entries: { binding: number; resource: { texture?: object } }[] }) => {
    made.bindGroups++;
    for (const e of d.entries) {
      const texture = e.resource.texture;
      const used = texture === undefined ? undefined : usage.get(texture);
      if (used !== undefined && (used & GPUTextureUsage.TEXTURE_BINDING) === 0) {
        unreadable.push(`${d.label ?? 'bind group'} binding ${e.binding}: ${label(texture)}`);
      }
    }
    return createBindGroup(d as never);
  }) as never;
  const log: Logged[] = [];
  const createCommandEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (() => {
    const encoder = createCommandEncoder(undefined as never) as GPUCommandEncoder;
    const begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (desc: GPURenderPassDescriptor) => {
      const pass = begin(desc);
      const logged: Logged = { label: desc.label ?? '', pipelines: [] };
      log.push(logged);
      const setPipeline = pass.setPipeline.bind(pass);
      pass.setPipeline = (p: GPURenderPipeline) => { logged.pipelines.push(p.label); setPipeline(p); };
      return pass;
    };
    const copy = encoder.copyTextureToTexture.bind(encoder);
    encoder.copyTextureToTexture = ((from: GPUTexelCopyTextureInfo, to: GPUTexelCopyTextureInfo, size: GPUExtent3D) => {
      log.push({ label: 'copy', pipelines: [], copy: { from: label(from.texture), to: label(to.texture) } });
      copy(from, to, size);
    }) as GPUCommandEncoder['copyTextureToTexture'];
    return encoder;
  }) as never;
  return { fake, engine, log, unreadable, made };
}

const passes = (log: readonly Logged[], name: string): Logged[] => log.filter(p => p.label === name);

for (const tier of ['low', 'medium'] as const) {
  test(`${tier}: a fade scene's frames before its volume is in view clear the coverage and bind no unreadable depth`, async () => {
    const { fake, engine, log, unreadable } = await rig(tier, false);
    try {
      const scene = await engine.createScene(content(), { volumes: [volume(40)] });
      assert.equal(scene.volumeCaps?.fade, true);
      scene.spawn(0, { position: [0, 0, 0] });
      const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
      for (let frame = 0; frame < 2; frame++) {
        log.length = 0;
        engine.frame(scene, camera, frame * 16);
        assert.equal(passes(log, 'volume coverage clear').length, 1, `frame ${frame}: ${log.map(p => p.label).join()}`);
        assert.equal(passes(log, 'volume march').length, 0);
        assert.deepEqual(unreadable, [], `frame ${frame}`);
      }
      // The volume in view: the scene depth is made again readable, and the march and composite bind it.
      lookAt(camera, 0, 0, 45, 0, 0, 40);
      log.length = 0;
      engine.frame(scene, camera, 32);
      assert.equal(passes(log, 'volume coverage clear').length, 0);
      assert.equal(passes(log, 'volume march').length, 1, log.map(p => p.label).join());
      assert.equal(passes(log, 'volume composite').length, 1);
      // Out of view again: the coverage is cleared with the march targets kept.
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      log.length = 0;
      engine.frame(scene, camera, 48);
      assert.equal(passes(log, 'volume coverage clear').length, 1);
      assert.deepEqual(unreadable, []);
      assert.deepEqual(fake.misuse, []);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
    } finally {
      engine.destroy();
      fake.restore();
    }
  });
}

test('volumes split the main pass only on frames with something to draw over them', async () => {
  const { fake, engine, log, unreadable } = await rig('medium', false);
  try {
    const scene = await engine.createScene({
      meshes: [sprite],
      materials: [
        { name: 'wall', unlit: true, baseColorFactor: [0.2, 0.2, 0.2, 1] },
        { name: 'pane', unlit: true, alphaMode: 'blend', baseColorFactor: [0, 0, 0.8, 0.6] },
      ],
    }, { volumes: [volume(0)] });
    scene.spawn(0, { position: [0, 0, -3], materials: [0] });
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    const labels = (): string => log.map(p => p.label).join();
    const composites = (): string[] => passes(log, 'volume composite').flatMap(p => p.pipelines);
    // Nothing blended in view: the one main pass resolves, then the volume composites onto the resolved colour.
    engine.frame(scene, camera, 0);
    assert.deepEqual(log.map(p => p.label).filter(l => l.startsWith('forward') || l.startsWith('volume')),
      ['forward', 'volume march', 'volume composite'], labels());
    assert.ok(composites().every(label => label.includes('.composite.1.')), composites().join());
    assert.equal(engine.stats.opaqueColor, 0);
    // A blended item in front of it: the volume composites into part A's samples, before part B draws the item.
    const pane = scene.spawn(0, { position: [0, 0, 2], materials: [1] });
    log.length = 0;
    engine.frame(scene, camera, 16);
    assert.deepEqual(log.map(p => p.label).filter(l => l.startsWith('forward') || l.startsWith('volume')),
      ['forward A', 'volume march', 'volume composite', 'forward B'], labels());
    assert.ok(composites().every(label => label.includes('.composite.4.')), composites().join());
    // Gone again: back to the one pass, with no pipeline made after the scene.
    scene.despawn(pane);
    log.length = 0;
    engine.frame(scene, camera, 32);
    assert.deepEqual(log.map(p => p.label).filter(l => l.startsWith('forward') || l.startsWith('volume')),
      ['forward', 'volume march', 'volume composite'], labels());
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(unreadable, []);
    assert.deepEqual(fake.misuse, []);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('canvas frames and camera views of other sizes keep their volume targets and groups', async () => {
  const { fake, engine, log, unreadable, made } = await rig('high', true);
  try {
    const scene = await engine.createScene(content(), { volumes: [volume(0)] });
    scene.spawn(0, { position: [0, 0, -3] });
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    const views = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 16, height: 48 } },
      { camera, rect: { x: 16, y: 0, width: 48, height: 48 } },
    ]);
    const historyCopies = (): number => log.filter(p => p.copy?.to === 'volume history').length;
    // The canvas frames resolve temporally, the views do not: both warm up once.
    for (let frame = 0; frame < 2; frame++) {
      engine.frame(scene, camera, frame * 32);
      engine.frameViews(scene, views, frame * 32 + 16);
    }
    const before = { ...made };
    for (let frame = 2; frame < 5; frame++) {
      log.length = 0;
      engine.frame(scene, camera, frame * 32);
      assert.ok(historyCopies() > 0, `frame ${frame}: the canvas keeps its volume history`);
      engine.frameViews(scene, views, frame * 32 + 16);
      assert.equal(passes(log, 'volume march').length, 3, log.map(p => p.label).join());
    }
    assert.deepEqual(made, before, 'no bind group or texture made after the first frames');
    assert.ok(engine.stats.taa.historyFrames > 2, 'the canvas history kept counting');
    // A released list's targets go with it; a new list draws with targets of its own.
    views.release();
    const again = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }]);
    engine.frameViews(scene, again, 200);
    assert.deepEqual(unreadable, []);
    assert.deepEqual(fake.misuse, []);
    assert.equal(engine.stats.gpuErrors, 0);
    again.release();
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('WebGL 2: canvas frames and camera views of other sizes keep their volume targets and framebuffers', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene(content(), { volumes: [volume(0)] });
    scene.spawn(0, { position: [0, 0, -3] });
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    const views = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 16, height: 48 } },
      { camera, rect: { x: 16, y: 0, width: 48, height: 48 } },
    ]);
    const made = (): string => `${gl.created.Texture} textures, ${gl.created.Framebuffer} framebuffers`;
    for (let frame = 0; frame < 2; frame++) {
      engine.frame(scene, camera, frame * 32);
      engine.frameViews(scene, views, frame * 32 + 16);
    }
    const before = made(), bytes = engine.stats.targetBytes;
    for (let frame = 2; frame < 5; frame++) {
      engine.frame(scene, camera, frame * 32);
      engine.frameViews(scene, views, frame * 32 + 16);
    }
    assert.equal(made(), before, 'no texture or framebuffer made after the first frames');
    assert.equal(engine.stats.targetBytes, bytes);
    // A released list's volume targets go with it; a new list draws with targets of its own.
    engine.frame(scene, camera, 160);
    const canvasBytes = engine.stats.targetBytes;
    views.release();
    assert.ok(engine.stats.targetBytes < canvasBytes, 'the views\' targets went with their list');
    const again = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 48 } }]);
    engine.frameViews(scene, again, 200);
    again.release();
    engine.frame(scene, camera, 216);
    assert.deepEqual(gl.misuse, []);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
  } finally {
    engine.destroy();
  }
});

test('a camera view after a temporal canvas frame composites its volume without history', async () => {
  const { fake, engine, log, unreadable } = await rig('high', true);
  try {
    const scene = await engine.createScene(content(), { volumes: [volume(0)] });
    const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 100 });
    const composites = (): string[] => passes(log, 'volume composite').flatMap(p => p.pipelines);
    const historyCopies = (): number => log.filter(p => p.copy?.to === 'volume history').length;
    for (let frame = 0; frame < 3; frame++) engine.frame(scene, camera, frame * 16);
    assert.ok(engine.stats.taa.historyFrames > 0);
    assert.ok(composites().length > 0 && composites().every(label => label.includes('.history.')), composites().join());
    assert.ok(historyCopies() > 0);
    const views = await engine.prepareViews(scene, [{ camera }]);
    log.length = 0;
    engine.frameViews(scene, views, 48);
    assert.ok(composites().length > 0, log.map(p => p.label).join());
    assert.ok(composites().every(label => label.includes('.composite.')), composites().join());
    assert.equal(historyCopies(), 0);
    // The canvas frame after it composites with history again.
    log.length = 0;
    engine.frame(scene, camera, 64);
    assert.ok(composites().length > 0 && composites().every(label => label.includes('.history.')), composites().join());
    assert.ok(historyCopies() > 0);
    assert.deepEqual(unreadable, []);
    assert.deepEqual(fake.misuse, []);
    views.release();
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

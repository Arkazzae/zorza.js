// The memory inspector (src/gpu/memory-inspector.ts) over both backends' fakes: its totals are the engine's byte
// counters to the byte, a retained texture is named with its owner and gone after its release, repeated load and
// unload cycles are flat, and peaks hold across a resize.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, lookAt, type Engine, type Scene } from '../../src/engine.ts';
import { createEngine2D } from '../../src/2d/index.ts';
import { diffMemory, inspectMemory, type MemorySnapshot } from '../../src/gpu/memory-inspector.ts';
import { adoptScope, createMemory, release, releaseScope } from '../../src/gpu/resources.ts';
import { createBuffer, createTexture, replaceBuffer } from '../../src/gpu/resources-webgpu.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';
import { content } from './teardown-scene.ts';

const hdr = { width: 2, height: 1, data: new Float32Array([3, 2, 1, 0.1, 0.2, 0.3]) };

/** An 8×8 image with its full mip chain (8, 4, 2, 1) at 4 bytes a texel. */
const IMAGE_BYTES = 4 * (64 + 16 + 4 + 1);

interface Rig { backend: 'webgpu' | 'webgl2'; engine: Engine; fake: FakeWebGpu | null; close(): void }

async function rig(backend: 'webgpu' | 'webgl2'): Promise<Rig> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const canvas = fake ? fake.canvas : new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => assert.fail(m) });
  engine.post.bloom = 0.2;
  engine.post.depthOfField = true;
  engine.post.autoExposure = true;
  return { backend, engine, fake, close: () => { engine.destroy(); fake?.restore(); } };
}

let now = 0;
function frames(r: Rig, scene: Scene, n = 3): void {
  const camera = r.engine.createCamera();
  lookAt(camera, 0, 4, 9, 0, 0, 0);
  for (let i = 0; i < n; i++) r.engine.frame(scene, camera, (now += 16.7));
}

const counters = (e: Engine): MemorySnapshot['counters'] => ({
  bufferBytes: e.stats.bufferBytes, textureBytes: e.stats.textureBytes, targetBytes: e.stats.targetBytes,
});

function agrees(snapshot: MemorySnapshot, engine: Engine, when: string): void {
  assert.deepEqual(snapshot.counters, counters(engine), when);
  const c = snapshot.counters;
  assert.equal(snapshot.trackedBytes, c.bufferBytes + c.textureBytes + c.targetBytes, when);
  assert.equal(snapshot.owners.reduce((n, o) => n + o.bytes, 0), snapshot.trackedBytes, `${when}: owners`);
  assert.equal(snapshot.resources.reduce((n, r) => n + r.bytes, 0), snapshot.trackedBytes, `${when}: resources`);
  assert.equal(new Set(snapshot.resources.map(r => r.id)).size, snapshot.resources.length, `${when}: each once`);
  for (const o of snapshot.owners) assert.equal(o.groups.reduce((n, g) => n + g.bytes, 0), o.bytes, `${when}: ${o.name}`);
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: totals are the engine's counters, by owner, before, during and after a scene`, async () => {
    const inspector = inspectMemory();
    const r = await rig(backend);
    try {
      const keep = await r.engine.createScene(content());
      frames(r, keep);
      const before = inspector.snapshot();
      agrees(before, r.engine, 'first scene');
      const scene = await r.engine.createScene(content(), { dynamicCapacity: 2 });
      for (let i = 0; i < 20; i++) scene.add('crate');
      frames(r, scene);
      const during = inspector.snapshot();
      agrees(during, r.engine, 'two scenes');
      assert.deepEqual(during.owners.map(o => o.name).sort(), ['engine', 'scene 1', 'scene 2']);
      assert.deepEqual(
        [...new Set(during.resources.map(x => x.group))].sort(),
        ['buffers', 'render targets', 'shadow atlases', 'textures'],
      );
      const albedo = during.resources.find(x => x.owner === 'scene 2' && x.label === 'albedo')!;
      assert.deepEqual(
        [albedo.kind, albedo.group, albedo.width, albedo.height, albedo.depthOrLayers, albedo.mips, albedo.samples, albedo.bytes],
        ['texture', 'textures', 8, 8, 1, 4, 1, IMAGE_BYTES],
      );
      assert.equal(albedo.format, backend === 'webgpu' ? 'rgba8unorm-srgb' : 'SRGB8_ALPHA8');
      assert.equal(albedo.ownerFrame, null);
      const msaa = during.resources.find(x => x.label === 'scene colour msaa')!;
      assert.deepEqual([msaa.owner, msaa.group, msaa.samples, msaa.kind],
        ['engine', 'render targets', 4, backend === 'webgpu' ? 'texture' : 'renderbuffer']);
      const atlas = during.resources.find(x => x.owner === 'scene 2' && x.label === 'shadow atlas')!;
      assert.equal(atlas.group, 'shadow atlases');
      assert.ok(atlas.depthOrLayers >= 1 && atlas.bytes === atlas.width * atlas.height * atlas.depthOrLayers * 4);
      assert.deepEqual(JSON.parse(JSON.stringify(during)), during, 'plain data');

      scene.destroy();
      const after = inspector.snapshot();
      agrees(after, r.engine, 'released');
      const diff = diffMemory(before, after);
      assert.deepEqual([diff.bytes, diff.retainedBytes, diff.added.length], [0, 0, 0]);
      assert.deepEqual(after.owners.map(o => o.name).sort(), ['engine', 'scene 1']);
      assert.ok(after.peakBytes >= during.trackedBytes);
    } finally {
      r.close();
      assert.deepEqual([inspector.snapshot().trackedBytes, inspector.snapshot().owners], [0, []], 'engine destroyed');
      inspector.stop();
    }
  });

  test(`${backend}: a retained environment is named with its owner and gone after it is destroyed`, async () => {
    const inspector = inspectMemory();
    const r = await rig(backend);
    try {
      // A first bake makes what the engine keeps for every later one (the BRDF table).
      (await r.engine.createEnvironment(hdr, { size: 16 })).destroy();
      const warm = await r.engine.createScene(content());
      frames(r, warm);
      const before = inspector.snapshot(), counted = counters(r.engine);
      const environment = await r.engine.createEnvironment(hdr, { size: 16 });
      const scene = await r.engine.createScene(content(), { environment });
      frames(r, scene);
      scene.destroy();
      const retained = diffMemory(before, inspector.snapshot());
      const textures = retained.added.filter(x => x.group === 'textures');
      // Two 16² rgba16float cubes, one with a second 8² level.
      assert.equal(textures.reduce((n, x) => n + x.bytes, 0), 6 * 8 * (16 * 16 + 8 * 8 + 16 * 16));
      assert.deepEqual(textures.map(x => [x.owner, x.depthOrLayers]), [['engine', 6], ['engine', 6]]);
      assert.equal(retained.retainedBytes - retained.releasedBytes, retained.bytes);
      assert.equal(retained.owners.find(o => o.name === 'engine')!.retainedBytes, retained.retainedBytes);

      environment.destroy();
      // The counters in the stats are refreshed by a frame.
      frames(r, warm);
      const released = diffMemory(before, inspector.snapshot());
      assert.deepEqual(released.added.filter(x => x.group === 'textures'), []);
      assert.equal(released.releasedBytes, released.removed.reduce((n, x) => n + x.bytes, 0));
      assert.equal(r.engine.stats.textureBytes, counted.textureBytes);
      agrees(inspector.snapshot(), r.engine, 'released');
    } finally {
      r.close();
      inspector.stop();
    }
  });

  test(`${backend}: load and unload cycles are a flat line`, async () => {
    const inspector = inspectMemory();
    const r = await rig(backend);
    try {
      const cycle = async (): Promise<void> => {
        const scene = await r.engine.createScene(content(), { dynamicCapacity: 2 });
        for (let i = 0; i < 20; i++) scene.add('crate');
        frames(r, scene);
        scene.destroy();
      };
      await cycle();
      const first = inspector.snapshot();
      for (let i = 0; i < 8; i++) {
        await cycle();
        const now = inspector.snapshot(), diff = diffMemory(first, now);
        agrees(now, r.engine, `cycle ${i}`);
        assert.deepEqual([now.trackedBytes, now.peakBytes, now.resources.length, diff.added.length, diff.removed.length],
          [first.trackedBytes, first.peakBytes, first.resources.length, 0, 0], `cycle ${i}`);
        assert.deepEqual(now.owners.map(o => [o.name, o.bytes]), first.owners.map(o => [o.name, o.bytes]));
      }
    } finally {
      r.close();
      inspector.stop();
    }
  });

  test(`${backend}: the peak is kept across a resize down and reached again across a resize up`, async () => {
    const inspector = inspectMemory();
    const r = await rig(backend);
    try {
      const scene = await r.engine.createScene(content());
      const at = (width: number, height: number): MemorySnapshot => {
        r.engine.resize(width, height, 1);
        frames(r, scene);
        const s = inspector.snapshot();
        agrees(s, r.engine, `${width}×${height}`);
        return s;
      };
      const small = at(64, 48), peakSmall = small.peakBytes;
      const large = at(640, 480);
      assert.ok(large.trackedBytes > small.trackedBytes);
      // The old targets are released before the new ones are made, so the peak is the larger size and no sum of both.
      assert.equal(large.peakBytes, Math.max(peakSmall, large.trackedBytes));
      const again = at(64, 48);
      assert.equal(again.peakBytes, large.peakBytes);
      assert.ok(again.trackedBytes < large.trackedBytes);
      const engine = again.owners.find(o => o.name === 'engine')!;
      assert.equal(engine.peakBytes, large.owners.find(o => o.name === 'engine')!.peakBytes);
      assert.ok(engine.groups.find(g => g.group === 'render targets')!.peakBytes > engine.groups.find(g => g.group === 'render targets')!.bytes);
    } finally {
      r.close();
      inspector.stop();
    }
  });

  test(`${backend}: each view of a list owns its targets, and releasing the list releases them`, async () => {
    const inspector = inspectMemory();
    const r = await rig(backend);
    try {
      const scene = await r.engine.createScene(content());
      const camera = r.engine.createCamera();
      lookAt(camera, 0, 4, 9, 0, 0, 0);
      frames(r, scene);
      const before = inspector.snapshot();
      const views = await r.engine.prepareViews(scene, [
        { camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera, rect: { x: 32, y: 0, width: 32, height: 48 }, temporalScale: 1 },
      ]);
      r.engine.frameViews(scene, views, (now += 16.7));
      const during = inspector.snapshot();
      agrees(during, r.engine, 'views');
      const owned = during.resources.filter(x => x.owner.startsWith('views 1'));
      assert.ok(owned.length > 0);
      assert.ok(during.resources.some(x => x.owner === 'views 1, view 1' && x.group === 'histories' && x.ownerFrame === r.engine.stats.frame));
      assert.ok(!during.resources.some(x => x.owner === 'views 1, view 0' && x.group === 'histories'));
      views.release();
      const after = diffMemory(before, inspector.snapshot());
      assert.deepEqual(after.added.filter(x => x.owner.startsWith('views')), []);
      agrees(inspector.snapshot(), r.engine, 'views released');
    } finally {
      r.close();
      inspector.stop();
    }
  });

  test(`2D ${backend}: a scene is an owner, a retained texture is named until destroyed`, async () => {
    const inspector = inspectMemory();
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake ? fake.canvas : new FakeCanvas(createFakeGl().gl, 320, 160).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      const before = inspector.snapshot();
      const texture = engine.createTexture({ width: 8, height: 8, data: new Uint8Array(256) });
      const retained = diffMemory(before, inspector.snapshot());
      assert.deepEqual(retained.added.map(x => [x.owner, x.group, x.width, x.bytes]), [['engine', 'textures', 8, 256]]);
      const scene = engine.createScene();
      scene.addSprite({ texture, x: 0, y: 0, width: 8, height: 8 });
      engine.render(scene, engine.createCamera());
      const during = inspector.snapshot();
      assert.ok(during.resources.some(x => x.owner === 'scene 1'), JSON.stringify(during.owners.map(o => o.name)));
      assert.deepEqual(during.counters, {
        bufferBytes: engine.stats.bufferBytes, textureBytes: engine.stats.textureBytes, targetBytes: engine.stats.targetBytes,
      });
      scene.destroy();
      engine.destroyTexture(texture);
      assert.equal(diffMemory(before, inspector.snapshot()).added.filter(x => x.group === 'textures').length, 0);
    } finally {
      engine.destroy();
      fake?.restore();
      inspector.stop();
    }
  });
}

test('the ledger observed by hand: owners, adoption, peaks and stop', () => {
  const make = (d: { label?: string }) => ({ label: d.label, destroy() {} });
  const device = { createBuffer: make, createTexture: make } as unknown as GPUDevice;
  const early = createMemory();
  const inspector = inspectMemory();
  assert.equal(inspectMemory(), inspector, 'one inspector at a time');
  createBuffer(device, early, 'early', 64, 0);
  const root = createMemory();
  const scene = createMemory(root);
  createBuffer(device, scene, 'material params', 100, 0);
  const edit = createMemory(scene);
  const vertices = createBuffer(device, edit, 'vertices', 1000, 0);
  adoptScope(scene, edit);
  let snapshot = inspector.snapshot();
  assert.deepEqual(snapshot.resources.map(x => [x.owner, x.label, x.bytes]), [['scene 1', 'material params', 100], ['scene 1', 'vertices', 1000]]);
  assert.equal(snapshot.trackedBytes, 1100, 'the scope made before the inspector is not seen');
  // A replacement releases before it creates: the peak is the larger of the two, not their sum.
  replaceBuffer(device, scene, vertices, 'vertices', 3000, 0);
  replaceBuffer(device, scene, null, 'spare', 16, 0);
  snapshot = inspector.snapshot();
  assert.deepEqual([snapshot.trackedBytes, snapshot.peakBytes], [3116, 3116]);
  const history = createTexture(device, scene, { label: 'taa history 0', size: [4, 4], format: 'rgba16float', usage: 0 }, true);
  assert.equal(inspector.snapshot().resources.at(-1)!.group, 'histories');
  release(scene, history);
  releaseScope(scene);
  snapshot = inspector.snapshot();
  assert.deepEqual([snapshot.trackedBytes, snapshot.peakBytes, snapshot.owners], [0, 3244, []]);
  inspector.stop();
  const unseen = createMemory(root);
  assert.equal(Object.getPrototypeOf(unseen.owned), Map.prototype, 'the ledger is its own again');
  assert.equal(inspector.snapshot().trackedBytes, 0);
});

// The frame debugger of zorzajs/devtools over both backends' fakes: a scene whose draws and batch breaks are planted,
// bundles recorded before and after it attached, attach and detach leaving nothing behind, the capture cap, and the
// memory inspector's last use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchBreak, createFrameDebugger, createTrace, featureNames, inspectMemory, openOverlay, type DrawKey, type FrameDraw, type FrameRecording } from '../../src/devtools/index.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { answerQueries } from '../gpu/answer-queries.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from '../render/fakes.ts';
import { image, material, mesh } from '../render/teardown-scene.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

type Backend = 'webgpu' | 'webgl2';

/** The same quad with 32-bit indices: it lives in the other index buffer. */
const wide: MeshDesc = { ...mesh('wide', 'static', 0), indexFormat: 'uint32', indices: new Uint8Array(new Uint32Array([0, 1, 2, 0, 2, 3]).buffer) };

/** Meshes `a`, `b` and `wide` draw with `red`; `ghost` is blended. `red` and `blue` differ in their texture alone. */
function content(statics: SceneContent['statics'] = []): SceneContent {
  return {
    meshes: [mesh('a', 'static', 0), mesh('b', 'static', 0), wide, mesh('ghost', 'static', 2)],
    textures: [
      { name: 'paint', usage: 'color', colorSpace: 'srgb', image: image() },
      { name: 'ink', usage: 'color', colorSpace: 'srgb', image: image() },
    ],
    materials: [material('red', { colorTexture: 0 }), material('blue', { colorTexture: 1 }), material('mist', { alphaMode: 'blend', alpha: 0.5 })],
    statics,
  };
}

/** What each planted draw is, stated here and not read back from the engine. */
const PLANTED: Record<string, { instances: number; pipeline: string; textures: string; page: number }> = {
  'a red': { instances: 3, pipeline: 'opaque', textures: 'paint', page: 16 },
  'a blue': { instances: 2, pipeline: 'opaque', textures: 'ink', page: 16 },
  'b red': { instances: 1, pipeline: 'opaque', textures: 'paint', page: 16 },
  'wide red': { instances: 1, pipeline: 'opaque', textures: 'paint', page: 32 },
  'ghost mist': { instances: 1, pipeline: 'blend', textures: '', page: 16 },
};

function plant(scene: Scene): void {
  for (let i = 0; i < 3; i++) scene.add('a', { position: [i - 4, 0, 0] });
  for (let i = 0; i < 2; i++) scene.add('a', { position: [i + 2, 0, 0], material: 'blue' });
  scene.add('b', { position: [0, 2, 0] });
  scene.add('wide', { position: [0, -2, 0] });
  scene.add('ghost', { position: [0, 0, 2] });
}


interface Rig { engine: Engine; fake: FakeWebGpu | null; canvas: object; context: object | null }

let clock = 0;

async function rig(backend: Backend, run: (r: Rig) => Promise<void>, options: { msaa?: 1 } = {}): Promise<void> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = fake ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl;
  if (gl) answerQueries(gl);
  const canvas = fake ? fake.canvas : new FakeCanvas(gl!, 64, 48).canvas;
  try {
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: m => assert.fail(m), ...options });
    await run({ engine, fake, canvas, context: gl });
    engine.destroy();
    assert.deepEqual(fake?.misuse ?? [], []);
  } finally {
    fake?.restore();
  }
}

function camera(engine: Engine) {
  const c = engine.createCamera();
  lookAt(c, 0, 0, 20, 0, 0, 0);
  return c;
}

const mainDraws = (r: FrameRecording): FrameDraw[] => r.passes.filter(p => p.main).flatMap(p => p.draws);
const nameOf = (d: FrameDraw): string => `${d.object!.mesh} ${d.object!.materials.join('+')}`;

/** The reason two planted draws cannot be one, from PLANTED alone. */
function reason(a: FrameDraw, b: FrameDraw): string {
  const x = PLANTED[nameOf(a)], y = PLANTED[nameOf(b)];
  if (x.pipeline !== y.pipeline) return 'pipeline';
  if (x.textures !== y.textures) return 'textureSet';
  if (x.page !== y.page) return 'geometryPage';
  return 'geometry';
}

test('WebGPU: equal index ranges in distinct vertex windows identify separate submeshes', async () => {
  await rig('webgpu', async ({ engine }) => {
    const debug = createFrameDebugger(engine);
    const quad = mesh('pair', 'static', 0), vertexCount = 65536 + quad.vertexCount;
    const scene = await engine.createScene({ ...content(), meshes: [{
      ...quad, vertexCount, vertices: new Uint8Array(vertexCount * 24),
      submeshes: [quad.submeshes[0], { ...quad.submeshes[0], baseVertex: 65536 }],
    }] });
    scene.add('pair');
    const c = camera(engine);
    engine.frame(scene, c, (clock += 16));
    const draws = mainDraws(debug.capture(() => engine.frame(scene, c, (clock += 16))).recording);
    assert.deepEqual(draws.map(d => d.object?.submesh), [0, 1]);
    assert.equal(draws[1].batchBreak, 'geometry');
    debug.detach();
    scene.destroy();
  });
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: the planted draws and batch breaks are reported exactly, and the count is the engine's`, async () => {
    await rig(backend, async ({ engine }) => {
      const debug = createFrameDebugger(engine);
      const scene = await engine.createScene(content(), { dynamicCapacity: 16 }), c = camera(engine);
      plant(scene);
      engine.frame(scene, c, (clock += 16));
      const { recording } = debug.capture(() => engine.frame(scene, c, (clock += 16)));
      const draws = mainDraws(recording);
      assert.deepEqual(draws.map(nameOf).sort(), Object.keys(PLANTED).sort());
      for (const d of draws) {
        assert.equal(d.instanceCount, PLANTED[nameOf(d)].instances, nameOf(d));
        assert.equal(d.indexCount, 6);
        assert.equal(d.object!.slots!.length, d.instanceCount);
        assert.equal(d.object!.static, false);
      }
      assert.equal(recording.totals.sceneDraws, 5);
      assert.equal(recording.totals.sceneDraws, engine.stats.drawCalls);
      assert.equal(recording.totals.engineDrawCalls, engine.stats.drawCalls);
      assert.equal(recording.totals.complete, true);
      for (let i = 1; i < draws.length; i++) assert.equal(draws[i].batchBreak, reason(draws[i - 1], draws[i]), `${nameOf(draws[i - 1])} → ${nameOf(draws[i])}`);
      // Every planted break is there at least once.
      const found = new Set(draws.slice(1).map(d => d.batchBreak));
      for (const planted of ['pipeline', 'textureSet']) assert.ok(found.has(planted as never), planted);
      const red = draws.find(d => nameOf(d) === 'a red')!;
      assert.ok(red.pipeline.features!.includes('base colour map'), `${red.pipeline.features}`);
      const textures = red.bindings.flatMap(b => b.entries ?? []).filter(e => e.kind === 'texture');
      const paint = textures.find(t => t.label === 'paint');
      assert.ok(paint, textures.map(t => t.label).join());
      assert.deepEqual([paint.width, paint.height], [8, 8]);
      assert.equal(paint.format, backend === 'webgpu' ? 'rgba8unorm-srgb' : 'SRGB8_ALPHA8');
      // The pass that draws the scene names what it draws into.
      const main = recording.passes.find(p => p.main)!;
      assert.ok(main.color.length > 0 && main.color.every(a => a.label.length > 0), JSON.stringify(main.color));
      assert.match(main.depth!.label, /depth/);
      // Plain JSON.
      assert.deepEqual(JSON.parse(JSON.stringify(recording)), recording);
      assert.deepEqual([recording.format, recording.version, recording.backend, recording.frame], ['zorza-frame', 1, backend, engine.stats.frame]);
      debug.detach();
    });
  });

  test(`${backend}: a view list gives each view its passes, and one view can be kept`, async () => {
    await rig(backend, async ({ engine }) => {
      const debug = createFrameDebugger(engine);
      const scene = await engine.createScene(content(), { dynamicCapacity: 16 });
      plant(scene);
      const views = await engine.prepareViews(scene, [
        { camera: camera(engine), rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera: camera(engine), rect: { x: 32, y: 0, width: 32, height: 48 } },
      ]);
      engine.frameViews(scene, views, (clock += 16));
      const all = debug.capture(() => engine.frameViews(scene, views, (clock += 16))).recording;
      assert.equal(all.totals.sceneDraws, 10);
      assert.equal(all.totals.sceneDraws, engine.stats.drawCalls);
      assert.deepEqual(all.views.map(v => [v.index, v.record!.frame]), [[0, engine.stats.frame], [1, engine.stats.frame]]);
      const [first, second] = [0, 1].map(v => mainDraws(all).filter(d => all.passes.find(p => p.draws.includes(d))!.view === v));
      assert.deepEqual([first.length, second.length], [5, 5]);
      assert.equal(second[0].batchBreak, 'view');
      const one = debug.capture(() => engine.frameViews(scene, views, (clock += 16)), { view: 1 }).recording;
      assert.ok(one.passes.length > 0 && one.passes.every((p, i) => p.view === 1 && p.index === i));
      assert.deepEqual([one.totals.sceneDraws, one.totals.engineDrawCalls, one.views.length], [5, null, 1]);
      debug.detach();
    });
  });

  test(`${backend}: attaching and detaching twice leaves nothing behind`, async () => {
    await rig(backend, async ({ engine, context }) => {
      const scene = await engine.createScene(content()), c = camera(engine);
      plant(scene);
      const device = backend === 'webgpu' ? (await import('../../src/core/viewport.ts')).viewports.get(engine)!.device as unknown as { device: object; context: object } : null;
      const targets: object[] = device ? [engine, device.device, device.context] : [engine, context!];
      const own = () => targets.map(t => Object.fromEntries(Object.getOwnPropertyNames(t).map(n => [n, Object.getOwnPropertyDescriptor(t, n)!.value])));
      const before = own();
      const unchanged = () => own().forEach((now, i) => {
        // The fake context makes a method the first time it is asked for, so only a fake device's names are fixed.
        if (device) assert.deepEqual(Object.keys(now).sort(), Object.keys(before[i]).sort());
        for (const [name, value] of Object.entries(before[i])) {
          if (typeof value === 'function') assert.equal(now[name], value, name);
        }
      });
      for (let round = 0; round < 2; round++) {
        const debug = createFrameDebugger(engine);
        assert.throws(() => createFrameDebugger(engine), /already attached/);
        debug.capture(() => engine.frame(scene, c, (clock += 16)));
        const waiting = debug.next();
        engine.frame(scene, c, (clock += 16));
        assert.ok((await waiting).recording.totals.draws > 0);
        const never = debug.next();
        debug.detach();
        debug.detach();
        await assert.rejects(never, /detached/);
        unchanged();
        assert.throws(() => debug.capture(() => engine.frame(scene, c, (clock += 16))), /detached/);
      }
      engine.frame(scene, c, (clock += 16));
    });
  });

  test(`${backend}: a failing or idle draw leaves the debugger ready`, async () => {
    await rig(backend, async ({ engine }) => {
      const debug = createFrameDebugger(engine);
      const scene = await engine.createScene(content()), c = camera(engine);
      assert.throws(() => debug.capture(() => { throw new Error('mine'); }), /^Error: mine$/);
      assert.throws(() => debug.capture(() => {}), /no frame was drawn/);
      assert.throws(() => debug.capture(() => engine.frame(scene, c, (clock += 16)), { view: -1 }), /view must be/);
      assert.ok(debug.capture(() => engine.frame(scene, c, (clock += 16))).recording.passes.length > 0);
      debug.detach();
    });
  });
}

test('WebGPU: bundles recorded before the debugger are replayed from the scene\'s lists and match the recorded ones', async () => {
  const statics = [{ mesh: 0, position: [-1, 0, 0] as [number, number, number] }, { mesh: 0, position: [1, 0, 0] as [number, number, number] }, { mesh: 2, position: [0, 1, 0] as [number, number, number] }];
  const record = async (early: boolean): Promise<FrameRecording> => {
    let out!: FrameRecording;
    await rig('webgpu', async ({ engine }) => {
      const before = early ? createFrameDebugger(engine) : null;
      const scene = await engine.createScene(content(statics)), c = camera(engine);
      engine.frame(scene, c, (clock += 16));
      const debug = before ?? createFrameDebugger(engine);
      out = debug.capture(() => engine.frame(scene, c, (clock += 16))).recording;
      assert.equal(out.totals.sceneDraws, engine.stats.drawCalls);
    });
    return out;
  };
  const known = await record(true), late = await record(false);
  const shape = (r: FrameRecording) => mainDraws(r).map(d => [nameOf(d), d.instanceCount, d.object!.static, d.object!.chunk, d.pipeline.label, d.batchBreak]);
  assert.deepEqual(shape(late), shape(known));
  assert.ok(mainDraws(known).length > 0 && mainDraws(known).every(d => d.object!.materials.join() === 'red' && d.indexCount! > 0));
  assert.ok(mainDraws(known).every(d => d.source === 'bundle' && d.object!.static === true));
  assert.ok(mainDraws(late).every(d => d.source === 'scene-list'));
  // What the debugger did not see being made is said to be unavailable, not guessed.
  const group = mainDraws(late)[0].bindings.find(b => b.group === 1)!;
  assert.equal(group.entries, null);
  assert.match(group.unavailable!, /before the debugger/);
  assert.ok(mainDraws(known)[0].bindings.find(b => b.group === 1)!.entries!.some(e => e.label === 'paint'));
});

test('under engine.start, next() records one frame of the loop', async () => {
  await rig('webgpu', async ({ engine, fake }) => {
    const debug = createFrameDebugger(engine);
    const scene = await engine.createScene(content()), c = camera(engine);
    plant(scene);
    let after = 0;
    engine.start(scene, c, undefined, () => { after++; });
    fake!.stepFrame(16);
    const next = debug.next();
    fake!.stepFrame(32);
    const { recording } = await next;
    assert.equal(recording.frame, engine.stats.frame);
    assert.deepEqual(mainDraws(recording).map(nameOf).sort(), Object.keys(PLANTED).sort());
    assert.equal(recording.totals.sceneDraws, engine.stats.drawCalls);
    fake!.stepFrame(48);
    assert.equal(after, 3);
    engine.stop();
    debug.detach();
  });
});

test('WebGPU: attachments are copied on request, and over the cap the capture refuses with the size', async () => {
  await rig('webgpu', async ({ engine, fake }) => {
    engine.post.bloom = 0.2;
    const debug = createFrameDebugger(engine, { attachments: true });
    const scene = await engine.createScene(content()), c = camera(engine);
    plant(scene);
    engine.frame(scene, c, (clock += 16));
    const plain = debug.capture(() => engine.frame(scene, c, (clock += 16)));
    assert.deepEqual(await plain.attachments, []);
    const buffers = fake!.created.buffer;
    // The resolved scene colour: 64 × 48 texels of rg11b10ufloat, 4 bytes each, rows of 256 bytes.
    const wanted = 256 * 48;
    const got = debug.capture(() => engine.frame(scene, c, (clock += 16)), { attachments: { passes: ['forward'], maxBytes: wanted } });
    const images = await got.attachments;
    const forward = got.recording.passes.find(p => p.label === 'forward')!;
    assert.deepEqual(images.map(i => [i.pass, i.slot, i.width, i.height, i.bytesPerPixel, i.data.length]),
      [[forward.index, 'color0', 64, 48, 4, wanted]]);
    assert.equal(fake!.created.buffer, buffers + 1);
    const over = debug.capture(() => engine.frame(scene, c, (clock += 16)), { attachments: { passes: ['forward'], maxBytes: wanted - 1 } });
    await assert.rejects(over.attachments, new RegExp(`need ${wanted} bytes .* cap of ${wanted - 1}`));
    assert.equal(fake!.created.buffer, buffers + 1, 'nothing is allocated past the cap');
    assert.ok([...fake!.live].every(r => r.label !== 'frame capture'), 'staging buffers are destroyed');
    assert.throws(() => debug.capture(() => {}, { attachments: { maxBytes: 0 } }), /maxBytes/);
    debug.detach();
  });
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: the staging buffers of a capture are in the ledger until the read ends, fails or the engine goes`, async () => {
    const inspector = inspectMemory();
    try {
      await rig(backend, async ({ engine, context }) => {
        const debug = createFrameDebugger(engine, { attachments: true });
        engine.post.bloom = 0.2;
        const scene = await engine.createScene(content()), c = camera(engine);
        plant(scene);
        engine.frame(scene, c, (clock += 16));
        const held = () => inspector.snapshot().resources.filter(r => r.label === 'frame capture');
        engine.frame(scene, c, (clock += 16));
        const before = inspector.snapshot().counters.bufferBytes;
        const capture = () => debug.capture(() => engine.frame(scene, c, (clock += 16)), { attachments: {} }).attachments;
        let read = capture();
        assert.ok(held().length > 0, 'listed while the capture runs');
        assert.ok(inspector.snapshot().counters.bufferBytes > before);
        assert.ok((await read).length > 0);
        assert.deepEqual(held(), []);
        assert.equal(inspector.snapshot().counters.bufferBytes, before);

        // A read that fails.
        const { viewports } = await import('../../src/core/viewport.ts');
        const gl = context as unknown as Record<string, (...a: unknown[]) => unknown> | null;
        const device = gl === null ? (viewports.get(engine)!.device as unknown as { device: Record<string, (...a: unknown[]) => unknown> }).device : null;
        const failing = device ?? gl!, name = device ? 'createBuffer' : 'getBufferSubData', original = failing[name];
        failing[name] = device
          ? (d: unknown) => Object.assign(original.call(device, d) as object, { mapAsync: () => Promise.reject(new Error('no map')) })
          : () => { throw new Error('no map'); };
        await assert.rejects(capture(), /no map/);
        failing[name] = original;
        assert.deepEqual(held(), []);

        // The engine destroyed while the read is pending.
        if (gl !== null) gl.clientWaitSync = () => (context as WebGL2RenderingContext).TIMEOUT_EXPIRED;
        read = capture();
        assert.ok(held().length > 0);
        engine.destroy();
        assert.deepEqual(held(), []);
        await assert.rejects(read, /destroyed|lost/);
        debug.detach();
      });
    } finally {
      inspector.stop();
    }
  });
}

test('a retained texture is named with its owner and last use, and gone after release', async () => {
  const inspector = inspectMemory();
  try {
    await rig('webgpu', async ({ engine }) => {
      const debug = createFrameDebugger(engine);
      const scene = await engine.createScene(content()), c = camera(engine);
      plant(scene);
      engine.frame(scene, c, (clock += 16));
      const paint = () => inspector.snapshot().resources.filter(r => r.label === 'paint');
      assert.deepEqual(paint().map(r => [r.owner, r.lastUsedFrame]), [['scene 1', null]]);
      debug.capture(() => engine.frame(scene, c, (clock += 16)));
      const used = engine.stats.frame;
      engine.frame(scene, c, (clock += 16));
      assert.deepEqual(paint().map(r => [r.owner, r.lastUsedFrame]), [['scene 1', used]]);
      assert.equal(inspector.snapshot().deviceBytes, null);
      scene.destroy();
      assert.deepEqual(paint(), []);
      debug.detach();
    });
  } finally {
    inspector.stop();
  }
});

/**
 * The name of every one-bit flag of the feature word. A new one in render/materials.ts or geometry-features.ts fails
 * here until featureNames (frame-record.ts) names it: the KHR lobes' bits of the second word too.
 */
const FLAG_NAMES: Readonly<Record<string, string>> = {
  TEX_BASE: 'base colour map', TEX_NORMAL: 'normal map', TEX_ORM: 'ORM map', TEX_EMISSIVE: 'emissive map',
  UVX_NORMAL: 'normal map placed apart', UVX_ORM: 'ORM map placed apart', UVX_EMISSIVE: 'emissive map placed apart',
  UNLIT: 'unlit', FEATURE_COLORS: 'vertex colours', FEATURE_MORPH: 'morph targets', FEATURE_SECONDARY_UV: 'second UV set',
  FEATURE_GLASS: 'glass', FEATURE_TRANSMISSION_MAP: 'transmission map', FEATURE_THICKNESS_MAP: 'thickness map',
  FEATURE_GLASS_FALLBACK: 'glass fallback', FEATURE_DISPERSION: 'dispersion', FEATURE_CLEARCOAT: 'clear coat',
  FEATURE_CLEARCOAT_MAP: 'clear coat map', FEATURE_CLEARCOAT_ROUGHNESS_MAP: 'clear coat roughness map',
  FEATURE_CLEARCOAT_NORMAL_MAP: 'clear coat normal map', FEATURE_IMPOSTOR: 'impostor', FEATURE_VOLUME_FADE: 'volume fade',
  FEATURE_BASE_UV: 'animated base placement', FEATURE_FOG: 'fog', FEATURE_ADDITIVE: 'additive',
  FEATURE_DISPLAY_COLOR: 'display colour', FEATURE_STRETCH: 'per-axis scale', FEATURE_MIRROR: 'mirrored',
};
/** Constants of the same families that are masks, shifts or sets of the flags above. */
const NOT_FLAGS = ['FEATURE_TEXTURES', 'FEATURE_SPECULAR', 'FEATURE_SPECULAR_SHIFT', 'FEATURE_LOW', 'FEATURE_CLEARCOAT_ALL', 'TEX_ALL', 'UVX_ALL', 'UVX_SHIFT'];

test('every feature bit of the engine has a name, and a bit without one shows its number', async () => {
  const exported: Record<string, unknown> = { ...await import('../../src/render/materials.ts'), ...await import('../../src/scene-contract/geometry-features.ts') };
  const flags = Object.keys(exported).filter(k => /^(FEATURE|TEX|UVX|UNLIT|LOBE)(_|$)/.test(k) && typeof exported[k] === 'number' && !NOT_FLAGS.includes(k));
  assert.deepEqual(flags.sort(), Object.keys(FLAG_NAMES).sort(), 'name the new feature bit in frame-record.ts and here');
  for (const flag of flags) assert.deepEqual(featureNames(exported[flag] as number), [FLAG_NAMES[flag]], flag);
  assert.deepEqual([1, 2, 3, 4].map(state => featureNames(state << 9)[0]), ['specular', 'specular weight map', 'specular colour map', 'specular maps']);
  assert.deepEqual(featureNames(1 << 23, 1 << 9), ['second word bit 9', 'bit 23']);
  // The KHR lobes' bits of the second word (render/lobe-layout.ts): the family, its maps, and the two shared maps.
  const lobes = await import('../../src/render/lobe-layout.ts');
  const states = await import('../../src/render/state-layout.ts');
  assert.deepEqual(featureNames(0, lobes.FEATURE_LOBES), ['KHR lobes']);
  lobes.LOBE_SLOTS.forEach((slot, k) => assert.deepEqual(featureNames(0, 1 << (lobes.LOBE_MAP_SHIFT + k)), [slot.what.replace('its ', '')]));
  assert.deepEqual(featureNames(0, lobes.LOBE_SHARED_SHEEN | lobes.LOBE_SHARED_IRIDESCENCE), ['sheen maps shared', 'iridescence maps shared']);
  assert.deepEqual(featureNames(0, states.FEATURE_AO | states.FEATURE_AO_UV1), ['occlusion map', 'occlusion map on the second UV set']);
});

test('batch break names the first key that differs, and feature words read by name', () => {
  const key: DrawKey = { view: 0, pass: 0, pipeline: 'p', material: 1, textures: 'x', page: 'v/i', range: '0:6:0', blended: false, firstInstance: 0, instanceCount: 1 };
  const other = (change: Partial<DrawKey>) => batchBreak(key, { ...key, ...change });
  assert.equal(other({ view: 1, pipeline: 'q' }), 'view');
  assert.equal(other({ pass: 1, pipeline: 'q' }), 'pass');
  assert.equal(other({ pipeline: 'q', material: 2 }), 'pipeline');
  assert.equal(other({ material: 2 }), 'material');
  assert.equal(other({ material: 2, textures: 'y' }), 'textureSet');
  assert.equal(batchBreak({ ...key, textures: null }, { ...key, material: 2, textures: null }), 'textureSet');
  assert.equal(other({ page: 'v/j', range: '6:6:0' }), 'geometryPage');
  assert.equal(other({ range: '6:6:0' }), 'geometry');
  assert.equal(other({ firstInstance: 5 }), 'instanceRange');
  assert.equal(batchBreak({ ...key, blended: true }, { ...key, blended: true, firstInstance: 5 }), 'blendOrder');
  // Bits 0, 2 and 8: a base colour map, an ORM map and vertex colours; bit 30 per-axis scale; bit 29 of the second word, which has no name.
  assert.deepEqual(featureNames((1 << 0) | (1 << 2) | (1 << 8) | (1 << 30), 1 << 29),
    ['base colour map', 'ORM map', 'vertex colours', 'per-axis scale', 'second word bit 29']);
});

class El {
  children: El[] = [];
  textContent = '';
  width = 0;
  height = 0;
  type = '';
  readonly ownerDocument = { createElement: (): El => new El() };
  click: (() => void) | null = null;
  setAttribute(): void {}
  getContext(): null { return null; }
  addEventListener(name: string, listener: () => void): void { if (name === 'click') this.click = listener; }
  append(...els: El[]): void { this.children.push(...els); }
  appendChild(e: El): void { this.children.push(e); }
  remove(): void {}
}

test('the overlay records a frame and steps through its passes and draws', async () => {
  await rig('webgpu', async ({ engine }) => {
    const scene = await engine.createScene(content(), { dynamicCapacity: 16 }), c = camera(engine);
    plant(scene);
    const frames = createFrameDebugger(engine);
    const body = new El();
    const overlay = await openOverlay(createTrace(), { parent: body as unknown as HTMLElement, frames });
    const panel = body.children[0].children;
    const named = (name: string): El => panel.find(e => e.textContent === name)!;
    const text = panel[panel.length - 1];
    named('Record frame').click!();
    assert.equal(text.textContent, 'waiting for the next frame');
    engine.frame(scene, c, 16);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(text.textContent, /webgpu frame 1: \d+ passes, \d+ draws, \d+ scene draws \(engine: \d+\)/);
    assert.match(text.textContent, /\(render, main\), view 0/);
    const first = /\ndraw (\d+):/.exec(text.textContent)![1];
    assert.match(text.textContent, /not batched with the draw before: /);
    named('Draw +').click!();
    assert.equal(/\ndraw (\d+):/.exec(text.textContent)![1], String(Number(first) + 1));
    named('Draw -').click!();
    named('Draw -').click!();
    assert.equal(/\ndraw (\d+):/.exec(text.textContent)![1], first, 'stays inside the pass');
    const pass = /\npass (\d+)\//.exec(text.textContent)![1];
    named('Pass +').click!();
    assert.notEqual(/\npass (\d+)\//.exec(text.textContent)![1], pass);
    overlay.destroy();
    frames.detach();
  });
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: particle and line draws are scene draws, as the engine counts them`, async () => {
    await rig(backend, async ({ engine }) => {
      const debug = createFrameDebugger(engine);
      const fire = { name: 'fire', capacity: 8, maxEmitters: 2, rate: 60, life: 1, size: 0.2 };
      const scene = await engine.createScene(content(), { dynamicCapacity: 16, particles: [fire], lines: true }), c = camera(engine);
      // Opaque instances alone, and a split forced as a glass or soft-particle frame makes one: the particles then
      // draw after a blit, in a pass of the recording with no surface draw in it.
      scene.add('a', { position: [0, 0, 0] });
      (scene.internal as unknown as { split: { force: boolean } }).split.force = true;
      scene.addEmitter('fire', { position: [0, 0, 0] });
      scene.createLines({ kind: 'segments', positions: new Float32Array([0, 0, 0, 1, 1, 0]) });
      for (let i = 0; i < 4; i++) engine.frame(scene, c, (clock += 16));
      const { recording } = debug.capture(() => engine.frame(scene, c, (clock += 16)));
      assert.ok(engine.stats.particles.draws > 0);
      assert.equal(recording.totals.sceneDraws, engine.stats.drawCalls);
      debug.detach();
    });
  });
}

test('webgpu: the first draw of a bundle, and the first draw after one, break at the bundle', async () => {
  await rig('webgpu', async ({ engine }) => {
    const debug = createFrameDebugger(engine);
    // Two meshes of one material far apart: static chunks of their own, so a bundle each.
    const statics = [0, 1].map(i => ({ mesh: i, position: [i * 400 - 200, 0, 0] as [number, number, number], materials: [0] }));
    const scene = await engine.createScene(content(statics), { dynamicCapacity: 16, keepMergedSources: true }), c = camera(engine);
    lookAt(c, 0, 0, 900, 0, 0, 0);
    plant(scene);
    engine.frame(scene, c, (clock += 16));
    const draws = mainDraws(debug.capture(() => engine.frame(scene, c, (clock += 16))).recording);
    const bundled = draws.filter(d => d.source !== 'pass');
    assert.ok(bundled.length >= 2, `${bundled.length} bundle draws`);
    for (let i = 1; i < draws.length; i++) {
      const [a, b] = [draws[i - 1], draws[i]];
      assert.equal(b.batchBreak === 'bundle', a.bundle !== b.bundle, `${i}: ${a.bundle} → ${b.bundle}: ${b.batchBreak}`);
    }
    debug.detach();
  });
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: the recording counts the bytes the frame uploads`, async () => {
    await rig(backend, async ({ engine, context }) => {
      const debug = createFrameDebugger(engine);
      const scene = await engine.createScene(content(), { dynamicCapacity: 16 }), c = camera(engine);
      plant(scene);
      const gl = context as WebGL2RenderingContext;
      const device = backend === 'webgpu' ? (await import('../../src/core/viewport.ts')).viewports.get(engine)!.device as unknown as { device: GPUDevice } : null;
      const buffer = device ? device.device.createBuffer({ size: 64, usage: GPUBufferUsage.COPY_DST }) : null;
      // Five floats from the third on, and a 3 by 2 RGBA8 region of a texture.
      const extra = (): void => {
        const floats = new Float32Array(16);
        if (device) device.device.queue.writeBuffer(buffer!, 0, floats, 2, 5);
        else gl.bufferSubData(gl.ARRAY_BUFFER, 0, floats, 2, 5);
        if (device) device.device.queue.writeTexture({ texture: null as unknown as GPUTexture }, new Uint8Array(24), { bytesPerRow: 12 }, [3, 2]);
        else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 3, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
      };
      for (let i = 0; i < 3; i++) engine.frame(scene, c, (clock += 16));
      const plain = debug.capture(() => engine.frame(scene, c, (clock += 16))).recording.totals.uploadBytes!;
      const more = debug.capture(() => { extra(); engine.frame(scene, c, (clock += 16)); }).recording.totals.uploadBytes!;
      assert.ok(plain > 0, `${plain}`);
      assert.equal(more - plain, 20 + 24);
      debug.detach();
    });
  });
}

test('webgl2: a screen pass that draws into the framebuffer it copied from is a pass of its own', async () => {
  await rig('webgl2', async ({ engine }) => {
    const debug = createFrameDebugger(engine);
    const hook = { name: 'half', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * 0.5; }', glsl: 'vec3 grade(ScreenHookIn c, vec3 hdr) { return hdr * 0.5; }' };
    const scene = await engine.createScene(content(), { dynamicCapacity: 16, screen: [{ name: 'show', hook }] }), c = camera(engine);
    plant(scene);
    engine.frame(scene, c, (clock += 16));
    const { recording } = debug.capture(() => engine.frame(scene, c, (clock += 16)));
    assert.equal(mainDraws(recording).length, Object.keys(PLANTED).length);
    assert.ok(recording.passes.some((p) => p.type === 'blit' && p.operations.some((o) => /copy/.test(o))));
    debug.detach();
  }, { msaa: 1 });
});

test('the material states of the second word read by name', async () => {
  const states = await import('../../src/render/state-layout.ts');
  assert.deepEqual(featureNames(0, states.FEATURE_COVERAGE), ['alpha to coverage']);
  assert.deepEqual(featureNames(0, states.FEATURE_HASH), ['alpha hash']);
  // Five bits hold the state's number: one name, whatever the number.
  assert.deepEqual(featureNames(0, 5 << states.STATE_ID_SHIFT), ['render state']);
  assert.deepEqual(featureNames(0, states.STATE_ID), ['render state']);
});

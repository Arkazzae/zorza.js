// Teardown (ARCHITECTURE §5, §10): scene.destroy() releases exactly what the
// scene owns and engine.destroy() the rest, under a fake WebGPU that keeps a
// census of every buffer, texture and query set and throws on any use of a
// destroyed object or device. Also: the memory ledger itself, the rule that
// keeps every creation inside it, the behaviour of a destroyed scene and
// engine, destruction at the defined points of a frame and of the loop,
// failed and interrupted builds, and create/destroy loops that leave nothing
// behind (pipelines, counters, live objects, reachable JS objects).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { installFakeWebGpu, type FakeResource, type FakeWebGpu } from './fakes.ts';
import { content, image, material, mesh } from './teardown-scene.ts';
import { createEngine, lookAt, onResize, type Camera, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { ENVIRONMENT_BRDF_SIZE } from '../../src/render/material-layout.ts';
import { createMemory, release, releaseScope } from '../../src/gpu/resources.ts';
import { createBuffer, createTexture, replaceBuffer } from '../../src/gpu/resources-webgpu.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createLabels } from '../../src/ui/labels-3d.ts';
import { FakeContainer, FakeElement } from '../ui/label-fakes.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

interface Rig { fake: FakeWebGpu; engine: Engine; camera: Camera }

async function rig(options: Parameters<typeof installFakeWebGpu>[0] = {}): Promise<Rig> {
  const fake = installFakeWebGpu(options);
  const errors: string[] = [];
  const engine = await createEngine(fake.canvas, { tier: 'high', onError: (m) => errors.push(m) });
  // The post passes that allocate lazily, so the engine's own objects are all exercised.
  engine.post.bloom = 0.2;
  engine.post.depthOfField = true;
  engine.post.autoExposure = true;
  const camera = engine.createCamera();
  lookAt(camera, 0, 4, 9, 0, 0, 0);
  return { fake, engine, camera };
}

test('minimal scene and light descriptions resolve to the explicit scene data', async (t) => {
  const { engine, fake } = await rig();
  t.after(() => { engine.destroy(); fake.restore(); });
  const geometry = mesh('box', 'static', 0);
  const sun = { kind: 'directional', direction: [0, -1, 0] } as const;
  const placement = Object.freeze({ mesh: 0 });
  const short = await engine.createScene({ meshes: [geometry], statics: [placement], lights: [sun] }, { mergeStatics: false });
  const pipelines = fake.created.pipeline;
  const explicit = await engine.createScene({
    meshes: [geometry],
    textures: [],
    materials: [material('material0', { roughness: 1 })],
    statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }],
    lights: [{ ...sun, color: [1, 1, 1], intensity: 1, layer: 0 }],
  }, { mergeStatics: false });
  assert.deepEqual(short.internal.materials.data, explicit.internal.materials.data);
  assert.deepEqual(short.internal.world.chunkAabb, explicit.internal.world.chunkAabb);
  assert.deepEqual(short.internal.lights.f32, explicit.internal.lights.f32);
  assert.deepEqual(short.internal.lights.u32, explicit.internal.lights.u32);
  assert.equal(fake.created.pipeline, pipelines);
  assert.deepEqual(placement, { mesh: 0 });

  const empty = await engine.createScene({ meshes: [geometry] });
  assert.ok(empty.add('box').alive);
  assert.equal(empty.internal.lights.count, 0);
  await assert.rejects(engine.createScene({ meshes: [geometry], materials: [] }), /scene has no materials/);

  const textured = await engine.createScene({
    meshes: [geometry], textures: [{ usage: 'color', image: image() }], materials: [{ colorTexture: 0 }],
  });
  assert.equal(textured.internal.materials.names[0], 'material0');
  assert.ok([...fake.live].some(r => r.label === 'texture0' && r.kind === 'texture'));

  short.lights[0].set(sun);
  assert.deepEqual(short.internal.lights.f32, explicit.internal.lights.f32);
});

test('writeLight allocates nothing per call, for one light and after lights of every shape', async () => {
  const outputs = await checkAllocationProbe(new URL('./set-light-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"writeLight, directional","sampledBytes":0,/);
    assert.match(output, /"name":"writeLight, directional after lights of every shape","sampledBytes":0,/);
    assert.match(output, /"name":"light objects, moving point and spot","sampledBytes":0,/);
  }
});

let now = 0;
function frames(r: Rig, scene: Scene, n: number, update?: (k: number) => void): void {
  for (let k = 0; k < n; k++) r.engine.frame(scene, r.camera, (now += 16.7), update ? () => update(k) : undefined);
}

/** Grow the instance, item, joint and shadow caster storage, then move and remove objects. */
function exercise(r: Rig, scene: Scene): void {
  const handles: ReturnType<Scene['add']>[] = [];
  for (let i = 0; i < 40; i++) {
    const h = scene.add(i % 3 === 0 ? 'glass' : 'crate');
    h.position.set((i % 8) - 4, 0.5, -Math.floor(i / 8));
    if (i % 4 === 1) {
      h.uvScale.set(0.5, 0.5);
      h.uvOffset.set(0.25 * (i & 3), 0);
    }
    // Some crates become glass and some glass crate: their items move between the sorted list and the blend list.
    if (i % 5 === 2) h.material = i % 3 === 0 ? 1 : 2;
    handles.push(h);
  }
  const first = scene.allocateJoints(600);
  const fig = scene.add('figure', { jointOffset: first, position: [0, 0, 1] });
  handles[1].position.set(0, 1, 0);
  handles[1].parent = fig;
  frames(r, scene, 3);
  for (let i = 0; i < 40; i += 3) handles[i].remove();
  frames(r, scene, 2, (k) => { if (k === 0) fig.position.x = 0.5; });
}

const memory = (e: Engine): number[] => [e.stats.bufferBytes, e.stats.textureBytes, e.stats.targetBytes];

const hdr = { width: 2, height: 1, data: new Float32Array([3, 2, 1, 0.1, 0.2, 0.3]) };

test('a scene whose colours are strings retains its shared environment within the call, as any other', async () => {
  const { engine, fake } = await rig();
  try {
    const environment = await engine.createEnvironment(hdr, { size: 16 });
    // A step before the backend begins (an import, an await) would let the caller destroy the environment here.
    const pending = engine.createScene(content([{ name: 'paint', color: '#c8102e', emissive: '#000' }]), { environment });
    assert.throws(() => environment.destroy(), /loading scene uses it/);
    const scene = await pending;
    scene.destroy();
    environment.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a shared environment is retained during scene loading and released after its last scene', async () => {
  const { engine, fake } = await rig();
  try {
    const before = memory(engine);
    const allocation = new Set(fake.live);
    const [environment, other] = await Promise.all([
      engine.createEnvironment(hdr, { size: 16 }), engine.createEnvironment(hdr, { size: 16 }),
    ]);
    const cubeBytes = 6 * 8 * (16 * 16 + 8 * 8 + 16 * 16);
    const tableBytes = ENVIRONMENT_BRDF_SIZE ** 2 * 8;
    // Two cube pairs and one shared table remain after both bakes.
    assert.deepEqual(memory(engine), [before[0], before[1] + cubeBytes * 2 + tableBytes, before[2]]);
    const pending = engine.createScene(content(), { environment });
    assert.throws(() => environment.destroy(), /loading scene uses it/);
    const a = await pending;
    const b = await engine.createScene(content(), { environment });
    const c = await engine.createScene(content(), { environment: other });
    assert.equal(a.internal.environment, b.internal.environment);
    assert.equal(a.internal.environment.brdf, c.internal.environment.brdf);
    c.destroy();
    other.destroy();
    a.destroy();
    assert.throws(() => environment.destroy(), /live or loading scene/);
    b.destroy();
    const bad = content();
    await assert.rejects(engine.createScene({ ...bad, meshes: [] }, { environment }), /out of range/);
    environment.destroy();
    assert.equal(environment.destroyed, true);
    assert.throws(() => engine.defaultEnvironment.destroy(), /belongs to the engine/);
    assert.deepEqual(memory(engine), [before[0], before[1] + tableBytes, before[2]]);
    assert.deepEqual(sameMembers(fake.live, allocation), { missing: [], extra: ['texture environment BRDF'] });
    await assert.rejects(engine.createScene(content(), { environment }), /must be live and belong to this engine/);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a scene holds its environment from the call on, also when it loads code first, and lets go on failure', async () => {
  const { engine, fake } = await rig();
  try {
    const environment = await engine.createEnvironment(hdr, { size: 16 });
    // Each of these awaits before the backend's build begins: picking's code, lines, the edits' code, TAA's passes.
    const pick = (name: string) => {
      const data = content();
      return { ...data, meshes: data.meshes.map(m => m.name === name ? { ...m, pick: true } : m) };
    };
    const ways: [string, () => Promise<Scene>][] = [
      ['pick', () => engine.createScene(pick('crate'), { environment })],
      ['lines', () => engine.createScene(content(), { environment, lines: true })],
      ['editable', () => engine.createScene(content(), { environment, editable: true })],
      ['taa', () => { engine.post.taa = true; return engine.createScene(content(), { environment }); }],
    ];
    for (const [way, make] of ways) {
      const pending = make();
      assert.throws(() => environment.destroy(), /loading scene uses it/, way);
      const scene = await pending;
      assert.throws(() => environment.destroy(), /live or loading scene/, way);
      scene.destroy();
    }
    engine.post.taa = false;
    // A build that fails after the hold, early (picking a skinned mesh) and late (the content), gives it back.
    await assert.rejects(engine.createScene(pick('figure'), { environment }), /picking supports static meshes and rigid parts/);
    await assert.rejects(engine.createScene({ ...content(), meshes: [] }, { environment, lines: true }), /out of range/);
    // A dead environment is refused at once.
    environment.destroy();
    assert.equal(environment.destroyed, true);
    await assert.rejects(engine.createScene(pick('crate'), { environment }), /must be live and belong to this engine/);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a scene whose content has a record of lights holds its environment while it loads the name resolver', async () => {
  const { engine, fake } = await rig();
  try {
    const environment = await engine.createEnvironment(hdr, { size: 16 });
    const pending = engine.createScene({ ...content(), lights: { sun: { kind: 'directional', direction: [0, -1, 0] } } }, { environment });
    assert.throws(() => environment.destroy(), /loading scene uses it/);
    const scene = await pending;
    assert.equal(scene.lights.sun.kind, 'directional');
    scene.destroy();
    environment.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('invalid input and GPU validation errors release allocations and allow a fresh environment bake', async () => {
  for (const validationErrorAt of [undefined, 1, 2]) {
    const { engine, fake } = await rig({ validationErrorAt });
    try {
      const before = memory(engine);
      const allocation = new Set(fake.live);
      const input = validationErrorAt ? hdr : { ...hdr, data: new Float32Array([-1, 0, 0, 0, 0, 0]) };
      await assert.rejects(engine.createEnvironment(input, { size: 16 }), /invalid linear radiance|injected environment validation error/);
      assert.deepEqual(memory(engine), before);
      assert.deepEqual(sameMembers(fake.live, allocation), { missing: [], extra: [] });
      // A failed BRDF bake must clear its shared promise. A later scene can use the retried maps.
      const environment = await engine.createEnvironment(hdr, { size: 16 });
      const scene = await engine.createScene(content(), { environment });
      assert.equal(scene.internal.environment.ggx, true);
      scene.destroy();
      environment.destroy();
      assert.deepEqual(sameMembers(fake.live, allocation), { missing: [], extra: ['texture environment BRDF'] });
      assert.deepEqual(fake.misuse, []);
    } finally {
      engine.destroy();
      fake.restore();
    }
  }
});

test('destroying the engine during environment pipeline compilation rejects the load', async () => {
  const { engine, fake } = await rig({ slowPipelines: true });
  try {
    const before = fake.created.pipeline;
    const loading = engine.createEnvironment(hdr);
    for (let i = 0; i < 10 && fake.created.pipeline === before; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(fake.created.pipeline > before, 'environment pipelines started compiling');
    engine.destroy();
    await assert.rejects(loading, /engine was destroyed/);
    assert.deepEqual(memory(engine), [0, 0, 0]);
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

function sameMembers(a: Set<FakeResource>, b: Set<FakeResource>): { missing: string[]; extra: string[] } {
  const missing = [...b].filter((x) => !a.has(x)).map((x) => `${x.kind} ${x.label}`);
  const extra = [...a].filter((x) => !b.has(x)).map((x) => `${x.kind} ${x.label}`);
  return { missing, extra };
}

async function collect(): Promise<void> {
  // WeakRef targets stay alive to the end of the job that created or read them.
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
  }
}

// ---- the ledger ----

test('the ledger: a child scope counts in its parent, release takes back exactly what was added', () => {
  const { device } = countingFree();
  const root = createMemory();
  const a = createBuffer(device, root, 'a', 10, 0); // 16 bytes (the minimum)
  const scene = createMemory(root);
  const b = createBuffer(device, scene, 'b', 100, 0);
  createTexture(device, scene, { size: [4, 4], format: 'rgba8unorm', usage: 0, mipLevelCount: 3 });
  createTexture(device, scene, { size: [8, 8], format: 'rgba16float', usage: 0 }, true);
  assert.deepEqual([root.bufferBytes, root.textureBytes, root.targetBytes], [16 + 100, 64 + 16 + 4, 512]);
  const grown = replaceBuffer(device, scene, b, 'b', 1001, 0);
  assert.ok((b as unknown as { destroyed: boolean }).destroyed);
  assert.equal(scene.bufferBytes, 1004);
  assert.equal(root.bufferBytes, 16 + 1004);
  release(scene, grown);
  release(scene, grown); // twice: nothing
  release(scene, a); // not the scene's: nothing
  assert.equal(root.bufferBytes, 16);
  releaseScope(scene);
  assert.deepEqual([root.bufferBytes, root.textureBytes, root.targetBytes], [16, 0, 0]);
  assert.equal(scene.owned.size, 0);
  releaseScope(scene); // twice: nothing
  assert.throws(() => createBuffer(device, scene, 'late', 4, 0), (e: unknown) => e instanceof EngineError && /destroyed/.test(e.message));
  assert.equal((a as unknown as { destroyed: boolean }).destroyed, false);
});

function countingFree(): { device: GPUDevice } {
  const make = (label: string) => { const r = { label, destroyed: false, destroy() { r.destroyed = true; } }; return r; };
  return { device: { createBuffer: (d: { label: string }) => make(d.label), createTexture: (d: { label?: string }) => make(d.label ?? '') } as unknown as GPUDevice };
}

test('every buffer, texture and query set is created through the ledger (src/gpu/resources.ts, resources-webgpu.ts, resources-gl.ts, block-textures-*.ts)', () => {
  // A direct device.createBuffer elsewhere would be an object no scope records, so no destroy() would free it.
  // src/audio is excluded: AudioContext.createBuffer is Web Audio, not WebGPU. The block-compressed textures' modules
  // record what they make in the same scopes; they are apart so that only the texture upload loads them.
  const ledger = ['resources.ts', 'resources-webgpu.ts', 'resources-gl.ts', 'block-textures-webgpu.ts', 'block-textures-gl.ts'].map((f) => join(ROOT, 'src', 'gpu', f));
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (path !== join(ROOT, 'src', 'audio')) walk(path); continue; }
      if (!entry.name.endsWith('.ts') || ledger.includes(path)) continue;
      readFileSync(path, 'utf8').split('\n').forEach((line, i) => {
        if (/\.(createBuffer|createTexture|createQuerySet)\s*\(/.test(line)) offenders.push(`${relative(ROOT, path)}:${i + 1}: ${line.trim()}`);
        if (/\.requestDevice\s*\(/.test(line) && !path.endsWith(join('gpu', 'gpu.ts'))) offenders.push(`${relative(ROOT, path)}:${i + 1}: ${line.trim()}`);
      });
    }
  };
  walk(join(ROOT, 'src'));
  assert.deepEqual(offenders, []);
});

// ---- scene.destroy ----

test('scene.destroy releases what the scene owns, grown storage included, to the byte; another live scene keeps drawing', async () => {
  const r = await rig();
  try {
    const keep = await r.engine.createScene(content());
    frames(r, keep, 2); // render targets, bloom chain, depth of field: the engine's own, allocated by the first frame
    const before = new Set(r.fake.live), bytes = memory(r.engine);
    const createdBefore = { ...r.fake.created }, destroyedBefore = { ...r.fake.destroyed };

    const scene = await r.engine.createScene(content(), { dynamicCapacity: 2, jointCapacity: 4 });
    exercise(r, scene);
    const grown = memory(r.engine);
    assert.ok(grown[0] > bytes[0] && grown[1] > bytes[1] && grown[2] > bytes[2], `${grown} > ${bytes}`);
    assert.ok(r.fake.destroyed.buffer > (destroyedBefore.buffer ?? 0), 'growth replaced buffers');

    scene.destroy();
    assert.deepEqual(memory(r.engine), bytes);
    assert.deepEqual(sameMembers(r.fake.live, before), { missing: [], extra: [] });
    // Everything created while the scene lived was destroyed with it (or replaced by it as it grew).
    for (const kind of ['buffer', 'texture']) {
      assert.equal((r.fake.created[kind] ?? 0) - (createdBefore[kind] ?? 0), (r.fake.destroyed[kind] ?? 0) - (destroyedBefore[kind] ?? 0), kind);
    }
    const submits = r.fake.submits;
    frames(r, keep, 3);
    assert.equal(r.fake.submits, submits + 3);
    assert.deepEqual(r.fake.misuse, []);
    scene.destroy(); // twice: nothing
    assert.deepEqual(memory(r.engine), bytes);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('a destroyed scene: every object dead, every call a no-op or an EngineError at the call, nothing reaches the GPU', async () => {
  const r = await rig();
  try {
    const scene = await r.engine.createScene(content());
    const h = scene.add('crate');
    const position = h.position;
    const element = new FakeElement();
    const labels = createLabels(scene, { container: new FakeContainer() as unknown as HTMLElement });
    labels.add(element as unknown as HTMLElement, { follow: h, offset: [0, 2, 0] });
    frames(r, scene, 1);
    assert.equal(element.removed, 0);
    scene.destroy();
    const submits = r.fake.submits;
    const dead = (e: unknown): boolean => e instanceof EngineError && /destroyed/.test(e.message);
    assert.equal(element.removed, 1);
    assert.equal(h.alive, false);
    assert.equal(h.remove(), false);
    assert.throws(() => h.slot, dead);
    assert.throws(() => position.set(1, 2, 3), dead);
    // Every own property of a Scene is listed here: a new method must say what it does on a destroyed scene.
    type Expect = { returns: unknown } | { throws: true } | { check: (v: unknown) => boolean };
    const expect: Record<string, [unknown[], Expect]> = {
      destroyed: [[], { returns: true }], instancesAlive: [[], { returns: 0 }],
      add: [['crate'], { throws: true }],
      lights: [[], { throws: true }], addLight: [[content().lights[0]], { throws: true }],
      addEmitter: [['smoke'], { throws: true }],
      createGroup: [[], { throws: true }], findByName: [['a'], { throws: true }], findAllByName: [['a'], { throws: true }],
      findById: [['a'], { throws: true }], findByTag: [[{ any: ['a'] }], { throws: true }], tags: [[{}], { throws: true }],
      joints: [[], { check: (v) => (v as Float32Array).length === 0 }], transforms: [[], { check: (v) => (v as Float32Array).length === 0 }],
      labelHost: [[], { check: (v) => (v as Scene['labelHost']).labels === null }],
      internal: [[], { throws: true }], attachments: [[], { throws: true }],
      clearColor: [[], { check: (v) => (v as Float64Array).length === 3 }], fog: [[], { returns: null }], particles: [[], { returns: null }], maxInstances: [[], { check: (v) => typeof v === 'number' }],
      volumes: [[], { throws: true }],
      volumeCaps: [[], { returns: null }],
      irradianceGridCaps: [[], { returns: null }],
      updateIrradianceGrid: [[{ irradiance: new Float32Array(18) }], { throws: true }],
      // The record stays readable and writable; nothing reads it any more.
      ambient: [[], { check: (v) => (v as Scene['ambient']).sky.length === 3 && (v as Scene['ambient']).intensity === 0 }],
      generationLimit: [[], { check: (v) => typeof v === 'number' }], exposure: [[], { returns: 1 }], envIntensity: [[], { returns: 1 }],
      lightCulling: [[], { returns: 'auto' }],
      allocateJoints: [[4], { throws: true }],
      markMoved: [[1, 1], { returns: undefined }],
      fields: [[], { check: (v) => (v as Float32Array).length === 0 }], fieldStride: [[], { returns: 0 }], fieldOffset: [['k'], { returns: -1 }],
      markFields: [[0, 1], { returns: undefined }],
      stretch: [[], { check: (v) => (v as Float32Array).length === 0 }],
      markStretched: [[1, 1], { returns: undefined }],
      materials: [[], { throws: true }],
      screen: [[], { returns: null }],
      setLayerIntensity: [[0, 2], { returns: undefined }],
      freeJoints: [[256, 4], { returns: undefined }], markJoints: [[256, 4], { returns: undefined }],
      pick: [[new Float32Array(6), {}], { returns: false }], pickAll: [[new Float32Array(6), []], { returns: 0 }], pickBytes: [[], { returns: 0 }],
      createLines: [[{ kind: 'points', positions: [0, 0, 0] }], { throws: true }], edit: [[], { throws: true }],
      createGuides: [[], { throws: true }],
      pickLines: [[r.camera, { x: 0, y: 0, width: 4, height: 4 }, 1, 1, { point: new Float32Array(3) }], { returns: false }],
      destroy: [[], { returns: undefined }],
    };
    assert.deepEqual(Object.keys(scene).filter((k) => !(k in expect)), [], 'Scene properties without a stated behaviour after destroy');
    for (const [key, [args, e]] of Object.entries(expect)) {
      const d = Object.getOwnPropertyDescriptor(scene, key)!;
      const run = (): unknown => (typeof d.value === 'function' ? (d.value as (...a: unknown[]) => unknown).apply(scene, args) : (scene as unknown as Record<string, unknown>)[key]);
      if ('throws' in e) assert.throws(run, dead, key);
      else if ('returns' in e) assert.deepEqual(run(), e.returns, key);
      else assert.ok(e.check(run()), key);
    }
    scene.lightCulling = 'flat'; // a write: no-op
    assert.throws(() => r.engine.frame(scene, r.camera, (now += 16)), dead);
    assert.throws(() => r.engine.start(scene, r.camera), dead);
    assert.equal(r.fake.submits, submits);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('destroyed inside the update of its own frame: the frame ends after the update, nothing is encoded', async () => {
  const r = await rig();
  try {
    const keep = await r.engine.createScene(content());
    frames(r, keep, 1);
    const bytes = memory(r.engine), before = new Set(r.fake.live);
    const scene = await r.engine.createScene(content());
    exercise(r, scene);
    const submits = r.fake.submits;
    r.engine.frame(scene, r.camera, (now += 16), () => {
      const object = scene.add('crate');
      scene.destroy();
      assert.throws(() => object.position.set(0, 0, 0), /destroyed/);
    });
    assert.equal(r.fake.submits, submits);
    assert.deepEqual(memory(r.engine), bytes);
    assert.deepEqual(sameMembers(r.fake.live, before), { missing: [], extra: [] });
    frames(r, keep, 1);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('start inside update replaces the next frame and keeps after with the submitted frame', async t => {
  const r = await rig();
  t.after(() => { r.engine.destroy(); r.fake.restore(); });
  const a = await r.engine.createScene(content()), b = await r.engine.createScene(content());
  const log: string[] = [];
  r.engine.start(a, r.camera, () => {
    log.push('update a');
    r.engine.start(b, r.camera, () => log.push('update b'), () => log.push('after b'));
  }, () => log.push('after a'));
  r.fake.stepFrame(16);
  r.fake.stepFrame(32);
  assert.deepEqual(log, ['update a', 'after a', 'update b', 'after b']);
  assert.equal(r.fake.pendingFrames(), 1);
});

test('the loop stops before its next frame when its scene is destroyed, between frames or in its update; start resumes it', async () => {
  const r = await rig();
  try {
    const a = await r.engine.createScene(content());
    r.engine.start(a, r.camera);
    let submits = r.fake.submits;
    assert.equal(r.fake.stepFrame(16), 1);
    assert.equal(r.fake.submits, submits + 1);
    a.destroy();
    submits = r.fake.submits;
    r.fake.stepFrame(32);
    assert.equal(r.fake.submits, submits);
    assert.equal(r.fake.pendingFrames(), 0, 'no frame requested after the loop stopped');

    const b = await r.engine.createScene(content());
    let k = 0, after = 0;
    r.engine.start(b, r.camera, () => { if (++k === 2) b.destroy(); }, () => { after++; });
    submits = r.fake.submits;
    for (let i = 0; i < 4; i++) r.fake.stepFrame(48 + i * 16);
    assert.equal(r.fake.submits, submits + 1, 'only the frame before the one that destroyed it was drawn');
    assert.equal(after, 1);
    assert.equal(r.fake.pendingFrames(), 0);

    const c = await r.engine.createScene(content());
    r.engine.start(c, r.camera);
    submits = r.fake.submits;
    r.fake.stepFrame(200);
    assert.equal(r.fake.submits, submits + 1);
    r.engine.stop();
    assert.equal(r.fake.pendingFrames(), 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('a scene build that fails part-way keeps nothing it created', async () => {
  const r = await rig();
  try {
    const keep = await r.engine.createScene(content());
    frames(r, keep, 1);
    const bytes = memory(r.engine), before = new Set(r.fake.live), createdTextures = r.fake.created.texture;
    // The normal map slot names an sRGB base-colour texture: material creation fails after the textures were uploaded.
    const bad = content([material('wrong', { normalTexture: 0 })]);
    await assert.rejects(r.engine.createScene(bad), /cannot be used as normal/);
    assert.ok(r.fake.created.texture > createdTextures, 'the build had uploaded textures');
    assert.deepEqual(memory(r.engine), bytes);
    assert.deepEqual(sameMembers(r.fake.live, before), { missing: [], extra: [] });
    frames(r, keep, 1);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('scenes created and destroyed in a loop: no pipeline, counter, live object or reachable scene state is left behind', async () => {
  const r = await rig();
  try {
    const cycle = async (): Promise<Scene> => {
      const scene = await r.engine.createScene(content(), { dynamicCapacity: 2, jointCapacity: 4 });
      exercise(r, scene);
      return scene;
    };
    (await cycle()).destroy(); // warm-up: the engine's lazy objects and the scene's pipeline variants
    const pipelines = r.fake.created.pipeline, modules = r.fake.created.shaderModule;
    const bytes = memory(r.engine), live = new Set(r.fake.live);
    const kept: Scene[] = []; // the game may keep dead Scene objects: they must hold nothing
    const refs: WeakRef<object>[] = [];
    // In a function of its own, so no temporary of this async function's frame holds what it reads.
    const track = (scene: Scene): void => {
      const rs = scene.internal;
      refs.push(new WeakRef(rs), new WeakRef(rs.frameBindGroup), new WeakRef(rs.world.opaqueBundles.find((b) => b !== null)![0]), new WeakRef(rs.dynamic.stores.recordBuffer));
    };
    for (let i = 0; i < 20; i++) {
      const scene = await cycle();
      track(scene);
      scene.destroy();
      kept.push(scene);
      assert.deepEqual(memory(r.engine), bytes, `cycle ${i}`);
      assert.equal(r.fake.live.size, live.size, `cycle ${i}`);
    }
    assert.equal(r.fake.created.pipeline, pipelines, 'no pipeline created after the first scene');
    assert.equal(r.fake.created.shaderModule, modules);
    assert.equal(r.engine.stats.lateCompiles, 0);
    assert.deepEqual(sameMembers(r.fake.live, live), { missing: [], extra: [] });
    await collect();
    assert.deepEqual(refs.map((w, i) => (w.deref() === undefined ? -1 : i)).filter((i) => i >= 0), [], 'scene state still reachable');
    assert.equal(kept.length, 20);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('a destroyed scene that picked and could be edited is held by nothing: not by picking, not by the edit listeners', async () => {
  const r = await rig();
  try {
    const picking = content();
    const data = { ...picking, meshes: picking.meshes.map((m) => (m.name === 'crate' ? { ...m, pick: true } : m)) };
    const refs: WeakRef<object>[] = [];
    const kept: Scene[] = [];
    // In a function of its own, as above.
    const run = async (editable: boolean): Promise<void> => {
      const scene = await r.engine.createScene(data, { editable });
      scene.add('crate');
      frames(r, scene, 1);
      scene.pick(new Float32Array([0, 0.5, 9, 0, 0, -1]), createMeshHit());
      const rs = scene.internal;
      refs.push(new WeakRef(rs), new WeakRef(rs.dynamic.transforms), new WeakRef(rs.dynamic.recordsU32));
      scene.destroy();
      kept.push(scene);
    };
    await run(false);
    await run(true);
    await collect();
    assert.deepEqual(refs.map((w, i) => (w.deref() === undefined ? -1 : i)).filter((i) => i >= 0), [], 'scene state still reachable');
    assert.equal(kept.length, 2);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('a destroyed scene is held by nothing, whatever it was created with', async () => {
  const same = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
  const depth = { name: 'seen', depth: true, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * sceneDepthAt(c.uv); }' };
  let camera: Camera | null = null;
  const variants: [string, SceneOptions, (scene: Scene) => Promise<void> | void][] = [
    ['groups', { groups: true }, (scene) => {
      const group = scene.createGroup();
      group.add(scene.add('crate'));
      group.add(scene.lights[0]);
      // The test's camera outlives the scene, as a game's does.
      group.add(camera!);
      group.visible = false;
    }],
    ['guides', { lines: true }, async (scene) => {
      const guides = await scene.createGuides();
      guides.bounds(scene.add('crate'));
      guides.grid();
    }],
    ['cutoff', { cutoff: { distance: { hideBeyond: 50, showWithin: 40 } } }, () => {}],
    ['screen passes', { screen: [{ name: 'first', hook: depth }, { name: 'second', hook: same }] }, () => {}],
  ];
  for (const [name, options, use] of variants) {
    const r = await rig();
    camera = r.camera;
    try {
      const refs: WeakRef<object>[] = [];
      const kept: Scene[] = [];
      // In a function of its own, as above.
      const run = async (): Promise<void> => {
        const scene = await r.engine.createScene(content(), options);
        await use(scene);
        frames(r, scene, 2);
        const rs = scene.internal;
        refs.push(new WeakRef(rs), new WeakRef(rs.dynamic.transforms), new WeakRef(rs.dynamic.recordsU32));
        scene.destroy();
        kept.push(scene);
      };
      await run();
      await run();
      await collect();
      assert.deepEqual(refs.map((w, i) => (w.deref() === undefined ? -1 : i)).filter((i) => i >= 0), [], `${name}: scene state still reachable`);
      assert.equal(kept.length, 2);
    } finally {
      r.engine.destroy();
      r.fake.restore();
    }
  }
});

test('a scene with new materials compiles only its own variants, while it is built', async () => {
  const r = await rig();
  try {
    const first = await r.engine.createScene(content());
    frames(r, first, 1);
    first.destroy();
    let pipelines = r.fake.created.pipeline;
    const same = await r.engine.createScene(content());
    assert.equal(r.fake.created.pipeline, pipelines, 'the same content needs nothing new');
    frames(r, same, 1);
    same.destroy();
    const other = r.engine.createScene(content([material('glow', { emissiveTexture: 0 })]));
    const during = r.fake.created.pipeline;
    const scene = await other;
    pipelines = r.fake.created.pipeline;
    assert.ok(during > 0 && pipelines > 0);
    frames(r, scene, 2);
    assert.equal(r.fake.created.pipeline, pipelines, 'nothing compiled by its frames');
    assert.equal(r.engine.stats.lateCompiles, 0);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

// ---- engine.destroy ----

/**
 * Checks the device's listeners (and that it is destroyed) and returns a weak reference to it. Sync
 * and separate, so no temporary of the async test's frame keeps the device alive.
 */
function weakDevice(fake: FakeWebGpu, listeners: number, destroyed = false): WeakRef<object> {
  const device = fake.device()!;
  assert.equal(device.listeners('uncapturederror'), listeners);
  assert.equal(device.destroyed, destroyed);
  return new WeakRef(device as object);
}

test('engine.destroy releases everything, stops the loop, removes its listener, unconfigures the canvas; nothing stays reachable', async () => {
  const r = await rig();
  const environment = await r.engine.createEnvironment(hdr, { size: 16 });
  const a = await r.engine.createScene(content()), b = await r.engine.createScene(content(), { environment });
  exercise(r, b);
  r.engine.start(a, r.camera);
  r.fake.stepFrame(16);
  const deviceRef = weakDevice(r.fake, 1);
  r.engine.destroy();
  try {
    assert.equal(r.fake.live.size, 0, [...r.fake.live].map((x) => `${x.kind} ${x.label}`).join(', '));
    weakDevice(r.fake, 0, true);
    assert.equal(r.fake.contextConfigured(), false);
    assert.equal(r.fake.pendingFrames(), 0);
    assert.deepEqual(memory(r.engine), [0, 0, 0]);
    assert.ok(a.destroyed && b.destroyed && r.engine.destroyed);
    assert.ok(environment.destroyed && r.engine.defaultEnvironment.destroyed);
    const dead = (e: unknown): boolean => e instanceof EngineError && /destroyed/.test(e.message);
    assert.throws(() => r.engine.frame(a, r.camera, 100), dead);
    assert.throws(() => r.engine.start(a, r.camera), dead);
    await assert.rejects(r.engine.createScene(content()), dead);
    await assert.rejects(r.engine.createEnvironment(hdr), dead);
    r.engine.stop();
    r.engine.resize(10, 10, 1);
    r.engine.setColorLut(null);
    r.engine.createCamera();
    r.engine.destroy(); // twice: nothing
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.fake.restore();
  }
  // The test still holds the engine, both scenes, the environment, the camera and the canvas, as a game might.
  await collect();
  assert.equal(deviceRef.deref(), undefined, 'the device is still reachable');
  assert.ok(r.engine && a && b && environment && r.camera && r.fake.canvas);
});

test('resize listeners see the final clamped backing store, can unsubscribe, and stop on destroy', async () => {
  const r = await rig();
  try {
    const seen: number[][] = [];
    const stop = onResize(r.engine, (w, h, x, y) => {
      assert.deepEqual([x, y], [r.fake.canvas.width, r.fake.canvas.height]);
      seen.push([w, h, x, y]);
    });
    r.engine.resize(80, 60, 1);
    r.engine.resize(80, 60, 1);
    r.engine.resize(80, 60, 2);
    assert.deepEqual(seen.slice(-2), [[80, 60, 80, 60], [80, 60, 160, 120]]);
    const count = seen.length;
    stop(); stop();
    r.engine.resize(120, 80, 1);
    assert.equal(seen.length, count);
    onResize(r.engine, w => { if (w === 64) r.engine.destroy(); });
    onResize(r.engine, w => assert.notEqual(w, 64));
    r.engine.resize(64, 64, 1);
    assert.throws(() => onResize(r.engine, () => {}), /destroyed/);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('engine.resize clamps non-finite and non-positive dimensions and devicePixelRatio', async () => {
  const r = await rig();
  try {
    r.engine.resize(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN);
    assert.equal(r.fake.canvas.width, 1);
    assert.equal(r.fake.canvas.height, 1);
    r.engine.resize(120, 80, -2);
    assert.equal(r.fake.canvas.width, 120);
    assert.equal(r.fake.canvas.height, 80);
    r.engine.resize(-50, 0, 2);
    assert.equal(r.fake.canvas.width, 2);
    assert.equal(r.fake.canvas.height, 2);
    r.engine.destroy();
  } finally {
    r.fake.restore();
  }
});

for (const lostDeviceNoOps of [false, true]) {
  for (const when of ['at once', 'after the build uploaded its textures'] as const) {
    test(`engine.destroy while a scene loads (${when}; a destroyed device ${lostDeviceNoOps ? 'no-ops, as in a browser' : 'throws'}): createScene rejects, nothing of the scene stays`, async () => {
      const r = await rig({ lostDeviceNoOps, slowPipelines: true });
      try {
        // A material on a texture set the engine has not compiled: the build awaits new pipelines after its uploads.
        const loading = r.engine.createScene(content([material('glow', { emissiveTexture: 0 })]));
        const textures = r.fake.created.texture, submits = r.fake.submits;
        if (when !== 'at once') for (let k = 0; k < 100 && r.fake.created.texture === textures; k++) await Promise.resolve();
        assert.ok(when === 'at once' ? r.fake.created.texture === textures : r.fake.created.texture > textures, when);
        // Its textures exist and their mips wait for the mip pipelines (uploadTextures): the scene's scope, released by
        // createScene's catch, destroys them.
        if (when !== 'at once') assert.equal(r.fake.submits, submits, 'the upload waits for the mip pipelines');
        r.engine.destroy();
        const created = { ...r.fake.created };
        await assert.rejects(loading, (e: unknown) => e instanceof EngineError && /destroyed while the scene was loading/.test(e.message));
        assert.equal(r.fake.live.size, 0, [...r.fake.live].map((x) => `${x.kind} ${x.label}`).join(', '));
        assert.deepEqual(memory(r.engine), [0, 0, 0]);
        // The build stops even on a browser-like device that keeps returning objects after destroy.
        assert.deepEqual(r.fake.created, created, 'no GPU resources created after destroy');
        assert.deepEqual(r.fake.misuse, []);
      } finally {
        r.fake.restore();
      }
    });
  }
}

test('engine.destroy inside an update ends that frame; the loop does not run again', async () => {
  const r = await rig();
  try {
    const scene = await r.engine.createScene(content());
    const submits = r.fake.submits;
    r.engine.start(scene, r.camera, () => r.engine.destroy());
    r.fake.stepFrame(16);
    assert.equal(r.fake.submits, submits);
    assert.equal(r.fake.pendingFrames(), 0);
    assert.equal(r.fake.live.size, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.fake.restore();
  }
});

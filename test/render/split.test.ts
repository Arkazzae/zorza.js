// The main pass split (ARCHITECTURE §20, Frame slots; piece G2), under the fake
// WebGPU of fakes.ts: a frame that does not split encodes the one main pass as
// before and allocates nothing of the split; a forced split encodes part A and
// part B with exactly the commands of the one pass between them, group 3 bound
// in part B, the copy (no MSAA) or the depth resolve (a part-B reader) between
// the parts, the timer's gap slot; opaqueColor is the engine's, allocated once,
// remade on resize, released with the engine; steady split frames create
// nothing; 'previous' never splits. With glass, part A ends at DynamicSet.glassStart
// and part B draws the glass first. A visible solid or blended glass draw requests the split.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent, type Tier } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { FEATURE_DISPERSION, materialFeatures } from '../../src/render/materials.ts';
import { createSplitRequest, initForwardPass, prepareSplit } from '../../src/render/forward-pass.ts';
import { allocatedSize, createTargets } from '../../src/render/targets.ts';
import { TIERS } from '../../src/render/quality.ts';
import { PASS_AMBIENT, PASS_COUNT, PASS_GLASS, type PostChain } from '../../src/render/post-chain.ts';
import { createMemory, mipCount } from '../../src/gpu/resources.ts';
import type { PipelineCache } from '../../src/gpu/pipeline-cache.ts';

function mesh(name: string, material: number, size = 1): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-size, 0, -size], aabbMax: [size, size, size], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, material }],
  };
}

function material(name: string, m: Partial<MaterialDesc> = {}): MaterialDesc {
  return {
    name, roughnessFactor: 0.5, ...m,
  };
}

/** Opaque, mask and blended statics (one chunk with a blend bundle), a shadowed spot light. */
function content(): SceneContent & { materials: MaterialDesc[] } {
  const at = (mesh: number, x: number, z: number) => ({ mesh, position: [x, 0, z] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number], scale: 1 });
  return {
    meshes: [mesh('floor', 0, 8), mesh('crate', 1), mesh('pane', 2), mesh('cloth', 3)],
    textures: [],
    materials: [
      material('floor'), material('crate', { roughnessFactor: 0.3 }),
      material('glass', { alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.4] }),
      material('cloth', { alphaMode: 'mask', doubleSided: true }),
    ],
    statics: [at(0, 0, 0), at(1, -2, 0), at(1, 2, 0), at(2, 0, 1), at(3, 1, -1)],
    lights: [{ kind: 'spot', position: [0, 5, 2], direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 50, range: 20, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true }],
  };
}

interface Rig { fake: FakeWebGpu; engine: Engine; camera: Camera; log: Logged[] }

/** One render pass or copy of a frame's command encoder: its label and the commands recorded in it. */
interface Logged { label: string; timestamps?: { begin?: number; end?: number }; calls: string[]; copy?: { from: string; to: string; width: number; height: number } }

/** Gives every object a stable name: its label and an id. */
function namer(): (o: unknown) => string {
  const ids = new WeakMap<object, number>();
  let next = 0;
  return (o) => {
    if (o === null || typeof o !== 'object') return String(o);
    if (!ids.has(o)) ids.set(o, next++);
    const l = (o as { label?: string }).label;
    return `${l ?? (o as { kind?: string }).kind ?? 'object'}#${ids.get(o)}`;
  };
}

async function rig(tier: Tier): Promise<Rig> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier });
  const camera = engine.createCamera();
  lookAt(camera, 0, 4, 9, 0, 0, 0);
  // Every encoder records its passes and copies (the fake checks resources; this keeps the order).
  const log: Logged[] = [];
  const name = namer();
  const device = fake.device()! as unknown as { createCommandEncoder: () => GPUCommandEncoder };
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const enc = make() as unknown as Record<string, (...a: unknown[]) => unknown>;
    const begin = enc.beginRenderPass, copy = enc.copyTextureToTexture;
    enc.beginRenderPass = (desc: unknown) => {
      const d = desc as GPURenderPassDescriptor;
      const tw = d.timestampWrites;
      const entry: Logged = { label: d.label ?? '', calls: [], ...(tw ? { timestamps: { begin: tw.beginningOfPassWriteIndex, end: tw.endOfPassWriteIndex } } : {}) };
      log.push(entry);
      const pass = begin(desc) as Record<string, (...a: unknown[]) => unknown>;
      for (const k of Object.keys(pass)) {
        const f = pass[k];
        if (k === 'setViewport' || k === 'setScissorRect' || k === 'end') continue;
        pass[k] = (...a: unknown[]) => {
          entry.calls.push(`${k}(${a.map(x => (Array.isArray(x) ? `[${x.map(name).join(',')}]` : name(x))).join(',')})`);
          return f(...a);
        };
      }
      return pass;
    };
    enc.copyTextureToTexture = (a: unknown, b: unknown, size: unknown) => {
      const s = size as GPUExtent3DDict;
      log.push({ label: 'copy', calls: [], copy: { from: (a as { texture: { label: string } }).texture.label, to: (b as { texture: { label: string } }).texture.label, width: s.width, height: s.height ?? 1 } });
      return copy(a, b, size);
    };
    return enc as unknown as GPUCommandEncoder;
  };
  return { fake, engine, camera, log };
}

let now = 0;
/** Renders one frame and returns the passes and copies of the main pass: from its first forward pass to its last. */
function frame(r: Rig, scene: Scene): Logged[] {
  r.log.length = 0;
  r.engine.frame(scene, r.camera, (now += 16.7));
  const first = r.log.findIndex(e => e.label.startsWith('forward'));
  let last = -1;
  r.log.forEach((e, i) => { if (e.label.startsWith('forward')) last = i; });
  return first < 0 ? [] : r.log.slice(first, last + 1);
}

async function populated(r: Rig): Promise<Scene> {
  const scene = await r.engine.createScene(content());
  for (let i = 0; i < 6; i++) scene.setPosition(scene.spawn(i % 2 ? 'pane' : 'crate'), i - 3, 0.5, 2);
  return scene;
}

const without3 = (calls: string[]): string[] => calls.filter(c => !c.startsWith('setBindGroup(3,'));
const memory = (e: Engine): number[] => [e.stats.bufferBytes, e.stats.textureBytes, e.stats.targetBytes];

test('a frame that does not split encodes the one main pass as before and allocates nothing of the split', async () => {
  const r = await rig('high');
  try {
    const scene = await populated(r);
    for (let k = 0; k < 3; k++) {
      const main = frame(r, scene);
      assert.deepEqual(main.map(e => e.label), ['forward']);
      assert.deepEqual(main[0].timestamps, { begin: 0, end: 1 });
      assert.ok(!main[0].calls.some(c => c.startsWith('setBindGroup(3,')));
    }
    const s = r.engine.stats;
    assert.equal(s.opaqueColor, 0);
    assert.equal(s.opaqueColorBytes, 0);
    assert.equal(s.gpuMs.glass, 0);
    assert.ok(![...r.fake.live].some(x => x.label === 'opaque colour'));
    assert.equal(PASS_AMBIENT, PASS_GLASS + 1);
    assert.equal(PASS_COUNT, PASS_AMBIENT + 1);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

for (const tier of ['high', 'low'] as const) {
  test(`${tier}: a forced split encodes part A and part B with the one pass's commands between them, group 3 bound in part B`, async () => {
    const r = await rig(tier);
    try {
      const scene = await populated(r);
      // Shadows, first-frame targets, and the effects nobody asked for, issued one pipeline a frame after the first.
      for (let k = 0; k < 8; k++) frame(r, scene);
      const single = frame(r, scene);
      assert.deepEqual(single.map(e => e.label), ['forward']);
      const targetsBefore = r.engine.stats.targetBytes;
      scene.internal.split.force = true;
      const split = frame(r, scene);
      const msaa = tier !== 'low';
      assert.deepEqual(split.map(e => e.label), msaa ? ['forward A', 'forward B'] : ['forward A', 'copy', 'forward B']);
      const a = split[0], b = split[split.length - 1];
      // Slot 0 spans both parts; the gap between them is the glass slot.
      assert.deepEqual(a.timestamps, { begin: 0, end: PASS_GLASS * 2 });
      assert.deepEqual(b.timestamps, { begin: PASS_GLASS * 2 + 1, end: 1 });
      // The one pass's commands, in order, split between the parts: solids in A, blended items in B.
      assert.deepEqual([...a.calls, ...without3(b.calls)], single[0].calls);
      assert.ok(a.calls.length > 0 && without3(b.calls).length > 0, 'both parts draw');
      assert.ok(!a.calls.some(c => c.startsWith('setBindGroup(3,')));
      assert.match(b.calls[0], /^setBindGroup\(3,forward\.targets#/);
      // Bound again after the static blend bundles, before the dynamic blended draws.
      const bundles = b.calls.findIndex(c => c.startsWith('executeBundles('));
      assert.ok(bundles > 0);
      assert.match(b.calls[bundles + 1], /^setBindGroup\(3,forward\.targets#/);
      const s = r.engine.stats;
      assert.equal(s.opaqueColor, 1);
      const w = s.renderWidth, h = s.renderHeight;
      if (!msaa) assert.deepEqual(split[1].copy, { from: 'scene colour', to: 'opaque colour', width: w, height: h });
      // opaqueColor: the engine's render target at the targets' allocated size (canvas × maxRenderScale), every
      // level, allocated by this frame and counted once.
      const aw = allocatedSize(r.fake.canvas.width, r.engine.knobs.maxRenderScale), ah = allocatedSize(r.fake.canvas.height, r.engine.knobs.maxRenderScale);
      assert.ok(tier !== 'low' || (w < aw && h <= ah), 'low draws into a sub-rectangle');
      let bytes = 0;
      for (let l = 0, lw = aw, lh = ah; l < mipCount(aw, ah); l++, lw = Math.max(1, lw >> 1), lh = Math.max(1, lh >> 1)) bytes += lw * lh * 4;
      assert.equal(s.opaqueColorBytes, bytes);
      assert.equal(s.targetBytes, targetsBefore + bytes);
      // Steady split frames create nothing.
      const created = { ...r.fake.created };
      for (let k = 0; k < 4; k++) frame(r, scene);
      for (const kind of ['texture', 'view', 'bindGroup', 'sampler', 'buffer', 'bindGroupLayout', 'pipeline']) {
        assert.equal(r.fake.created[kind] ?? 0, created[kind] ?? 0, kind);
      }
      // Off again: the one pass, with the same commands; opaqueColor stays for the next split frame.
      scene.internal.split.force = false;
      const again = frame(r, scene);
      assert.deepEqual(again.map(e => e.label), ['forward']);
      assert.deepEqual(again[0].calls, single[0].calls);
      assert.equal(r.engine.stats.opaqueColor, 0);
      assert.deepEqual(r.fake.misuse, []);
    } finally {
      r.engine.destroy();
      r.fake.restore();
    }
  });
}

test('split=depth: part A\'s depth is resolved between the parts where the tier has scene depth, and not elsewhere', async () => {
  for (const tier of ['high', 'medium'] as const) {
    const r = await rig(tier);
    try {
      const scene = await populated(r);
      scene.internal.split.depth = true;
      frame(r, scene);
      const split = frame(r, scene);
      const readable = tier === 'high';
      assert.deepEqual(split.map(e => e.label), readable ? ['forward A', 'depth resolve', 'forward B'] : ['forward A', 'forward B'], tier);
      if (readable) assert.equal(split[1].timestamps, undefined, 'timed with the gap, not as the post chain\'s resolve');
      assert.equal(r.engine.stats.opaqueColor, 1);
      assert.equal(r.engine.stats.opaqueDepth, readable ? 1 : 0);
      if (readable) {
        // With depth of field on, the post chain resolves the depth again after part B (the glass's depth, G3).
        r.engine.post.depthOfField = true;
        frame(r, scene); // issues what depth of field still needs
        await new Promise((resolve) => setTimeout(resolve, 0));
        frame(r, scene);
        const labels = r.log.map(e => e.label);
        const b = labels.indexOf('forward B');
        assert.equal(labels[b - 1], 'depth resolve');
        assert.equal(labels[b + 1], 'depth resolve');
      }
      assert.deepEqual(r.fake.misuse, []);
    } finally {
      r.engine.destroy();
      r.fake.restore();
    }
  }
});

test('split=show binds opaqueColor to the output pass, and the scene colour again when it ends', async () => {
  const r = await rig('high');
  try {
    const scene = await populated(r);
    const reads = (): string => {
      const out = r.log.find(e => e.label === 'output')!;
      return out.calls.find(c => c.startsWith('setBindGroup(0,'))!;
    };
    frame(r, scene);
    const before = reads();
    scene.internal.split.show = true;
    frame(r, scene);
    assert.notEqual(reads(), before);
    frame(r, scene);
    const shown = reads();
    scene.internal.split.show = false;
    frame(r, scene);
    assert.notEqual(reads(), shown);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('under a forced split: resize remakes opaqueColor and group 3, scene.destroy and engine.destroy release to the byte', async () => {
  const r = await rig('high');
  try {
    const keep = await populated(r);
    keep.internal.split.force = true;
    frame(r, keep);
    frame(r, keep);
    const old = [...r.fake.live].find(x => x.label === 'opaque colour')!;
    assert.ok(old);
    r.fake.canvas.width = 80; r.fake.canvas.height = 60;
    const after = frame(r, keep);
    assert.deepEqual(after.map(e => e.label), ['forward A', 'forward B']);
    assert.ok(old.destroyed, 'the old opaqueColor is released on resize');
    const fresh = [...r.fake.live].filter(x => x.label === 'opaque colour');
    assert.equal(fresh.length, 1);
    assert.equal(r.engine.stats.opaqueColorBytes > 0, true);
    // A second scene split too: what it owns goes back to the byte; opaqueColor is the engine's and stays.
    const bytes = memory(r.engine), live = new Set(r.fake.live);
    const other = await populated(r);
    other.internal.split.force = true;
    frame(r, other);
    frame(r, other);
    other.destroy();
    assert.deepEqual(memory(r.engine), bytes);
    assert.equal(r.fake.live.size, live.size);
    frame(r, keep);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    assert.equal(r.fake.live.size, 0, [...r.fake.live].map(x => `${x.kind} ${x.label}`).join(', '));
    assert.deepEqual(memory(r.engine), [0, 0, 0]);
    assert.deepEqual(r.fake.misuse, []);
    r.fake.restore();
  }
});

test('knobs: opaqueColor is \'exact\' on every tier; under \'previous\' the split never runs and nothing is made', () => {
  for (const [name, k] of Object.entries(TIERS)) assert.equal(k.opaqueColor, 'exact', name);
  const pass = initForwardPass(undefined);
  const t = createTargets('rg11b10ufloat', 4, 1, true);
  const post = { needsDepth: false, outputDirty: false, depth: null } as unknown as PostChain;
  const mem = createMemory();
  const req = createSplitRequest();
  req.force = true; req.depth = true; req.show = true;
  const unused = new Proxy({}, { get: () => { throw new Error('nothing may be created'); } });
  prepareSplit(unused as GPUDevice, unused as PipelineCache, mem, pass, t, post, req, { ...TIERS.high, opaqueColor: 'previous' });
  assert.equal(pass.split, false);
  assert.equal(pass.timerMask, 0);
  assert.equal(pass.shown, null);
  assert.equal(post.outputDirty, false);
  assert.deepEqual([mem.bufferBytes, mem.textureBytes, mem.targetBytes], [0, 0, 0]);
});

test('visible glass splits automatically, draws before blend bundles and binds the captured background', async () => {
  const r = await rig('high');
  try {
    const base = content(), glass = { transmissionFactor: 0.8 };
    const scene = await r.engine.createScene({
      ...base,
      materials: [
        ...base.materials, material('solid glass', { glass, roughnessFactor: 0 }), material('double-sided glass', { glass, doubleSided: true }),
        material('masked glass', { glass, alphaMode: 'mask' }),
      ],
    });
    const { dynamic: dyn, materials } = scene.internal;
    const groups = materials.bindGroupOf.subarray(4);
    assert.equal(new Set(groups).size, 3, 'glass materials with the same textures separate alpha and culling state');
    const h = scene.spawn('crate', { materials: [4] });
    scene.setPosition(h, 0, 0.5, 2);
    const draws = (calls: string[]): string[] => calls.filter(c => c.startsWith('drawIndexed(') || c.startsWith('executeBundles('));
    const split = frame(r, scene);
    assert.deepEqual(split.map(e => e.label), ['forward A', 'forward B']);
    const [a, b] = split;
    assert.equal(dyn.opaqueEnd - dyn.glassStart, 1, 'one solid glass draw');
    const bd = draws(b.calls);
    assert.ok(bd[0].startsWith('drawIndexed(') && bd[1].includes('.blend#'), 'part B opens with the glass, then the static blend bundle');
    assert.match(b.calls[0], /^setBindGroup\(3,forward\.targets#/, 'group 3 bound before it');
    assert.ok(b.calls.filter(c => c.startsWith('setBindGroup(3,')).length >= 2, 'group 3 rebound after the blend bundle');
    assert.ok(b.calls.some(c => c.startsWith('setPipeline(') && c.includes('.glass0')), 'real glass pipeline');

    scene.setPosition(h, 1000, 0.5, 2);
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward'], 'a culled pane needs no split');
    scene.setPosition(h, 0, 0.5, 2);
    scene.internal.split.skipBlended = true;
    const skipped = frame(r, scene);
    assert.deepEqual(skipped.map(e => e.label), ['forward']);
    assert.deepEqual(draws(skipped[0].calls), draws(a.calls), 'blend=0 draws only part A in one pass');

    scene.internal.split.force = true;
    const skippedSplit = frame(r, scene);
    assert.deepEqual(draws(skippedSplit[0].calls), draws(a.calls));
    assert.deepEqual(draws(skippedSplit[1].calls), [], 'part B draws nothing');
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('dispersive and ordinary glass sharing textures use different part B pipelines', async () => {
  const r = await rig('high');
  try {
    const base = content(), glass = { transmissionFactor: 1, thicknessFactor: 0.5 };
    const plain = material('plain', { glass, roughnessFactor: 0 });
    const tinted = material('dispersion', { glass: { ...glass, dispersion: 0.5 }, roughnessFactor: 0 });
    assert.equal(materialFeatures({ ...plain, glass: { ...glass, dispersion: 0 } }), materialFeatures(plain));
    assert.equal(materialFeatures(tinted, null, true) & FEATURE_DISPERSION, 0, 'single-pass fallback');
    assert.equal(materialFeatures({ ...tinted, ior: 1 }) & FEATURE_DISPERSION, 0);
    assert.equal(materialFeatures({ ...tinted, ior: 1 + Number.EPSILON }) & FEATURE_DISPERSION, 0, 'IOR rounds to one on the GPU');
    assert.equal(materialFeatures({ ...tinted, glass: { transmissionFactor: 1, dispersion: 1 } }) & FEATURE_DISPERSION, 0);
    const scene = await r.engine.createScene({ ...base, materials: [...base.materials, plain, tinted] });
    assert.notEqual(scene.internal.materials.bindGroupOf[4], scene.internal.materials.bindGroupOf[5]);
    const old = scene.spawn('crate', { materials: [4] }), dispersed = scene.spawn('crate', { materials: [5] });
    scene.setPosition(old, -1, 0.5, 2);
    scene.setPosition(dispersed, 1, 0.5, 2);
    const f = frame(r, scene);
    assert.deepEqual(f.map(e => e.label), ['forward A', 'forward B']);
    const pipelines = f[1].calls.filter(c => c.startsWith('setPipeline(') && c.includes('.glass0'));
    assert.equal(pipelines.length, 2);
    assert.equal(pipelines.filter(p => p.includes('.dispersion')).length, 1);
    assert.equal(r.engine.stats.lateCompiles, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

function glassMipLabels(width: number, height: number, tier: Tier): string[] {
  const scale = TIERS[tier].maxRenderScale;
  const levels = mipCount(allocatedSize(width, scale), allocatedSize(height, scale));
  return Array.from({ length: levels - 1 }, (_, i) => `glass mip ${i + 1}`);
}

test('visible rough glass fills the capture chain after the MSAA resolve and reuses it until resize', async () => {
  const r = await rig('high');
  try {
    const base = content(), glass = { transmissionFactor: 0.8 };
    const scene = await r.engine.createScene({
      ...base,
      materials: [
        ...base.materials, material('polished glass', { glass, roughnessFactor: 0 }),
        material('rough glass', { glass, roughnessFactor: 0.65 }),
        material('no refraction blur', { glass, roughnessFactor: 0.65, ior: 1 }),
      ],
    });
    const polished = scene.spawn('crate', { materials: [4] });
    const rough = scene.spawn('crate', { materials: [6] });
    scene.setPosition(polished, -1, 0.5, 2);
    scene.setPosition(rough, 1, 0.5, 2);
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward A', 'forward B'], 'roughness zero and IOR one read only level zero');
    scene.setMaterial(rough, 5);
    const f = frame(r, scene);
    const expected = ['forward A', ...glassMipLabels(r.fake.canvas.width, r.fake.canvas.height, 'high'), 'forward B'];
    assert.deepEqual(f.map(e => e.label), expected);
    assert.equal(scene.internal.dynamic.opaqueEnd - scene.internal.dynamic.glassStart, 1, 'one draw instances the two glass materials');
    for (const mip of f.slice(1, -1)) {
      assert.ok(mip.calls.some(c => c.startsWith('setPipeline(glass.mip.')), mip.label);
      assert.ok(mip.calls.some(c => c === 'draw(3)'), mip.label);
    }
    // Warm the third canvas view before counting allocations, and let the effects nobody asked for go out.
    for (let k = 0; k < 8; k++) frame(r, scene);
    const created = { ...r.fake.created };
    r.engine.post.renderScale = 0.77;
    assert.deepEqual(frame(r, scene).map(e => e.label), expected);
    for (const kind of ['texture', 'view', 'bindGroup', 'pipeline']) assert.equal(r.fake.created[kind], created[kind], kind);
    scene.setVisible(rough, false);
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward A', 'forward B'], 'a hidden pane cannot request blur');
    scene.setVisible(rough, true);
    scene.setPosition(rough, 1000, 0.5, 2);
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward A', 'forward B'], 'a culled pane cannot request blur');
    scene.setPosition(rough, 1, 0.5, 2);
    r.engine.resize(131, 73, 1);
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward A', ...glassMipLabels(131, 73, 'high'), 'forward B']);
    scene.internal.split.force = true;
    scene.internal.split.skipBlended = true;
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward A', 'forward B'], 'forcing the capture alone does not build mips');
    assert.equal(r.engine.stats.lateCompiles, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('blended glass alone requests part A colour, including with single-sample rendering', async () => {
  const r = await rig('low');
  try {
    const base = content();
    const scene = await r.engine.createScene({
      ...base,
      materials: [...base.materials, material('transmissive blend', { glass: { transmissionFactor: 1 }, alphaMode: 'blend', roughnessFactor: 0.6 })],
    });
    const h = scene.spawn('pane', { materials: [4] });
    scene.setPosition(h, 0, 0.5, 2);
    const f = frame(r, scene);
    assert.deepEqual(f.map(e => e.label), ['forward A', 'copy', ...glassMipLabels(r.fake.canvas.width, r.fake.canvas.height, 'low'), 'forward B']);
    assert.equal(scene.internal.dynamic.blendedGlassVisible, true);
    assert.equal(scene.internal.dynamic.glassStart, scene.internal.dynamic.opaqueEnd);
    assert.ok(r.log.some(e => e.copy?.to === 'opaque colour'));
    scene.setVisible(h, false);
    assert.deepEqual(frame(r, scene).map(e => e.label), ['forward']);
    assert.equal(scene.internal.dynamic.blendedGlassVisible, false);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
});

test('previous draws glass as a blend without creating an opaque colour target', async () => {
  const r = await rig('high');
  const knobs = r.engine.knobs as { opaqueColor: 'exact' | 'previous' };
  const saved = knobs.opaqueColor;
  knobs.opaqueColor = 'previous';
  try {
    const base = content();
    const scene = await r.engine.createScene({
      ...base,
      materials: [...base.materials, material('fallback glass', { glass: { transmissionFactor: 1 } })],
    });
    const h = scene.spawn('crate', { materials: [4] });
    scene.setPosition(h, 0, 0.5, 2);
    const f = frame(r, scene);
    assert.deepEqual(f.map(e => e.label), ['forward']);
    assert.ok(f[0].calls.some(c => c.startsWith('setPipeline(') && c.includes('.blend.') && c.includes('.glass0.fallback')));
    assert.equal(r.engine.stats.opaqueColorBytes, 0);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    knobs.opaqueColor = saved;
    r.engine.destroy();
    r.fake.restore();
  }
});

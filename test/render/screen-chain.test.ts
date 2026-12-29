// Screen pass chains (SceneOptions.screen as a list): the plan (order, shared scratch targets, refusals), the passes a
// frame encodes on the fake devices of both backends, what is left after a resize, a view list and a failed build, and
// water beside contact lighting. Pictures are examples/pass-chain-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, createWater, lookAt, type Engine, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { contactLighting } from '../../src/materials/interior.ts';
import { planScreenChain, type ScreenChainContext } from '../../src/render/screen-chain-plan.ts';
import { historyHolds } from '../../src/render/screen-chain-shared.ts';
import { SCREEN_ENGINE_NAMES, type ScreenHookDef } from '../../src/render/screen-hooks.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const SAME = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
const DEPTH = { name: 'seen', depth: true, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * sceneDepthAt(c.uv); }' };
const SHOW = { name: 'show', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }' };
const ADD = { name: 'add', params: { gain: 'f32' as const }, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + maskAt(c.uv).rgb * c.params.gain; }' };
const TRAIL = { name: 'trail', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { let p = lastAt(c.uv); return mix(hdr, p.rgb, 0.5 * p.a); }' };

const context: ScreenChainContext = {
  engineNames: new Set(SCREEN_ENGINE_NAMES), fogSpace: null, maxTextures: 16, floatTargets: true, maxSize: 4096,
};
const plan = (list: readonly ScreenPassDesc[], over: Partial<ScreenChainContext> = {}, registry = new Map<string, ScreenHookDef>()) =>
  planScreenChain(list, { ...context, ...over }, registry, null);
const half = { scale: 0.5 };

test('passes run by stage then list order, and scratch targets are shared only where their spans do not overlap', async () => {
  const p = await plan([
    { name: 'late', hook: SHOW, stage: 'after-output' },
    { name: 'a', hook: SAME, output: half },
    { name: 'b', hook: ADD, output: half, inputs: { mask: 'a' } },
    { name: 'c', hook: ADD, output: half, inputs: { mask: 'b' } },
    { name: 'd', hook: ADD, inputs: { mask: 'c' } },
    { name: 'after', hook: SAME, stage: 'after-temporal' },
  ]);
  assert.deepEqual(p.passes.map((x) => x.name), ['a', 'b', 'c', 'd', 'after', 'late']);
  const slot = (n: string) => p.passes.find((x) => x.name === n)!.slot;
  // a lives [a, b], b [b, c], c [c, d]: b cannot share a's (read while b is drawn), c can.
  assert.notEqual(slot('a'), slot('b'));
  assert.equal(slot('c'), slot('a'));
  // The writing passes copy the scene colour at full size; 'after' takes d's copy, the display pass another.
  const copy = (n: string) => p.passes.find((x) => x.name === n)!.copySlot;
  assert.equal(copy('after'), copy('d'));
  assert.notEqual(copy('late'), copy('d'));
  assert.equal(p.slots.length, 4);
  assert.equal(p.copiesColor, true);
  assert.equal(p.afterOutput, true);
  assert.equal(p.needsDepth, false);
});

test('a history pass keeps textures of its own, outside the pool', async () => {
  const p = await plan([
    { name: 'trail', hook: TRAIL, output: {}, history: true, inputs: { last: 'history' } },
    { name: 'put', hook: ADD, inputs: { mask: 'trail' } },
  ]);
  assert.equal(p.passes[0].slot, -1);
  assert.deepEqual(p.passes[0].sources, [{ history: true, pass: 0 }]);
  assert.deepEqual(p.passes[1].sources, [{ history: false, pass: 0 }]);
  assert.equal(p.slots.length, 1);
});

test('beforeVolumes is a source no pass writes, refused after the output pass and where no picture is kept', async () => {
  const meter = { name: 'meter', hook: ADD, output: half, inputs: { mask: 'beforeVolumes' } };
  const p = await plan([meter], { splits: true });
  assert.equal(p.beforeVolumes, true);
  assert.deepEqual(p.passes[0].sources, [{ history: false, pass: -1 }]);
  assert.equal((await plan([{ name: 'x', hook: SAME }], { splits: true })).beforeVolumes, false);
  await assert.rejects(plan([meter]), /screen pass meter: it reads 'beforeVolumes', which this tier keeps no picture for/);
  await assert.rejects(plan([{ name: 'x', hook: { name: 'd', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return maskAt(c.uv).rgb; }' }, stage: 'after-output', inputs: { mask: 'beforeVolumes' } }], { splits: true }), /after the output pass/);
  await assert.rejects(plan([{ name: 'beforeVolumes', hook: SAME }], { splits: true }), /or is 'color', 'depth', 'history' or 'beforeVolumes'/);
});

test('a pass with an output of four channels may return vec4f; any other is refused by name', async () => {
  const FOUR = { name: 'four', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f { return vec4f(hdr, c.uv.x); }' };
  for (const format of ['rgba8unorm', 'rgba16float'] as const) {
    assert.equal((await plan([{ name: 'x', hook: FOUR, output: { format } }])).passes[0].def.four, true);
  }
  await assert.rejects(plan([{ name: 'x', hook: FOUR }]), /screen pass x: it returns vec4f, which only a pass with an output stores/);
  for (const output of [{}, { format: 'r8unorm' as const }]) {
    await assert.rejects(plan([{ name: 'x', hook: FOUR, output }]), /screen pass x: it returns vec4f, and output.format '(color|r8unorm)' keeps no fourth value/);
  }
});

test('every refusal names its pass', async () => {
  const bad: [readonly ScreenPassDesc[], RegExp][] = [
    [[], /empty list/],
    [[{ name: 'x', hook: ADD, inputs: { mask: 'x' } }], /screen pass x: input mask reads and writes the same target/],
    [[{ name: 'x', hook: ADD, output: {}, inputs: { mask: 'y' } }, { name: 'y', hook: ADD, output: {}, inputs: { mask: 'x' } }], /screen pass x: its inputs form a cycle: x reads y reads x/],
    [[{ name: 'x', hook: ADD, inputs: { mask: 'nope' } }], /screen pass x: input mask names an unknown pass 'nope'/],
    [[{ name: 'x', hook: ADD, inputs: { mask: 'y' } }, { name: 'y', hook: SAME, output: {} }], /screen pass x: input 'y' runs after it/],
    [[{ name: 'y', hook: SAME }, { name: 'x', hook: ADD, inputs: { mask: 'y' } }], /screen pass x: pass 'y' writes the scene colour/],
    [[{ name: 'x', hook: SAME }, { name: 'x', hook: SAME }], /screen pass x: two passes/],
    [[{ name: 'x', hook: TRAIL, inputs: { last: 'history' } }], /screen pass x: input last reads 'history'/],
    [[{ name: 'x', hook: SAME, history: true }], /screen pass x: history keeps/],
    [[{ name: 'x', hook: SHOW, stage: 'after-output', textureViews: true }], /screen pass x: a view into a texture/],
    [[{ name: 'x', hook: SHOW }], /fn display works on display colour/],
    [[{ name: 'x', hook: SAME, stage: 'after-output' }], /declares fn display, not fn grade/],
    [[{ name: 'x', hook: SAME, stage: 'middle' as 'after-output' }], /screen pass x: stage 'middle'/],
    [[{ name: 'x', hook: SAME, output: { format: 'r32float' as 'color' } }], /screen pass x: output format 'r32float'/],
    [[{ name: 'x', hook: SAME, output: { scale: 2 } }], /screen pass x: output.scale/],
    [[{ name: 'x', hook: SAME, output: { size: [8192, 1] } }], /screen pass x: output.size is above/],
    [[{ name: 'x', hook: SAME, params: { nope: 1 } }], /'nope' is not a parameter/],
  ];
  for (const [list, message] of bad) await assert.rejects(plan(list), message, String(message));
});

test("more inputs than the context samples, or a format it cannot draw, is refused or skipped with its readers", async () => {
  const many: ScreenPassDesc[] = Array.from({ length: 15 }, (_, i) => ({ name: `s${i}`, hook: SAME, output: {} }));
  const inputs: Record<string, string> = { d: 'depth' };
  for (let i = 0; i < 15; i++) inputs[`s${i}`] = `s${i}`;
  // Scene colour, depth and 15 outputs: 17.
  await assert.rejects(plan([...many, { name: 'all', hook: SAME, inputs }]), /screen pass all: it binds 17 textures and this context takes 16/);
  const float: ScreenPassDesc[] = [
    { name: 'hdr', hook: SAME, output: { format: 'rgba16float' }, compat: 'skip' },
    { name: 'use', hook: ADD, inputs: { mask: 'hdr' }, compat: 'skip' },
    { name: 'rest', hook: SAME },
  ];
  assert.deepEqual((await plan(float, { floatTargets: false })).passes.map((p) => p.name), ['rest']);
  await assert.rejects(plan([{ ...float[0], compat: 'refuse' }], { floatTargets: false }), /screen pass hdr: this context cannot draw into rgba16float/);
  await assert.rejects(plan([float[0], { ...float[1], compat: undefined }], { floatTargets: false }), /screen pass use: its input 'hdr' is left out/);
});

test('a refused list registers no hook name', async () => {
  const registry = new Map<string, ScreenHookDef>();
  await assert.rejects(plan([{ name: 'x', hook: SAME }, { name: 'y', hook: ADD, inputs: { mask: 'x' } }], {}, registry), /writes the scene colour/);
  assert.equal(registry.size, 0);
});

test('history holds only for the frame after, with the same camera and no cut', () => {
  const key = { frame: -1, camera: null as object | null, cuts: 0 }, a = {}, b = {};
  assert.equal(historyHolds(key, 0, a, 0), false);
  assert.equal(historyHolds(key, 1, a, 0), true);
  assert.equal(historyHolds(key, 3, a, 0), false);
  assert.equal(historyHolds(key, 4, b, 0), false);
  assert.equal(historyHolds(key, 5, b, 1), false);
  assert.equal(historyHolds(key, 6, b, 1), true);
});

// ---------------------------------------------------------------------------
// WebGPU

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

const LIST: ScreenPassDesc[] = [
  { name: 'mask', hook: DEPTH, output: { scale: 0.5, format: 'r8unorm' } },
  { name: 'add', hook: ADD, inputs: { mask: 'mask' }, params: { gain: 0.25 } },
  { name: 'trail', hook: TRAIL, output: {}, history: true, inputs: { last: 'history' }, stage: 'after-temporal' },
  { name: 'show', hook: SHOW, stage: 'after-output' },
];

/** The labels of the render passes and copies encoded from now on, in order. */
function labels(fake: ReturnType<typeof installFakeWebGpu>): string[] {
  const list: string[] = [];
  const device = fake.device() as unknown as { createCommandEncoder(d?: unknown): Record<string, (...a: never[]) => unknown> };
  const create = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (d) => {
    const e = create(d) as unknown as {
      beginRenderPass(p: { label?: string }): Record<string, (...a: never[]) => unknown>;
      copyTextureToTexture(a: unknown, b: { texture: { label?: string } }, s: unknown): void;
    };
    const begin = e.beginRenderPass.bind(e), copy = e.copyTextureToTexture.bind(e);
    e.beginRenderPass = (p) => { list.push(p.label ?? ''); return begin(p); };
    e.copyTextureToTexture = (a, b, s) => { list.push(`copy ${b.texture.label}`); copy(a, b, s); };
    return e as unknown as Record<string, (...a: never[]) => unknown>;
  };
  return list;
}

const chained = (l: string[]) => l.filter((x) => /screen|taa resolve|^output|depth resolve/.test(x));

test('WebGPU: passes encode around the temporal resolve and the output pass, and everything goes with the scene', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.post.taa = true;
    const warm = await engine.createScene(content());
    engine.frame(warm, camera, 0);
    warm.destroy();
    const live = fake.live.size, bytes = [engine.stats.targetBytes, engine.stats.bufferBytes];
    const scene = await engine.createScene(content(), { screen: LIST });
    const seen = labels(fake);
    for (let f = 1; f < 5; f++) engine.frame(scene, camera, f * 16);
    seen.length = 0;
    engine.frame(scene, camera, 96);
    assert.deepEqual(chained(seen), [
      'depth resolve', 'screen pass mask', 'copy screen chain 1', 'screen pass add', 'taa resolve', 'screen pass trail',
      'output', 'copy screen chain 2', 'screen pass show', 'screen chain blit',
    ]);
    scene.screen!.pass('add').params.gain = 0.5;
    assert.throws(() => scene.screen!.pass('nope'), /no screen pass is called 'nope'/);
    engine.resize(90, 70, 1);
    engine.frame(scene, camera, 112);
    const chainTextures = () => [...fake.live].filter((t) => /^screen (chain|history)/.test(t.label) && t.kind === 'texture');
    // Slots mask, copy and display copy, two history textures, the display target.
    assert.equal(chainTextures().length, 6);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    assert.equal(chainTextures().length, 0);
    engine.resize(64, 48, 1);
    const again = await engine.createScene(content());
    engine.frame(again, camera, 128);
    again.destroy();
    assert.deepEqual([engine.stats.targetBytes, engine.stats.bufferBytes], bytes, 'the bytes return');
    assert.equal(fake.live.size, live);
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('WebGPU: a failed list leaves nothing behind and its names free', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const live = fake.live.size;
    await assert.rejects(engine.createScene(content(), { screen: [{ name: 'a', hook: SAME }, { name: 'b', hook: ADD, inputs: { mask: 'zz' } }] }), /screen pass b/);
    await assert.rejects(engine.createScene(content(), { screen: LIST, screenParams: { gain: 1 } }), /screenParams/);
    assert.equal(fake.live.size, live);
    const other = await engine.createScene(content(), { screen: [{ name: 'a', hook: { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, h: vec3f) -> vec3f { return h * 0.5; }' } }] });
    other.destroy();
    engine.destroy();
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('WebGPU: a portal and the canvas view run their own chain in either order, and a released list leaves nothing', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera(), other = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    lookAt(other, 3, 2, 3, 0, 0, 0);
    const base = content();
    const world = { ...base, textures: [{ name: 'portal', target: { width: 32, height: 16 }, usage: 'color' }] } as unknown as SceneContent;
    const scene = await engine.createScene(world, { screen: [
      { name: 'both', hook: DEPTH, textureViews: true }, { name: 'canvas', hook: SAME },
    ] });
    const bytes = engine.stats.targetBytes;
    const portal = { camera: other, destination: 0 }, main = { camera };
    for (const list of [[portal, main], [main, portal]]) {
      const views = await engine.prepareViews(scene, list);
      const seen = labels(fake);
      engine.frameViews(scene, views, 16);
      const order = seen.filter((x) => x.startsWith('screen pass'));
      assert.deepEqual(order, list[0] === portal ? ['screen pass both', 'screen pass both', 'screen pass canvas'] : ['screen pass both', 'screen pass canvas', 'screen pass both']);
      views.release();
      assert.equal(engine.stats.targetBytes, bytes, 'the list takes its chain targets with it');
      assert.ok(![...fake.live].some((t) => t.label.startsWith('screen chain ') && t.kind === 'texture'));
    }
    scene.destroy();
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('WebGPU: water runs after contact lighting in one scene, each with its own parameters', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const water = createWater({ bounds: [-2, -2, 2, 2], height: 0.25 });
    const scene = await engine.createScene({ ...content(), water }, { screen: contactLighting(), screenParams: { contact: [4, 1, 0.5, 0.1] } });
    const seen = labels(fake);
    engine.frame(scene, camera, 0);
    assert.deepEqual(seen.filter((x) => x.startsWith('screen pass')), ['screen pass contactLighting', 'screen pass zorzaWater']);
    scene.screen!.params.contact = [2, 1, 0.5, 0.1];
    assert.throws(() => scene.screen!.pass('zorzaWater'), /no screen pass/);
    water.height = 0.5;
    water.reflections = false;
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    await assert.rejects(async () => engine.createScene({ ...content(), water }, { screen: SAME }), /list of passes, or one hook that reads depth/);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

test('water.reflections off uploads a reach of 0 and keeps the number written', async () => {
  const water = createWater({ bounds: [0, 0, 1, 1], reach: 9, reflections: false });
  let sent: Record<string, readonly number[]> = {};
  const block = { data: new Float32Array(16), dirty: false };
  const made = (water as unknown as { createScene(create: (c: object, o: { screenParams: Record<string, readonly number[]> }) => Promise<object>, c: object, o: undefined): Promise<object> });
  await made.createScene(async (_c, o) => { sent = o.screenParams; return { destroyed: false, internal: { screen: { values: block } } }; }, {}, undefined);
  // waterPlane: height, reach, refraction, reflectance.
  assert.equal(sent.waterPlane[1], 0);
  assert.equal(block.data[5], 0);
  water.reflections = true;
  assert.equal(block.data[5], 9);
  assert.equal(water.reach, 9);
  assert.throws(() => { water.reflections = 1 as unknown as boolean; }, /water.reflections/);
});

// ---------------------------------------------------------------------------
// WebGL 2

for (const float of [true, false]) {
  test(`WebGL 2 (${float ? 'float' : '8-bit'} scene): the chain draws, resizes and leaves nothing`, async () => {
    const fake = createFakeGl({ extensions: float ? ['EXT_color_buffer_float'] : [] });
    const canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
    const engine: Engine = await createEngine(canvas, { backend: 'webgl2', tier: 'low' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      const warm = await engine.createScene(content());
      engine.frame(warm, camera, 0);
      warm.destroy();
      const live = fake.live.size, bytes = engine.stats.targetBytes;
      const scene = await engine.createScene(content(), { screen: LIST });
      const mark = fake.calls.length;
      for (let f = 1; f < 4; f++) engine.frame(scene, camera, f * 16);
      const calls = fake.calls.slice(mark);
      // Two copies a frame before the temporal stage and after the output pass, one blit to the canvas.
      assert.equal(calls.filter((c) => c[0] === 'copyTexSubImage2D').length, 6);
      assert.equal(calls.filter((c) => c[0] === 'blitFramebuffer' && c[5] === 0).length >= 3, true);
      engine.resize(80, 60, 1);
      engine.frame(scene, camera, 64);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
      engine.resize(64, 48, 1);
      const again = await engine.createScene(content());
      engine.frame(again, camera, 80);
      again.destroy();
      assert.equal(engine.stats.targetBytes, bytes);
      assert.equal(fake.live.size, live);
    } finally { engine.destroy(); }
    assert.deepEqual(fake.misuse, []);
    assert.deepEqual([...fake.live].map((o) => o.kind), []);
  });
}

// ---------------------------------------------------------------------------
// The history against the per-view record (taa-math.ts): cuts and frame gaps

/** A trail alone, so the one history flag of the chain is its source's (rect 2 of its uniform, the third float). */
const TRAILING: ScreenPassDesc[] = [{ name: 'trail', hook: TRAIL, output: {}, history: true, inputs: { last: 'history' }, stage: 'after-temporal' }];
const HOLDS = 2 * 4 + 2;

for (const taa of [true, false]) {
  test(`WebGPU: a single camera's trail ${taa ? 'keeps with TAA' : 'starts afresh without TAA'} across the frames of a view list`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const camera = engine.createCamera(), other = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      lookAt(other, 3, 2, 3, 0, 0, 0);
      engine.post.taa = taa;
      const scene = await engine.createScene(content(), { screen: TRAILING });
      // The main view's uniform is the first the trail writes; the list's view has one of its own.
      let main: unknown = null, holds = -1;
      const queue = (fake.device() as unknown as { queue: { writeBuffer(b: { label?: string }, o: number, d: ArrayBuffer): void } }).queue;
      const write = queue.writeBuffer.bind(queue);
      queue.writeBuffer = (b, o, d, ...rest: []) => {
        if (b.label === 'screen.trail.view' && (main ??= b) === b) holds = new Float32Array(d)[HOLDS];
        write(b, o, d, ...rest);
      };
      engine.frame(scene, camera, 16);
      assert.equal(holds, 0, 'the first frame has no history');
      engine.frame(scene, camera, 32);
      assert.equal(holds, 1);
      const list = await engine.prepareViews(scene, [{ camera: other }]);
      engine.frameViews(scene, list, 48);
      engine.frame(scene, camera, 64);
      assert.equal(holds, taa ? 1 : 0);
      engine.frame(scene, camera, 80);
      assert.equal(holds, 1);
      engine.cut();
      engine.frame(scene, camera, 96);
      assert.equal(holds, 0, 'a cut');
      list.release();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  });
}

test('WebGL 2: Engine.cut ends the single camera\'s trail and not a view\'s, which its list cuts', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: TRAILING });
    let now = 0;
    const holds = (draw: () => void): number => {
      const mark = fake.calls.length;
      draw();
      const rects = fake.calls.slice(mark).find((c) => c[0] === 'uniform4fv' && (c[2] as Float32Array).length === HOLDS + 2);
      return (rects![2] as Float32Array)[HOLDS];
    };
    const single = () => engine.frame(scene, camera, now += 16);
    single();
    assert.equal(holds(single), 1);
    engine.cut();
    assert.equal(holds(single), 0);
    const list = await engine.prepareViews(scene, [{ camera }]);
    const listed = () => engine.frameViews(scene, list, now += 16);
    listed();
    assert.equal(holds(listed), 1);
    engine.cut();
    assert.equal(holds(listed), 1, 'Engine.cut leaves the view, as its record says');
    assert.equal(list.record(0).colorValid || list.record(0).visibilityValid, true);
    list.cut(0);
    assert.equal(holds(listed), 0);
    list.release();
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
});

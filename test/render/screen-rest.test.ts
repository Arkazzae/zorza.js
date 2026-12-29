// A pass of a screen list at rest (scene.screen.pass(name).enabled = false): the commands of a frame on the fake
// devices of both backends. Pictures are examples/pass-chain-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent, type ScreenPassDesc, type ViewList } from '../../src/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const SAME = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
const DEPTH = { name: 'seen', depth: true, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * sceneDepthAt(c.uv); }' };
const SHOW = { name: 'show', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }' };
const ADD = { name: 'add', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + maskAt(c.uv).rgb; }' };
const TRAIL = { name: 'trail', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { let p = lastAt(c.uv); return mix(hdr, p.rgb, 0.5 * p.a); }' };
const half = { scale: 0.5 };

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

const LIST: ScreenPassDesc[] = [
  { name: 'mask', hook: DEPTH, output: { scale: 0.5, format: 'r8unorm' } },
  { name: 'add', hook: ADD, inputs: { mask: 'mask' } },
  { name: 'show', hook: SHOW, stage: 'after-output' },
];

const rest = (scene: Scene, ...names: string[]): void => { for (const name of names) scene.screen!.pass(name).enabled = false; };
const wake = (scene: Scene, ...names: string[]): void => { for (const name of names) scene.screen!.pass(name).enabled = true; };

interface Rig {
  readonly engine: Engine;
  readonly camera: Camera;
  readonly fake: ReturnType<typeof installFakeWebGpu>;
  /** Draws one frame of `scene`; the chain's passes and copies, the output pass and the depth resolve, in order. */
  frame(scene: Scene): string[];
  /** The values written to the uniform of the pass called `name` in the last frame it was written. */
  written(name: string): Float32Array;
  /** frame for a prepared view list. */
  views(scene: Scene, list: ViewList): string[];
}

async function webgpu(body: (rig: Rig) => Promise<void>, tier: 'low' | 'high' = 'high'): Promise<void> {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    let seen: string[] = [], time = 0;
    const uniforms = new Map<string, Float32Array>();
    const device = fake.device() as unknown as {
      createCommandEncoder(d?: unknown): {
        beginRenderPass(p: { label?: string }): unknown;
        copyTextureToTexture(a: unknown, b: { texture: { label?: string } }, s: unknown): void;
      };
      queue: { writeBuffer(b: { label?: string }, o: number, d: ArrayBuffer, ...rest: number[]): void };
    };
    const create = device.createCommandEncoder.bind(device), write = device.queue.writeBuffer.bind(device.queue);
    device.createCommandEncoder = (d) => {
      const e = create(d), begin = e.beginRenderPass.bind(e), copy = e.copyTextureToTexture.bind(e);
      e.beginRenderPass = (p) => { seen.push(p.label ?? ''); return begin(p); };
      e.copyTextureToTexture = (a, b, s) => { seen.push(`copy ${b.texture.label}`); copy(a, b, s); };
      return e;
    };
    device.queue.writeBuffer = (b, o, d, ...more) => {
      if (b.label?.startsWith('screen.') && b.label.endsWith('.view') && o === 0) uniforms.set(b.label.slice(7, -5), new Float32Array(d.slice(0)));
      write(b, o, d, ...more);
    };
    const drawn = (draw: () => void): string[] => {
      seen = [];
      draw();
      return seen.filter((x) => /screen|^output|depth resolve/.test(x));
    };
    await body({
      engine, camera, fake,
      frame: (scene) => drawn(() => engine.frame(scene, camera, time += 16)),
      views: (scene, list) => drawn(() => engine.frameViews(scene, list, time += 16)),
      written: (name) => uniforms.get(name)!,
    });
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
}

/** The "there is something to read" flag of a pass's first source. */
const HOLDS = 2 * 4 + 2;

test('a resting pass is not drawn nor its scene copy made, and waking one makes nothing', () => webgpu(async ({ engine, frame }) => {
  const scene = await engine.createScene(content(), { screen: LIST });
  const all = ['depth resolve', 'screen pass mask', 'copy screen chain 1', 'screen pass add', 'output', 'copy screen chain 2', 'screen pass show', 'screen chain blit'];
  frame(scene);
  assert.deepEqual(frame(scene), all);
  const textures = (): number => engine.stats.targetBytes;
  const bytes = textures();
  assert.equal(scene.screen!.pass('add').enabled, true);
  rest(scene, 'add');
  assert.equal(scene.screen!.pass('add').enabled, false);
  assert.deepEqual(frame(scene), all.filter((x) => x !== 'copy screen chain 1' && x !== 'screen pass add'));
  // The last pass to the canvas: the output pass draws there itself, and no display target is read.
  rest(scene, 'show');
  assert.deepEqual(frame(scene), ['depth resolve', 'screen pass mask', 'output']);
  // Nothing reads depth any more, so it is not resolved; nothing reads the mask, so nothing is cleared for it.
  rest(scene, 'mask');
  assert.deepEqual(frame(scene), ['output']);
  wake(scene, 'mask', 'add', 'show');
  assert.deepEqual(frame(scene), all);
  assert.equal(textures(), bytes);
  assert.equal(engine.stats.lateCompiles, 0);
}));

for (const tier of ['low', 'high'] as const) {
  test(`${tier}: passes that rest from the first frame wake to the depth they read`, () => webgpu(async ({ engine, frame }) => {
    const scene = await engine.createScene(content(), { screen: LIST });
    rest(scene, 'mask', 'add', 'show');
    assert.deepEqual(frame(scene), ['output']);
    wake(scene, 'mask', 'add', 'show');
    assert.ok(['screen pass mask', 'screen pass add', 'screen pass show'].every((pass) => frame(scene).includes(pass)));
    assert.equal(engine.stats.gpuErrors, 0);
  }, tier));
}

test('a reader of a resting pass finds its output cleared, once for a target of its own', () => webgpu(async ({ engine, frame }) => {
  const scene = await engine.createScene(content(), { screen: LIST });
  frame(scene);
  rest(scene, 'mask');
  assert.deepEqual(frame(scene).slice(0, 3), ['screen clear mask', 'copy screen chain 1', 'screen pass add']);
  assert.deepEqual(frame(scene).slice(0, 2), ['copy screen chain 1', 'screen pass add']);
  wake(scene, 'mask');
  assert.ok(frame(scene).includes('screen pass mask'));
  // It drew into the target, so the next rest clears again.
  rest(scene, 'mask');
  assert.ok(frame(scene).includes('screen clear mask'));
  // A resize makes a new target, which is cleared once too.
  engine.resize(90, 70, 1);
  assert.ok(frame(scene).includes('screen clear mask'));
  assert.ok(!frame(scene).includes('screen clear mask'));
}));

test('a shared scratch target is cleared in every frame something reads it', () => webgpu(async ({ engine, frame }) => {
  const scene = await engine.createScene(content(), { screen: [
    { name: 'a', hook: SAME, output: half },
    { name: 'b', hook: ADD, inputs: { mask: 'a' } },
    { name: 'c', hook: SAME, output: half },
    { name: 'd', hook: ADD, inputs: { mask: 'c' } },
  ] });
  frame(scene);
  rest(scene, 'c');
  for (let k = 0; k < 3; k++) assert.deepEqual(frame(scene).filter((x) => /pass a|clear|pass d/.test(x)), ['screen pass a', 'screen clear c', 'screen pass d']);
  rest(scene, 'd');
  assert.ok(!frame(scene).includes('screen clear c'), 'no reader, no clear');
}));

test('a history starts afresh after a rest, and nothing of a resting pass is read a frame late', () => webgpu(async ({ engine, frame, written }) => {
  const scene = await engine.createScene(content(), { screen: [
    { name: 'trail', hook: TRAIL, output: {}, history: true, inputs: { last: 'history' } },
    { name: 'late', hook: ADD, inputs: { mask: 'kept@last' } },
    { name: 'kept', hook: SAME, output: { size: [8, 8], keep: true } },
  ] });
  const holds = (): number[] => { frame(scene); return [written('trail')[HOLDS], written('late')[HOLDS]]; };
  holds();
  assert.deepEqual(holds(), [1, 1]);
  rest(scene, 'trail', 'kept');
  assert.deepEqual(holds()[1], 0, 'the reader of a resting pass');
  wake(scene, 'trail', 'kept');
  // A kept output survives cuts and missed frames, but not a rest.
  assert.deepEqual(holds(), [0, 0]);
  assert.deepEqual(holds(), [1, 1]);
  // Put to rest and woken between two frames: it starts without one all the same.
  rest(scene, 'trail', 'kept');
  wake(scene, 'trail', 'kept');
  assert.deepEqual(holds(), [0, 0]);
  assert.deepEqual(holds(), [1, 1]);
}));

test('the main pass keeps its opaque picture only while a pass that reads it runs', () => webgpu(async ({ engine, frame }) => {
  const scene = await engine.createScene(content(), { screen: [{ name: 'meter', hook: ADD, output: half, inputs: { mask: 'beforeVolumes' } }] });
  rest(scene, 'meter');
  frame(scene);
  assert.equal(engine.stats.opaqueColor, 0);
  wake(scene, 'meter');
  assert.ok(frame(scene).includes('screen pass meter'));
  assert.equal(engine.stats.opaqueColor, 1);
  rest(scene, 'meter');
  frame(scene);
  assert.equal(engine.stats.opaqueColor, 0);
}));

test('camera views follow the switch', () => webgpu(async ({ engine, camera, views }) => {
  const scene = await engine.createScene(content(), { screen: [{ name: 'a', hook: SAME }, { name: 'show', hook: SHOW, stage: 'after-output' }] });
  const list = await engine.prepareViews(scene, [{ camera }]);
  assert.deepEqual(views(scene, list), ['copy screen chain 0', 'screen pass a', 'output view', 'copy screen chain 1', 'screen pass show', 'screen chain blit']);
  rest(scene, 'a', 'show');
  assert.deepEqual(views(scene, list), ['output view']);
  list.release();
}, 'low'));

test('only a pass of a list rests, and only on a boolean', () => webgpu(async ({ engine }) => {
  const scene = await engine.createScene(content(), { screen: LIST });
  assert.throws(() => { (scene.screen!.pass('add') as { enabled: unknown }).enabled = 0; }, /enabled: 0 is not true or false/);
  const one = await engine.createScene(content(), { screen: SAME });
  assert.equal(one.screen!.pass('same').enabled, true);
  one.screen!.pass('same').enabled = true;
  assert.throws(() => { one.screen!.pass('same').enabled = false; }, /a screen hook outside a list cannot rest/);
}, 'low'));

test('WebGL 2: a resting pass draws and copies nothing, its readers find zeros, and the output reaches the canvas itself', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: LIST });
    let time = 0;
    const frame = () => {
      const mark = fake.calls.length;
      engine.frame(scene, camera, time += 16);
      const calls = fake.calls.slice(mark), count = (name: string): number => calls.filter((c) => c[0] === name).length;
      return { draws: count('drawArrays'), copies: count('copyTexSubImage2D'), blits: count('blitFramebuffer'), clears: count('clearBufferfv') };
    };
    frame();
    const all = frame(), bytes = engine.stats.targetBytes;
    assert.equal(all.copies, 2);
    rest(scene, 'mask');
    const first = frame(), second = frame();
    assert.deepEqual([first.draws, first.clears], [all.draws - 1, all.clears + 1]);
    assert.deepEqual([second.draws, second.clears], [all.draws - 1, all.clears]);
    rest(scene, 'add');
    assert.deepEqual([frame().draws, frame().copies], [all.draws - 2, 1]);
    rest(scene, 'show');
    const none = frame();
    // The depth blit and the chain's blit to the canvas go with the passes.
    assert.deepEqual([none.draws, none.copies], [all.draws - 3, 0]);
    assert.equal(all.blits - none.blits, 2);
    wake(scene, 'mask', 'add', 'show');
    assert.deepEqual(frame(), all);
    assert.equal(engine.stats.targetBytes, bytes);
    assert.equal(engine.stats.gpuErrors, 0);
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map((o) => o.kind), []);
});

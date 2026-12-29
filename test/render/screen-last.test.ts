// Passes that feed each other across frames: the input '<pass>@last' and output.keep (ScreenPassDesc), planned and then
// drawn on the fake devices of both backends. Which texture a pass reads is compared with the one that pass's source
// drew into in the frame before. Pictures are examples/pass-feedback-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { planScreenChain, type ScreenChainContext } from '../../src/render/screen-chain-plan.ts';
import { SCREEN_ENGINE_NAMES, type ScreenHookDef } from '../../src/render/screen-hooks.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const SAME = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
const STEP = { name: 'step', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f { return stateAt(c.uv) + vec4f(0.125); }' };
const PUT = { name: 'put', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + stateAt(c.uv).rgb; }' };
const SIZE = { size: [8, 8] as const, format: 'rgba16float' as const };

/** `move` reads what `keep` left, and `keep` what `move` drew: the loop of a solver. */
const loop = (keep: boolean): ScreenPassDesc[] => [
  { name: 'move', hook: STEP, output: SIZE, inputs: { state: 'keep@last' } },
  { name: 'keep', hook: STEP, output: keep ? { ...SIZE, keep } : SIZE, inputs: { state: 'move' } },
];

const context: ScreenChainContext = {
  engineNames: new Set(SCREEN_ENGINE_NAMES), fogSpace: null, maxTextures: 16, floatTargets: true, maxSize: 4096,
};
const plan = (list: readonly ScreenPassDesc[], over: Partial<ScreenChainContext> = {}) =>
  planScreenChain(list, { ...context, ...over }, new Map<string, ScreenHookDef>(), null);

test("'<pass>@last' names a pass in any place of the list, and gives only that pass two textures", async () => {
  const p = await plan(loop(false));
  assert.deepEqual(p.passes.map((x) => [x.name, x.pair, x.slot >= 0]), [['move', false, true], ['keep', true, false]]);
  assert.deepEqual(p.passes[0].sources, [{ history: false, pass: 1, last: true }]);
  assert.deepEqual(p.passes[1].sources, [{ history: false, pass: 0 }]);
  const self = await plan([{ name: 'move', hook: STEP, output: SIZE, inputs: { state: 'move@last' } }]);
  assert.deepEqual([self.passes[0].pair, self.passes[0].sources], [true, [{ history: false, pass: 0, last: true }]]);
  // A later stage's output read before the temporal resolve is last frame's, so it is no cycle and no wrong order.
  const late = await plan([
    { name: 'first', hook: STEP, output: SIZE, inputs: { state: 'end@last' } },
    { name: 'end', hook: STEP, output: SIZE, stage: 'after-temporal', inputs: { state: 'first' } },
  ]);
  assert.equal(late.passes[1].pair, true);
});

test('every refusal of a late read or a kept output names its pass', async () => {
  const bad: [readonly ScreenPassDesc[], RegExp][] = [
    [[{ name: 'x', hook: STEP, output: SIZE, inputs: { state: 'nope@last' } }], /screen pass x: input state names an unknown pass 'nope'/],
    [[{ name: 'x', hook: STEP, output: SIZE, inputs: { state: 'color@last' } }], /screen pass x: input state names an unknown pass 'color'/],
    [[{ name: 'x', hook: STEP, output: SIZE, inputs: { state: 'y@last' } }, { name: 'y', hook: SAME }],
      /screen pass x: pass 'y' writes the scene colour and has no output, so there is no last frame of it to read/],
    [[{ name: 'x', hook: STEP, output: SIZE, textureViews: true, inputs: { state: 'y@last' } }, { name: 'y', hook: SAME, output: {} }],
      /screen pass x: it runs in views into textures, so its input 'y@last' needs textureViews too/],
    [[{ name: 'x', hook: SAME, output: { keep: true } }], /screen pass x: output.keep needs a fixed output.size/],
    [[{ name: 'x', hook: SAME, output: { size: [8, 8], keep: true } }], /screen pass x: output.keep keeps what is read a frame late/],
    [[{ name: 'x', hook: SAME, output: { size: [8, 8], keep: 1 as unknown as boolean } }], /screen pass x: output.keep must be a boolean/],
  ];
  for (const [list, message] of bad) await assert.rejects(plan(list), message, String(message));
});

test('a pass left out takes the passes that read its last frame with it, wherever they stand', async () => {
  const list = (compat: 'skip' | 'refuse'): ScreenPassDesc[] => [
    { name: 'use', hook: PUT, inputs: { state: 'mid@last' }, compat },
    { name: 'mid', hook: STEP, output: { format: 'rgba8unorm' }, inputs: { state: 'hdr@last' }, compat },
    { name: 'hdr', hook: SAME, output: { format: 'rgba16float' }, compat: 'skip' },
    { name: 'rest', hook: SAME },
  ];
  assert.deepEqual((await plan(list('skip'), { floatTargets: false })).passes.map((p) => p.name), ['rest']);
  await assert.rejects(plan(list('refuse'), { floatTargets: false }), /screen pass mid: its input 'hdr@last' is left out here/);
});

// ---------------------------------------------------------------------------
// WebGPU

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

interface Drawn { readonly into: object; readonly read: object; holds: number }

/**
 * What the passes move and keep did in each frame since the last call: the texture drawn into, the texture of their one
 * input (the fifth thing bound, after the frame uniform, the colour, the sampler and the pass's rectangles), and the
 * flag that says the input holds something.
 */
function watch(fake: ReturnType<typeof installFakeWebGpu>): () => Record<string, Drawn> {
  type Group = { refs: { texture?: object }[] };
  const device = fake.device() as unknown as {
    createCommandEncoder(): { beginRenderPass(p: object): { setBindGroup(i: number, g: Group): void } };
    queue: { writeBuffer(b: { label?: string }, o: number, d: ArrayBuffer): void };
  };
  // By buffer: the views of a list have uniforms of their own under the same label.
  const flags = new Map<object, number>(), bound: Record<string, object> = {};
  let seen: Record<string, Drawn> = {};
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (b, o, d, ...rest: []) => {
    const name = /^screen\.(\w+)\.view$/.exec(b.label ?? '')?.[1];
    if (name !== undefined) flags.set(b, new Float32Array(d)[2 * 4 + 2]);
    write(b, o, d, ...rest);
  };
  const create = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = () => {
    const e = create(), begin = e.beginRenderPass.bind(e);
    e.beginRenderPass = (p) => {
      const desc = p as { label?: string; colorAttachments: { view: { texture: object } }[] };
      const pass = begin(p), name = /^screen pass (\w+)$/.exec(desc.label ?? '')?.[1];
      if (name === undefined) return pass;
      const bind = pass.setBindGroup.bind(pass), into = desc.colorAttachments[0].view.texture;
      pass.setBindGroup = (i, group) => {
        bind(i, group);
        bound[name] = group.refs[3];
        seen[name] = { into, read: group.refs[4].texture!, holds: 0 };
      };
      return pass;
    };
    return e;
  };
  return () => {
    const out = seen;
    for (const [name, d] of Object.entries(out)) d.holds = flags.get(bound[name]) ?? 0;
    seen = {};
    return out;
  };
}

for (const keep of [false, true]) {
  test(`WebGPU: a loop through '@last' reads the frame before; ${keep ? 'a kept output outlives' : 'without keep it is empty after'} a cut, a missed frame and view lists`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'low' });
      const camera = engine.createCamera(), other = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      lookAt(other, 3, 2, 3, 0, 0, 0);
      const warm = await engine.createScene(content());
      engine.frame(warm, camera, 0);
      warm.destroy();
      const live = fake.live.size;
      const scene = await engine.createScene(content(), { screen: loop(keep) });
      const rest = await engine.createScene(content());
      const take = watch(fake);
      let now = 0;
      const single = () => { engine.frame(scene, camera, now += 16); return take(); };

      const first = single();
      assert.equal(first.move.holds, 0, 'nothing to read in the first frame');
      let before = first;
      for (let i = 0; i < 3; i++) {
        const next = single();
        assert.equal(next.move.holds, 1);
        assert.equal(next.move.read, before.keep.into, 'move reads what keep drew the frame before');
        assert.notEqual(next.move.read, next.keep.into, 'and not what keep draws now');
        assert.equal(next.keep.read, next.move.into, 'keep reads this frame\'s move');
        before = next;
      }
      const bytes = engine.stats.targetBytes;

      engine.cut();
      let next = single();
      assert.equal(next.move.holds, keep ? 1 : 0, 'a cut');
      assert.equal(next.move.read, before.keep.into);
      before = next;

      engine.frame(rest, camera, now += 16);
      take();
      next = single();
      assert.equal(next.move.holds, keep ? 1 : 0, 'a missed frame');
      before = next;
      assert.equal(engine.stats.targetBytes, bytes, 'no new textures');

      const list = await engine.prepareViews(scene, [{ camera: other }]);
      engine.frameViews(scene, list, now += 16);
      next = take();
      assert.equal(next.move.holds, keep ? 1 : 0, 'the first frame of a view list');
      if (keep) assert.equal(next.move.read, before.keep.into, 'the list\'s first view goes on from the single camera\'s');
      else assert.notEqual(next.move.read, before.keep.into);
      before = next;
      list.release();

      next = single();
      if (keep) {
        assert.equal(next.move.holds, 1);
        assert.equal(next.move.read, before.keep.into, 'and back again');
      }
      scene.destroy();
      rest.destroy();
      assert.equal(fake.live.size, live, 'kept textures go with the scene');
      engine.destroy();
      assert.equal(fake.live.size, 0);
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  });
}

test('WebGPU: each view of a list keeps its own copy', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera(), other = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    lookAt(other, 3, 2, 3, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: loop(true) });
    const take = watch(fake);
    const list = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 24 } }, { camera: other, rect: { x: 32, y: 0, width: 32, height: 24 } }]);
    engine.frameViews(scene, list, 16);
    // The two views use one pass name each frame: what is left in the record is the second view's.
    const second = take();
    engine.frameViews(scene, list, 32);
    const again = take();
    assert.equal(again.move.read, second.keep.into, 'the second view reads its own last frame');
    assert.equal(again.move.holds, 1);
    list.release();
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

// ---------------------------------------------------------------------------
// WebGL 2

for (const keep of [false, true]) {
  test(`WebGL 2: a loop through '@last' ${keep ? 'keeps over' : 'starts afresh after'} a cut, and tests what it reads`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      const warm = await engine.createScene(content());
      engine.frame(warm, camera, 0);
      warm.destroy();
      const live = fake.live.size;
      const scene = await engine.createScene(content(), { screen: loop(keep) });
      const source = fake.calls.filter((c) => c[0] === 'shaderSource').map((c) => c[2] as string).filter((s) => s.includes('// ---- screen pass'));
      const move = source.find((s) => s.includes('screen pass move'))!;
      assert.match(move, /floatBitsToUint\(value\) & uvec4\(0x7f800000u\)/);
      assert.ok(!source.find((s) => s.includes('screen pass keep'))!.includes('floatBitsToUint'), 'a read of this frame is not tested');
      let now = 0;
      // move's rectangles: the view's origin, the scene colour's, and its one input's, whose third float says it holds.
      const holds = (): number => {
        const mark = fake.calls.length;
        engine.frame(scene, camera, now += 16);
        const first = fake.calls.slice(mark).find((c) => c[0] === 'uniform4fv' && (c[2] as Float32Array).length === 12);
        return (first![2] as Float32Array)[10];
      };
      assert.equal(holds(), 0);
      assert.equal(holds(), 1);
      engine.cut();
      assert.equal(holds(), keep ? 1 : 0);
      engine.resize(80, 60, 1);
      assert.equal(holds(), keep ? 1 : 0, 'a resize');
      scene.destroy();
      engine.resize(64, 48, 1);
      assert.equal(fake.live.size, live);
    } finally { engine.destroy(); }
    assert.deepEqual(fake.misuse, []);
    assert.deepEqual([...fake.live].map((o) => o.kind), []);
  });
}

/** A trail of the pass's own last frame, alone or beside a kept output; the single camera's frames around a list's. */
const trail = (keep: boolean): ScreenPassDesc[] => [
  { name: 'trail', hook: PUT, output: {}, history: true, inputs: { state: 'history' } },
  ...(keep ? [{ name: 'sim', hook: STEP, output: { ...SIZE, keep }, inputs: { state: 'sim@last' } }] : []),
];
const tick = () => new Promise((done) => setImmediate(done));
const ORDERS = [['single', 'single', 'list', 'single'], ['single', 'list', 'single'], ['single', 'list', 'list', 'single']];

for (const keep of [false, true]) {
  test(`WebGPU: a view list's frames take no turn of the single camera's own history${keep ? ' beside a kept output' : ''}`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      engine.post.taa = true;
      const camera = engine.createCamera(), other = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      lookAt(other, 3, 2, 3, 0, 0, 0);
      const scene = await engine.createScene(content(), { screen: trail(keep) });
      const list = await engine.prepareViews(scene, [{ camera: other }]);
      const take = watch(fake);
      let now = 0;
      for (let i = 0; i < 4; i++) { engine.frame(scene, camera, now += 16); await tick(); }
      take();
      for (const order of ORDERS) {
        engine.cut();
        let before: object | null = null;
        for (const kind of order) {
          await tick();
          if (kind === 'list') { engine.frameViews(scene, list, now += 16); take(); continue; }
          engine.frame(scene, camera, now += 16);
          const { trail: drawn } = take();
          if (before !== null) assert.deepEqual([drawn.holds, drawn.read === before], [1, true], order.join(' '));
          before = drawn.into;
        }
      }
      list.release();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  });

  test(`WebGL 2: a view list's frames take no turn of the single camera's own history${keep ? ' beside a kept output' : ''}`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    // What the trail's draw reads on the unit of its input, and the texture it draws into.
    const gl = fake.gl as unknown as Record<string, (...a: any[]) => any>;
    const sources = new Map<object, string>(), programs = new Map<object, string>(), targets = new Map<object, object>();
    const units: (object | null)[] = [];
    let unit = 0, program: object | null = null, fbo: object | null = null, drawn: { into: object; read: object } | null = null;
    const wrap = (name: string, seen: (...a: any[]) => void): void => {
      const f = gl[name];
      gl[name] = (...a: any[]) => { seen(...a); return f(...a); };
    };
    wrap('shaderSource', (s, text: string) => { sources.set(s, text); });
    wrap('attachShader', (p, s) => { programs.set(p, `${programs.get(p) ?? ''}${sources.get(s)}`); });
    wrap('useProgram', (p) => { program = p; });
    wrap('activeTexture', (u: number) => { unit = u - (fake.gl.TEXTURE0 as number); });
    wrap('bindTexture', (_t, texture) => { units[unit] = texture; });
    wrap('bindFramebuffer', (_t, f) => { fbo = f; });
    wrap('framebufferTexture2D', (_t, _a, _k, texture) => { targets.set(fbo!, texture); });
    wrap('drawArrays', () => {
      if (program !== null && programs.get(program)?.includes('// ---- screen pass trail')) drawn = { into: targets.get(fbo!)!, read: units[2]! };
    });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
    try {
      engine.post.taa = true;
      const camera = engine.createCamera(), other = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      lookAt(other, 3, 2, 3, 0, 0, 0);
      const scene = await engine.createScene(content(), { screen: trail(keep) });
      const list = await engine.prepareViews(scene, [{ camera: other }]);
      let now = 0;
      for (let i = 0; i < 4; i++) { engine.frame(scene, camera, now += 16); await tick(); }
      for (const order of ORDERS) {
        engine.cut();
        let before: object | null = null;
        for (const kind of order) {
          await tick();
          if (kind === 'list') { engine.frameViews(scene, list, now += 16); continue; }
          drawn = null;
          engine.frame(scene, camera, now += 16);
          const d = drawn as { into: object; read: object } | null;
          assert.ok(d !== null, 'the trail drew');
          if (before !== null) assert.ok(d.read === before, order.join(' '));
          before = d.into;
        }
      }
      list.release();
    } finally { engine.destroy(); }
    assert.deepEqual(fake.misuse, []);
  });
}

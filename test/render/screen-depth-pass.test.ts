// A screen hook that reads depth (ScreenHookDesc.depth) runs as a pass of its own at render size, after the depth
// resolve and before the temporal resolve, depth of field and bloom, which read what it wrote into the scene colour;
// the output pass runs no stage of it. Hooks without depth stay in the output pass. On the fake devices, which record
// what each pass reads and writes.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/index.ts';
import { textureBytes } from '../../src/gpu/resources-webgpu.ts';
import { FRAME_BINDING } from '../../src/render/gl/program-store.ts';
import { DEPTH_PASS_FRAME_BINDING } from '../../src/render/gl/screen-depth-pass.ts';
import { composeScreenDepthPass } from '../../src/render/screen-depth-pass.ts';
import { checkScreenHookDesc, SCREEN_ENGINE_NAMES } from '../../src/render/screen-hooks.ts';
import { createFakeGl, FakeCanvas, type FakeObject } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const DEPTH_HOOK = {
  name: 'readDepth', depth: true,
  wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
    let d = sceneDepthAt(c.uv);
    return hdr * (0.5 + 0.5 * sceneProject(sceneWorldAt(c.uv, d)).w);
  }`,
};
const PLAIN_HOOK = { name: 'plainGrade', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * 0.5; }' };

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

test('a screen hook that reads depth cannot declare display, which runs after the temporal resolve', async () => {
  const names = new Set(SCREEN_ENGINE_NAMES);
  const display = 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }';
  assert.throws(() => checkScreenHookDesc({ name: 'late', depth: true, wgsl: display }, names), /display/);
  assert.throws(() => checkScreenHookDesc({ name: 'late', depth: true, wgsl: `${DEPTH_HOOK.wgsl}\n${display}` }, names), /display/);
  assert.equal(checkScreenHookDesc({ name: 'late', wgsl: display }, names).display, true);
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    await assert.rejects(engine.createScene(content(), { screen: { name: 'late', depth: true, wgsl: display } }), /display/);
    engine.destroy();
  } finally { fake.restore(); }
});

test('WebGL 2: the lazy pass binds the frame block where the programs do, without importing the program store', () => {
  assert.equal(DEPTH_PASS_FRAME_BINDING, FRAME_BINDING);
  // An import of the store (or of programs.ts, which imports it) from this lazily loaded module splits the chunk
  // every WebGL 2 page starts with: the constant is repeated instead, and tools/start-ceiling.json holds the start.
  const source = readFileSync(new URL('../../src/render/gl/screen-depth-pass.ts', import.meta.url), 'utf8');
  const imported = [...source.matchAll(/^import\s[^;]*?from\s*'([^']+)';/gm)].map(m => m[1]!);
  assert.ok(imported.length > 5, 'the import list was read');
  assert.deepEqual(imported.filter(path => /\/(program-store|programs)\.ts$/.test(path)), []);
});

test('every name the WebGPU pass declares at module scope is one a hook may not take', () => {
  const names = new Set(SCREEN_ENGINE_NAMES);
  const withParams = { ...DEPTH_HOOK, params: { strength: 'f32' as const } };
  for (const desc of [DEPTH_HOOK, withParams]) {
    const def = checkScreenHookDesc(desc, names);
    for (const transparent of [false, true]) {
      const text = composeScreenDepthPass(def, transparent);
      const engine = text.slice(0, text.indexOf(def.wgsl));
      const declared = [...engine.matchAll(/^(?:@\S+\s+)*(?:struct|fn|const|alias|override|var(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/gm)].map((m) => m[1]);
      assert.ok(declared.includes('frame') && declared.includes('sceneTap') && declared.includes('screenHookIn'), declared.join());
      checkScreenHookDesc({ ...desc, wgsl: `const freeName: f32 = 1.0;\n${desc.wgsl}` }, names);
      for (const name of [...declared, 'fs_output']) {
        assert.throws(() => checkScreenHookDesc({ ...desc, wgsl: `const ${name}: f32 = 1.0;\n${desc.wgsl}` }, names), new RegExp(`\\b${name}\\b`), name);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// WebGPU

type Res = { label?: string; kind?: string; texture?: Res; refs?: readonly Res[] };
type Event =
  | { kind: 'pass'; label: string; color: Res | null; pipelines: string[]; groups: Res[] }
  | { kind: 'copy'; from: string; to: string; fromTexture: Res };

/** Records each render pass (its label, colour texture, pipelines and bind groups) and each texture copy, in order. */
function record(fake: ReturnType<typeof installFakeWebGpu>): { events: Event[]; descs: Map<Res, GPUTextureDescriptor> } {
  const events: Event[] = [], descs = new Map<Res, GPUTextureDescriptor>();
  const device = fake.device() as unknown as {
    createTexture(d: GPUTextureDescriptor): Res;
    createCommandEncoder(d?: unknown): Record<string, (...a: never[]) => unknown>;
  };
  const createTexture = device.createTexture.bind(device);
  device.createTexture = (d) => { const t = createTexture(d); descs.set(t, d); return t; };
  const createCommandEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (d) => {
    const e = createCommandEncoder(d) as unknown as {
      beginRenderPass(p: { label?: string; colorAttachments: ({ view: Res; resolveTarget?: Res } | null)[] }): Record<string, (...a: never[]) => unknown>;
      copyTextureToTexture(a: { texture: Res }, b: { texture: Res }, s: unknown): void;
    };
    const begin = e.beginRenderPass.bind(e), copy = e.copyTextureToTexture.bind(e);
    e.beginRenderPass = (p) => {
      const c = p.colorAttachments[0];
      const event: Event = { kind: 'pass', label: p.label ?? '', color: (c?.resolveTarget ?? c?.view)?.texture ?? null, pipelines: [], groups: [] };
      events.push(event);
      const pass = begin(p) as unknown as { setPipeline(x: Res): void; setBindGroup(i: number, g: Res): void };
      const setPipeline = pass.setPipeline.bind(pass), setBindGroup = pass.setBindGroup.bind(pass);
      pass.setPipeline = (x) => { event.pipelines.push(x.label ?? ''); setPipeline(x); };
      pass.setBindGroup = (i, g) => { event.groups.push(g); setBindGroup(i, g); };
      return pass as unknown as Record<string, (...a: never[]) => unknown>;
    };
    e.copyTextureToTexture = (a, b, s) => {
      events.push({ kind: 'copy', from: a.texture.label ?? '', to: b.texture.label ?? '', fromTexture: a.texture });
      copy(a, b, s);
    };
    return e as unknown as Record<string, (...a: never[]) => unknown>;
  };
  return { events, descs };
}

const passes = (events: Event[]) => events.filter((e): e is Extract<Event, { kind: 'pass' }> => e.kind === 'pass');
const at = (events: Event[], test: (e: Event) => boolean, what: string): number => {
  const i = events.findIndex(test);
  assert.ok(i >= 0, `${what} was encoded`);
  return i;
};
const reads = (group: Res, texture: Res): boolean => (group.refs ?? []).some((r) => r === texture || r.texture === texture);

for (const tier of ['low', 'high'] as const) {
  test(`${tier} WebGPU: with TAA on, the depth hook's pass writes the scene colour the resolve reads, after the depth resolve`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier });
      const camera = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      engine.post.taa = true;
      const scene = await engine.createScene(content(), { screen: DEPTH_HOOK });
      const { events, descs } = record(fake);
      for (let f = 0; f < 4; f++) engine.frame(scene, camera, f * 16);
      assert.ok(engine.stats.taa.historyFrames > 0, 'the resolve ran');
      events.length = 0;
      engine.frame(scene, camera, 64);
      const copy = at(events, (e) => e.kind === 'copy' && e.to === 'screen hook copy', 'the copy of the scene colour');
      const hook = at(events, (e) => e.kind === 'pass' && e.label === 'screen hook', 'the hook pass');
      const resolve = at(events, (e) => e.kind === 'pass' && e.label === 'taa resolve', 'the temporal resolve');
      const output = at(events, (e) => e.kind === 'pass' && e.label === 'output', 'the output pass');
      const h = events[hook] as Extract<Event, { kind: 'pass' }>, r = events[resolve] as Extract<Event, { kind: 'pass' }>;
      assert.equal((events[copy] as Extract<Event, { kind: 'copy' }>).fromTexture, h.color, 'the copy is of the colour the pass writes');
      assert.equal(h.color?.label, 'scene colour');
      // What a copy needs on a real device (the fake does not check usage).
      const copyTexture = [...descs.keys()].find((t) => t.label === 'screen hook copy')!;
      assert.ok((descs.get(h.color!)!.usage & GPUTextureUsage.COPY_SRC) !== 0, 'the scene colour is a copy source');
      assert.ok((descs.get(copyTexture)!.usage & (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING)) === (GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING));
      assert.ok(copy < hook && hook < resolve && resolve < output);
      if (tier === 'high') assert.ok(at(events, (e) => e.kind === 'pass' && e.label === 'depth resolve', 'the depth resolve') < hook);
      assert.ok(r.groups.some((g) => reads(g, h.color!)), 'the resolve reads the colour the hook pass wrote');
      assert.ok(h.pipelines.every((p) => p.startsWith('screen.depth.readDepth')), h.pipelines.join());
      const o = events[output] as Extract<Event, { kind: 'pass' }>;
      assert.ok(o.pipelines.length === 1 && !o.pipelines[0].includes('screen'), `the output pass runs no stage of the hook (${o.pipelines.join()})`);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
      assert.equal(fake.live.size, 0);
    } finally { fake.restore(); }
  });
}

test('WebGPU: with TAA off, depth of field and bloom read what the depth hook wrote', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.post.depthOfField = true;
    engine.post.bloom = 0.2;
    const scene = await engine.createScene(content(), { screen: DEPTH_HOOK });
    const { events } = record(fake);
    for (let f = 0; f < 3; f++) engine.frame(scene, camera, f * 16);
    events.length = 0;
    engine.frame(scene, camera, 48);
    const list = passes(events);
    const hook = list.findIndex((e) => e.label === 'screen hook');
    const later = list.filter((e) => /^(dof|bloom)/.test(e.color?.label ?? ''));
    assert.ok(hook >= 0 && later.length >= 2, list.map((e) => e.label).join());
    assert.ok(list.findIndex((e) => e.label === 'depth resolve') < hook);
    for (const e of later) assert.ok(list.indexOf(e) > hook, `${e.label} after the hook pass`);
    assert.ok(later.some((e) => e.groups.some((g) => reads(g, list[hook].color!))), 'depth of field or bloom reads the hook pass output');
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('WebGPU: the copy texture is counted in the target bytes, follows a resize and goes with the targets; other scenes have none', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const { events, descs } = record(fake);
    const copies = () => [...fake.live].filter((t) => t.label === 'screen hook copy');
    const plain = await engine.createScene(content());
    const graded = await engine.createScene(content(), { screen: PLAIN_HOOK });
    for (let f = 0; f < 2; f++) { engine.frame(plain, camera, f * 16); engine.frame(graded, camera, 32 + f * 16); }
    assert.equal(copies().length, 0);
    assert.ok(!events.some((e) => e.kind === 'copy' || (e.kind === 'pass' && e.label === 'screen hook')));
    // A hook without depth stays in the output pass.
    assert.ok(passes(events).some((e) => e.label === 'output' && e.pipelines.some((p) => p.startsWith('output.screen.plainGrade'))));
    const before = engine.stats.targetBytes;
    const depth = await engine.createScene(content(), { screen: DEPTH_HOOK });
    engine.frame(depth, camera, 96);
    engine.frame(depth, camera, 112);
    const [copy] = copies();
    assert.ok(copy !== undefined && copies().length === 1);
    assert.equal(engine.stats.targetBytes - before, textureBytes(descs.get(copy as unknown as Res)!));
    engine.resize(80, 60, 1);
    engine.frame(depth, camera, 128);
    assert.equal(copies().length, 1);
    assert.notEqual(copies()[0], copy);
    assert.equal(copy.destroyed, true);
    plain.destroy(); graded.destroy(); depth.destroy();
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

// ---------------------------------------------------------------------------
// WebGL 2

/** The fragment source of each program the fake context linked, and the calls in order. */
function programs(fake: ReturnType<typeof createFakeGl>): Map<FakeObject, string> {
  const sources = new Map<FakeObject, string>(), out = new Map<FakeObject, string>();
  for (const c of fake.calls) {
    if (c[0] === 'shaderSource') sources.set(c[1] as FakeObject, c[2] as string);
    if (c[0] === 'attachShader') out.set(c[1] as FakeObject, `${out.get(c[1] as FakeObject) ?? ''}\n${sources.get(c[2] as FakeObject) ?? ''}`);
  }
  return out;
}

for (const taa of [true, false]) {
  test(`WebGL 2 (TAA ${taa ? 'on' : 'off'}): the depth hook's program draws into the scene colour before the ${taa ? 'resolve' : 'depth of field and bloom'}, and the output program has no stage of it`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend: 'webgl2', tier: 'high' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 3, 5, 0, 0, 0);
      if (taa) engine.post.taa = true;
      else { engine.post.depthOfField = true; engine.post.bloom = 0.2; }
      const scene = await engine.createScene(content(), { screen: DEPTH_HOOK });
      for (let f = 0; f < 4; f++) engine.frame(scene, camera, f * 16);
      const linked = programs(fake);
      const pass = [...linked].find(([, s]) => s.includes('---- screen depth pass readDepth'))?.[0];
      assert.ok(pass !== undefined, 'the hook pass program was linked');
      assert.ok(![...linked.values()].some((s) => s.includes('---- screen hook readDepth')), 'no output program composes the depth hook');
      const start = fake.calls.length;
      engine.frame(scene, camera, 64);
      const calls = fake.calls.slice(start);
      const uses = calls.map((c, i) => [c, i] as const).filter(([c]) => c[0] === 'useProgram').map(([c, i]) => ({ program: c[1] as FakeObject, i, src: linked.get(c[1] as FakeObject) ?? '' }));
      const hook = uses.find((u) => u.program === pass);
      assert.ok(hook !== undefined, 'the hook pass drew');
      const after = taa ? uses.filter((u) => u.src.includes('TaaParams')) : uses.filter((u) => /dof|bloom/i.test(u.src) && !u.src.includes('fragColor = vec4(srgb'));
      assert.ok(after.length > 0, 'the stage after it ran');
      for (const u of after) assert.ok(u.i > hook.i, 'it runs after the hook pass');
      const output = uses.filter((u) => u.src.includes('vec4(srgb'));
      assert.ok(output.length === 1 && output[0].i > hook.i && !output[0].src.includes('readDepth'));
      // The hook pass draws into the framebuffer that holds the scene colour, which the stage after it samples.
      // Each framebuffer's colour texture as attached by then, and the framebuffer bound at the hook pass's draw.
      const fboTexture = new Map<unknown, unknown>();
      let bound: unknown = null, drawTarget: unknown = null;
      for (let i = 0; i < fake.calls.length && drawTarget === null; i++) {
        const c = fake.calls[i];
        if (c[0] === 'bindFramebuffer' && (c[1] === fake.gl.FRAMEBUFFER || c[1] === fake.gl.DRAW_FRAMEBUFFER)) bound = c[2];
        if (c[0] === 'framebufferTexture2D' && c[2] === fake.gl.COLOR_ATTACHMENT0) fboTexture.set(bound, c[4]);
        if (i > start + hook.i && c[0] === 'drawArrays') drawTarget = bound;
      }
      const scene0 = fboTexture.get(drawTarget);
      assert.ok(scene0 !== undefined, 'the hook pass draws into a texture');
      const next = after[0].i;
      assert.ok(calls.slice(next, calls.findIndex((c, i) => i > next && c[0] === 'drawArrays')).some((c) => c[0] === 'bindTexture' && c[2] === scene0),
        'the next stage samples the colour the hook pass wrote');
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
    } finally { engine.destroy(); }
    assert.deepEqual(fake.misuse, []);
    assert.deepEqual([...fake.live].map((o) => o.kind), []);
  });
}

test('WebGL 2: the copy texture is counted in the target bytes and follows a resize; other scenes have none', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend: 'webgl2', tier: 'low' });
  const gl = fake.gl;
  const framebuffers = () => [...fake.live].filter((o) => o.kind === 'Framebuffer').length;
  /** The textures copied into since call `from`, each texture's bytes, and the depth textures attached since `from`. */
  const traced = (from: number) => {
    const copied: FakeObject[] = [], bytes = new Map<unknown, number>(), depths = new Set<FakeObject>();
    let texture: unknown = null;
    for (const [i, c] of fake.calls.entries()) {
      if (c[0] === 'bindTexture' && c[1] === gl.TEXTURE_2D) texture = c[2];
      if (c[0] === 'texStorage2D') bytes.set(texture, (c[4] as number) * (c[5] as number) * (c[3] === gl.RGBA16F ? 8 : 4));
      if (i < from) continue;
      if (c[0] === 'copyTexSubImage2D' && c[1] === gl.TEXTURE_2D) copied.push(texture as FakeObject);
      if (c[0] === 'framebufferTexture2D' && c[2] === gl.DEPTH_ATTACHMENT) depths.add(c[4] as FakeObject);
    }
    return { copied, bytes, depths };
  };
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const plain = await engine.createScene(content());
    const graded = await engine.createScene(content(), { screen: PLAIN_HOOK });
    for (let f = 0; f < 2; f++) { engine.frame(plain, camera, f * 16); engine.frame(graded, camera, 32 + f * 16); }
    assert.equal(traced(0).copied.length, 0, 'no copy without a depth hook');
    const fbos = framebuffers(), before = engine.stats.targetBytes, mark = fake.calls.length;
    const depth = await engine.createScene(content(), { screen: DEPTH_HOOK });
    engine.frame(depth, camera, 96);
    engine.frame(depth, camera, 112);
    assert.equal(framebuffers(), fbos, 'the copy needs no framebuffer of its own');
    const { copied, bytes, depths } = traced(mark), copy = copied[0];
    assert.ok(copied.length === 2 && copied[1] === copy, 'one copy a frame, into one texture');
    assert.ok(bytes.get(copy)! > 0);
    // What is new is the copy and the single-sample depth the hook reads.
    const depth1 = [...depths].filter((t) => !t.deleted);
    assert.equal(depth1.length, 1);
    assert.equal(engine.stats.targetBytes - before, bytes.get(copy)! + bytes.get(depth1[0])!);
    const resized = fake.calls.length;
    engine.resize(80, 60, 1);
    engine.frame(depth, camera, 128);
    const [next] = traced(resized).copied;
    assert.ok(next !== undefined && next !== copy && !next.deleted, 'a copy at the new size');
    assert.equal(copy.deleted, true, 'the old copy is released');
    plain.destroy(); graded.destroy(); depth.destroy();
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map((o) => o.kind), []);
});

test('WebGL 2: canvas views of a depth hook scene each draw its pass on their own targets, and release them', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend: 'webgl2', tier: 'high' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const scene = await engine.createScene(content(), { screen: DEPTH_HOOK });
    engine.frame(scene, camera, 0);
    const pass = [...programs(fake)].find(([, s]) => s.includes('---- screen depth pass readDepth'))![0];
    const views = await engine.prepareViews(scene, [0, 32].map((x) => ({ camera, rect: { x, y: 0, width: 32, height: 48 } })));
    for (let f = 1; f < 4; f++) {
      const start = fake.calls.length;
      engine.frameViews(scene, views, f * 16);
      assert.equal(fake.calls.slice(start).filter((c) => c[0] === 'useProgram' && c[1] === pass).length, 2, 'one pass a view');
      let texture: unknown = null;
      const copies = new Set<unknown>();
      for (const c of fake.calls.slice(start)) {
        if (c[0] === 'bindTexture' && c[1] === fake.gl.TEXTURE_2D) texture = c[2];
        if (c[0] === 'copyTexSubImage2D') copies.add(texture);
      }
      assert.equal(copies.size, 2, 'each view copies into a texture of its own');
    }
    assert.equal(engine.stats.gpuErrors, 0);
    views.release();
    engine.frame(scene, camera, 64);
    scene.destroy();
  } finally { engine.destroy(); }
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].map((o) => o.kind), []);
});

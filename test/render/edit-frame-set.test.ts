// createDecals and createReflectionProbes move a scene to another frame set (frame-extension.ts). Beside each load step
// that compiles or records for the scene's frame set (an edit, a camera list with a temporal view, the direct way,
// createUpscaler), in a fixed set of orders: once all have resolved, every forward draw has its pipeline, that pipeline
// takes the decals or probes, and what the other step gives it is there.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent, type ViewList } from '../../src/engine.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material = 0) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material });
const still = { rotation: [0, 0, 0, 1] as const, scale: 1 };
/** `plain`: the floor takes no texture, so an edit's textured material is of a kind the scene had none of. */
const content = (portal: boolean, plain: boolean): SceneContent => ({
  meshes: [quad('floor'), ...(portal ? [quad('portal', 1)] : [])],
  materials: [{ name: 'floor', ...(plain ? {} : { colorTexture: 0 }) }, ...(portal ? [{ name: 'portal', colorTexture: 1 }] : [])],
  textures: [
    { name: 'map', usage: 'color', image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } },
    ...(portal ? [{ name: 'view', usage: 'color' as const, target: { width: 64, height: 64 } }] : []),
  ],
  statics: [{ mesh: 0, position: [0, 0, 0], ...still }, ...(portal ? [{ mesh: 1, position: [0, 0, 1] as const, visibility: 2, ...still }] : [])],
  lights: [{ kind: 'directional', direction: [0.3, -1, 0.2] }],
});
/** Tasks a pipeline takes to compile here, as it takes milliseconds in a browser; frames go on meanwhile. */
const SLOW = 6;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const EXTENSIONS = {
  decals: { marker: 'decalApply(', create: (scene: Scene) => createDecals(scene, { materials: [{ name: 'hole', color: [0, 0, 0, 1] }], textureSize: 4 }) },
  probes: { marker: 'roomRadiance', create: (scene: Scene) => createReflectionProbes(scene, { max: 1, size: 64 }) },
};
type Extension = keyof typeof EXTENSIONS;
type Other = 'mesh' | 'override' | 'portal' | 'direct' | 'upscaler';

/**
 * What each forward pipeline's fragment text is, and the pipelines set since `set` was last cleared. A pipeline whose
 * text holds `slowest` takes twice as long to compile.
 */
function watch(device: GPUDevice, slowest: string) {
  const code = new Map<unknown, string>(), set: unknown[] = [];
  const module = device.createShaderModule.bind(device), pipeline = device.createRenderPipelineAsync.bind(device);
  const bundle = device.createRenderBundleEncoder.bind(device), encoder = device.createCommandEncoder.bind(device);
  const texts = new WeakMap<GPUShaderModule, { label: string; code: string }>();
  device.createShaderModule = (d) => { const made = module(d); texts.set(made, { label: d.label ?? '', code: d.code }); return made; };
  device.createRenderPipelineAsync = async (d) => {
    const text = d.fragment && texts.get(d.fragment.module);
    for (let i = text?.code.includes(slowest) ? 2 * SLOW : SLOW; i > 0; i--) await tick();
    const made = await pipeline(d);
    // By the pipeline's label: a module made before this began is still a draw, with no text of an extension.
    if (d.fragment && d.label?.startsWith('forward')) code.set(made, text?.code ?? '');
    return made;
  };
  const spy = <E extends { setPipeline(p: GPURenderPipeline): void }>(e: E, into: unknown[]): E => {
    const real = e.setPipeline.bind(e);
    e.setPipeline = (p) => { into.push(p); real(p); };
    return e;
  };
  const bundles = new WeakMap<GPURenderBundle, unknown[]>();
  device.createRenderBundleEncoder = (d) => {
    const held: unknown[] = [], e = spy(bundle(d), held), finish = e.finish.bind(e);
    e.finish = (f) => { const made = finish(f); bundles.set(made, held); return made; };
    return e;
  };
  device.createCommandEncoder = (d) => {
    const e = encoder(d), begin = e.beginRenderPass.bind(e);
    e.beginRenderPass = (p) => {
      const pass = spy(begin(p), set), execute = pass.executeBundles.bind(pass);
      pass.executeBundles = (list) => { for (const b of list) set.push(...bundles.get(b) ?? []); execute(list); };
      return pass;
    };
    return e;
  };
  return { code, set };
}

async function edit(scene: Scene, override: boolean): Promise<unknown> {
  const e = scene.edit(), m = e.addMaterials([{ name: 'late', colorTexture: 0, roughness: 0.3 }]);
  if (override) e.addStatics([{ mesh: 0, materials: [m], position: [1, 0, 0] }]);
  else e.addStatics([{ mesh: e.addMeshes([quad('late', m)]), position: [1, 0, 0] }]);
  return e.commit();
}

/** Runs the two sides, the second `gap` frames after the first; returns what the last frame drew wrongly. */
async function run(extensions: Extension[], other: Other, otherFirst: boolean, gap: number): Promise<string[]> {
  const fake = installFakeWebGpu({ width: 320, height: 180 });
  try {
    const errors: string[] = [], edits = other === 'mesh' || other === 'override', upscaled = other === 'upscaler';
    const engine: Engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60, onError: (e) => errors.push(String(e)), ...(upscaled ? { msaa: 1 as const } : {}) });
    if (upscaled) engine.post.renderScale = 2 / 3;
    const scene = await engine.createScene(content(other === 'portal', edits), { mergeStatics: false, editable: edits });
    const seen = watch(fake.device()!, EXTENSIONS[extensions[0]].marker);
    const camera = engine.createCamera(), eye = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    lookAt(eye, 1, 0, 5, 0, 0, 0);
    let now = 0, done = 0, views: ViewList | null = null;
    const frame = async (): Promise<void> => {
      if (views !== null) engine.frameViews(scene, views, now += 16);
      else engine.frame(scene, camera, now += 16);
      await tick();
    };
    const theOther = async (): Promise<unknown> => {
      if (other === 'direct') return engine.post.directOutput = true;
      if (other === 'upscaler') return createUpscaler(scene);
      if (other === 'portal') return views = await engine.prepareViews(scene, [{ camera: eye, destination: 0, mask: 1, temporalScale: 0.5 }, { camera }]);
      return edit(scene, other === 'override');
    };
    const jobs: (() => Promise<unknown>)[] = extensions.map((x) => () => EXTENSIONS[x].create(scene));
    if (otherFirst) jobs.unshift(theOther);
    else jobs.push(theOther);
    for (const [k, job] of jobs.entries()) {
      job().then(() => done++, (e: unknown) => { errors.push(String(e)); done++; });
      for (let i = 0; k < jobs.length - 1 && i < gap; i++) await frame();
    }
    for (let i = 0; i < 600 && done < jobs.length; i++) await frame();
    assert.equal(done, jobs.length, 'all resolve');
    for (let i = 0; i < 12 * SLOW; i++) await frame();
    seen.set.length = 0;
    await frame();
    // createDecals may say that the upscaler came first: then the picture has none.
    const refused = upscaled && errors.length > 0 && errors.every((e) => e.includes('before createUpscaler'));
    if (refused) errors.length = 0;
    const wrong = [...errors, ...fake.misuse];
    const forward = seen.set.filter((p) => seen.code.has(p)).map((p) => seen.code.get(p)!);
    if (forward.length === 0 && other !== 'direct') wrong.push('no forward pipeline set');
    for (const x of refused ? [] : extensions) if (!forward.every((c) => c.includes(EXTENSIONS[x].marker))) wrong.push(`a draw without ${x}`);
    if (upscaled && !forward.every((c) => c.includes('fn materialSample('))) wrong.push('a draw without the mip bias');
    if (other === 'direct' && engine.stats.direct !== true) wrong.push('the scene does not draw the direct way');
    engine.destroy();
    return wrong;
  } finally {
    fake.restore();
  }
}

async function orders(extensions: Extension[], other: Other, gaps: readonly number[]): Promise<void> {
  const red: string[] = [];
  for (const otherFirst of [true, false]) {
    for (const gap of gaps) {
      const wrong = await run(extensions, other, otherFirst, gap);
      if (wrong.length > 0) red.push(`${otherFirst ? other : extensions[0]} first, ${gap} frames apart: ${wrong.join('; ')}`);
    }
  }
  assert.deepEqual(red, [], `${extensions.join(' and ')} and ${other}`);
}

const GAPS = [0, 2, SLOW, SLOW + 3, 3 * SLOW];

for (const extensions of [['decals'], ['probes'], ['decals', 'probes']] as Extension[][]) {
  test(`webgpu: an edit and ${extensions.join(' and ')} on their way at once leave every draw with them`, async () => {
    await orders(extensions, 'mesh', GAPS);
    await orders(extensions, 'override', GAPS);
  });
}

for (const other of ['portal', 'direct', 'upscaler'] as const) {
  test(`webgpu: decals beside the ${other === 'portal' ? 'views of a portal' : other === 'direct' ? 'direct way being prepared' : 'upscaler attaching'} draw with both`, async () => {
    await orders(['decals'], other, [0, 1, 2, 3, 5, SLOW, SLOW + 3, 2 * SLOW, 3 * SLOW, 5 * SLOW]);
  });
}

test('webgpu: a portal an edit adds while a temporal list is prepared is sampled without the jitter', async () => {
  const fake = installFakeWebGpu({ width: 320, height: 180 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
    const scene = await engine.createScene({
      textures: [{ name: 'view', usage: 'color', target: { width: 64, height: 64 } }], materials: [{ name: 'grey' }, { name: 'portal', colorTexture: 0 }],
      meshes: [quad('wall'), quad('portal', 1)], statics: [{ mesh: 0, position: [0, 0, -1], ...still }],
    }, { editable: true });
    scene.add(1, { visibility: 2 });
    const device = fake.device()!, seen = watch(device, 'view-unjitter');
    // The edit's pipeline is held back while the list loads, so the edit has read the scene before the list takes it.
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; }), made = device.createRenderPipelineAsync.bind(device);
    device.createRenderPipelineAsync = async (d) => {
      if (d.label!.includes('double') && !d.label!.includes('hook')) await gate;
      return made(d);
    };
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let now = 0, done = false;
    engine.frame(scene, camera, now += 16);
    const e = scene.edit(), m = e.addMaterials([{ name: 'portal 2', colorTexture: 0, doubleSided: true }]);
    const mesh = e.addMeshes([quad('portal 2', m)]), committed = e.commit().then(() => { done = true; });
    for (let i = 0; i < 3; i++) await tick();
    let views: ViewList | null = null;
    const listed = engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }, { camera, temporalScale: 1 }]).then((v) => { views = v; });
    for (let i = 0; i < 20 * SLOW; i++) await tick();
    release();
    for (let i = 0; i < 600 && (!done || views === null); i++) { engine.frame(scene, camera, now += 16); await tick(); }
    assert.ok(done && views !== null, 'both resolve');
    await listed;
    await committed;
    scene.add(mesh, { position: [1, 0, 0], visibility: 2 });
    engine.frameViews(scene, views, now += 16);
    await tick();
    seen.set.length = 0;
    engine.frameViews(scene, views, now += 16);
    // Only the portals are in the picture: each of their pipelines takes the engine's unjittered hook.
    const drawn = seen.set.filter((p) => seen.code.has(p)).map((p) => (p as GPURenderPipeline).label);
    assert.ok(drawn.length >= 2 && drawn.every((label) => label.includes('hook-view-unjitter')), drawn.join(', '));
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: createUpscaler behind an edit that waits for a frame gets its turn before the game has a loop', async () => {
  const fake = installFakeWebGpu({ width: 320, height: 180 });
  // The publish without a frame keeps no process alive by itself (scene/edits.ts).
  const alive = setInterval(() => {}, 1000);
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1 });
    engine.post.renderScale = 2 / 3;
    const scene = await engine.createScene(content(false, true), { editable: true, mergeStatics: false });
    let published = false;
    const committed = edit(scene, false).then(() => { published = true; });
    await createUpscaler(scene);
    assert.equal(published, true, 'the edit ahead of it was published');
    await committed;
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    clearInterval(alive);
    fake.restore();
  }
});

test('webgpu: an edit made while the upscaler gives an earlier scene its mip bias draws with it', async () => {
  const fake = installFakeWebGpu({ width: 320, height: 180 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60, msaa: 1 });
    engine.post.renderScale = 2 / 3;
    // The second scene casts shadows and the first does not: another frame set, so its bias has pipelines to compile.
    const own = await engine.createScene({ ...content(false, false), lights: [] });
    const scene = await engine.createScene({ ...content(false, false), lights: [{ kind: 'directional', direction: [0.3, -1, 0.2], castShadows: true }] }, { mergeStatics: false, editable: true });
    const device = fake.device()!, seen = watch(device, 'no such text');
    // They are held back until the edit has recorded what it can.
    let release = (): void => {}, gate: Promise<void> | null = null, held = 0;
    const biased = new WeakSet<GPUShaderModule>(), module = device.createShaderModule.bind(device), made = device.createRenderPipelineAsync.bind(device);
    device.createShaderModule = (d) => { const m = module(d); if (d.code.includes('fn materialSample(')) biased.add(m); return m; };
    device.createRenderPipelineAsync = async (d) => {
      if (gate !== null && d.fragment && biased.has(d.fragment.module)) { held++; await gate; }
      return made(d);
    };
    await createUpscaler(own);
    gate = new Promise<void>((resolve) => { release = resolve; });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let now = 0, done = false;
    for (let i = 0; i < 20 && held === 0; i++) { engine.frame(scene, camera, now += 16); await tick(); }
    const committed = edit(scene, true).then(() => { done = true; });
    for (let i = 0; i < 5 * SLOW; i++) await tick();
    assert.ok(held > 0 && !done, 'the bias is on its way');
    release();
    for (let i = 0; i < 5 * SLOW; i++) await tick();
    for (let i = 0; i < 600 && !done; i++) { engine.frame(scene, camera, now += 16); await tick(); }
    await committed;
    seen.set.length = 0;
    engine.frame(scene, camera, now += 16);
    const drawn = seen.set.filter((p) => seen.code.has(p)).map((p) => seen.code.get(p)!);
    assert.ok(drawn.length > 0 && drawn.every((c) => c.includes('fn materialSample(')), 'every static is drawn with the mip bias');
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

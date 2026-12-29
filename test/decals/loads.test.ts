// createDecals beside a scene edit, or a streamed region, that loads at the same time (src/render/scene-line.ts), and an
// edit that adds programs on the texture units the decals of WebGL 2 hold (src/decals/gl.ts). On the fake WebGPU and
// WebGL 2; the latter is given the sampler uniforms a driver keeps, so that a draw with two sampler types on one unit
// is seen (INVALID_OPERATION in a browser, and nothing is drawn).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals, type DecalMaterialDesc, type Decals } from '../../src/decals/index.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createEngine, lookAt, type Camera, type Engine, type MaterialDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { preprocess } from '../render/glsl-text.ts';

const MARKS: readonly DecalMaterialDesc[] = [{ name: 'soot', color: [0, 0, 0, 1] }];
const quad = (name: string, material = 0) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material });
const image = (name: string, usage: 'color' | 'normal' | 'orm' | 'specular') => ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(128) } });
const content = (): SceneContent => ({
  meshes: [quad('quad')], textures: [image('color', 'color'), image('normal', 'normal'), image('height', 'orm')],
  materials: [{ name: 'wall', colorTexture: 0 }], lights: [{ kind: 'directional', direction: [0, -1, -1] }],
  statics: [{ mesh: 0, position: [0, 0, 0] }],
});
const BUMP: MaterialDesc = { name: 'rough', colorTexture: 0, bump: { texture: 2, factor: 0.02 } };
const PLAIN: MaterialDesc = { name: 'paint', colorTexture: 0, normalTexture: 1, doubleSided: true };
const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

// ---- The sampler uniforms of the fake WebGL 2 ----

interface Sampler { readonly name: string; readonly type: 'SAMPLER_2D' | 'SAMPLER_2D_ARRAY' | 'SAMPLER_CUBE' | 'SAMPLER_3D' | 'SAMPLER_2D_SHADOW' | 'SAMPLER_2D_ARRAY_SHADOW' }
interface Program { fragment?: string; units: Map<string, number>; samplers?: Sampler[] }
const TYPES: Record<string, Sampler['type']> = {
  sampler2D: 'SAMPLER_2D', usampler2D: 'SAMPLER_2D', sampler2DArray: 'SAMPLER_2D_ARRAY', samplerCube: 'SAMPLER_CUBE', sampler3D: 'SAMPLER_3D',
  sampler2DShadow: 'SAMPLER_2D_SHADOW', sampler2DArrayShadow: 'SAMPLER_2D_ARRAY_SHADOW',
};

/** `links`: with KHR_parallel_shader_compile, a program answers "not done" that many times, so a load pauses. */
function samplingGl(links = 0) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...(links > 0 ? ['KHR_parallel_shader_compile'] : [])] });
  const g = fake.gl as unknown as Record<string, any>;
  const asked = new WeakMap<Program, number>();
  const conflicts = new Set<string>(), drawnWith = new Set<string>();
  // The texture bound at the decals' data unit at each draw of a program with decals.
  const dataAtDraw: unknown[] = [];
  // The unit each sampler uniform was last pointed at by a program that draws.
  const pointed = new Map<string, number>();
  const bound = new Map<string, unknown>();
  let unit = 0;
  let current: Program | null = null, draws = 0;
  const wrap = (name: string, after: (result: any, ...args: any[]) => void): void => {
    const real = g[name];
    g[name] = (...args: any[]) => { const result = real(...args); after(result, ...args); return result; };
  };
  const samplersOfProgram = (p: Program): Sampler[] => p.samplers ??= preprocess(p.fragment ?? '').flatMap((line) => {
    const m = /^\s*uniform (?:highp |mediump |lowp )?(u?sampler\w+) (\w+);/.exec(line);
    return m === null ? [] : [{ name: m[2], type: TYPES[m[1]] }];
  });
  wrap('createProgram', (p: Program) => { p.units = new Map(); });
  wrap('shaderSource', (_r, shader, text) => { shader.text = text; });
  wrap('attachShader', (_r, p: Program, shader) => { if (shader.text.includes('gl_Position') === false) p.fragment = shader.text; });
  wrap('useProgram', (_r, p: Program) => { current = p; });
  wrap('activeTexture', (_r, value: number) => { unit = value - g.TEXTURE0; });
  wrap('bindTexture', (_r, target: number, texture: unknown) => { bound.set(`${unit}:${target}`, texture); });
  wrap('uniform1i', (_r, location: { uniform: string } | null, value: number) => { if (location !== null) current!.units.set(location.uniform, value); });
  g.getProgramParameter = (p: Program, what: number) => {
    if (what !== 0x91b1 || links === 0) return true;
    const times = (asked.get(p) ?? 0) + 1;
    asked.set(p, times);
    return times > links;
  };
  const draw = (): void => {
    const p = current!;
    if (!p.fragment?.includes('decalData')) return;
    draws++;
    if (p.units.has('decalData')) dataAtDraw.push(bound.get(`${p.units.get('decalData')!}:${g.TEXTURE_2D}`));
    const at = new Map<number, Sampler>();
    for (const s of samplersOfProgram(p)) {
      const unit = p.units.get(s.name) ?? 0;
      // The decals take units from 16 on; below it, the fake keeps no record of what a program's link pointed where.
      if (unit < 16) continue;
      const other = at.get(unit);
      if (other !== undefined && other.type !== s.type) conflicts.add(`${other.name} and ${s.name} on unit ${unit}`);
      at.set(unit, s);
      if (s.name.startsWith('decal')) drawnWith.add(`${s.name}@${unit}`);
      pointed.set(s.name, unit);
    }
  };
  for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) wrap(name, draw);
  return { fake, conflicts, drawnWith, dataAtDraw, pointed, unitOf: (name: string): number => pointed.get(name)!, draws: () => draws };
}

// ---- A scene, its frames, an edit ----

interface Run { readonly engine: Engine; readonly scene: Scene; readonly camera: Camera; readonly thrown: string[]; frame(): Promise<void> }

async function run(engine: Engine, from: SceneContent = content(), editable = true): Promise<Run> {
  const scene = await engine.createScene(from, { editable, keepMergedSources: true });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const thrown: string[] = [];
  let now = 0;
  const frame = async (): Promise<void> => {
    try { engine.frame(scene, camera, now += 16); } catch (error) { thrown.push((error as Error).message); }
    await tick();
  };
  await frame();
  return { engine, scene, camera, thrown, frame };
}

/** An edit that adds a material and a static that draws with it, so that it compiles. */
function add(scene: Scene, material: MaterialDesc, name: string): Promise<unknown> {
  const edit = scene.edit();
  const m = edit.addMaterials([material]);
  const mesh = edit.addMeshes([quad(name, m)]);
  edit.addStatics([{ mesh, position: [1, 0, 0.1] }]);
  return edit.commit();
}

const decalsOn = (scene: Scene): Promise<Decals> => createDecals(scene, { materials: MARKS, textureSize: 4 });

/** Frames until every load settled, then a spawn of the added mesh and a few more. */
async function settle(r: Run, loads: readonly Promise<unknown>[]): Promise<void> {
  let left = loads.length;
  const results = loads.map((load) => load.finally(() => { left--; }));
  for (let f = 0; f < 300 && left > 0; f++) await r.frame();
  await Promise.all(results);
  r.scene.add('added', { position: [0, 1, 0] });
  for (let f = 0; f < 5; f++) await r.frame();
}

for (const [order, first] of [['an edit is loading when createDecals is called', 'edit'], ['an edit starts while createDecals loads', 'decals']] as const) {
  test(`webgpu: ${order}: both are in, and every frame draws`, async () => {
    const fake = installFakeWebGpu({ slowPipelines: true });
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const r = await run(engine);
      const edit = first === 'edit' ? add(r.scene, PLAIN, 'added') : null;
      const decals = decalsOn(r.scene);
      await settle(r, [decals, edit ?? add(r.scene, PLAIN, 'added')]);
      assert.deepEqual(r.thrown.slice(0, 2), []);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
      assert.deepEqual(fake.misuse, []);
      engine.destroy();
    } finally {
      fake.restore();
    }
  });

  test(`webgl2: ${order}: both are in, and every surface draws with the decals`, async () => {
    const gl = samplingGl(5);
    const engine = await createEngine(new FakeCanvas(gl.fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
    try {
      const r = await run(engine);
      const edit = first === 'edit' ? add(r.scene, PLAIN, 'added') : null;
      const decals = decalsOn(r.scene);
      await settle(r, [decals, edit ?? add(r.scene, PLAIN, 'added')]);
      assert.deepEqual(r.thrown.slice(0, 2), []);
      const internal = r.scene.internal as unknown as { variants: { forEach(f: (v: { program: { program: Program } }) => void): void } };
      internal.variants.forEach((v) => assert.ok(v.program.program.fragment!.includes('decalData')));
      assert.equal(engine.stats.lateCompiles, 0);
      assert.deepEqual([...gl.conflicts], []);
      assert.deepEqual(gl.fake.misuse, []);
    } finally {
      engine.destroy();
    }
  });
}

test('webgpu: a scene destroyed while createDecals waits for an edit rejects both', async () => {
  const fake = installFakeWebGpu({ slowPipelines: true });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const r = await run(engine);
    const edit = add(r.scene, PLAIN, 'added');
    const decals = decalsOn(r.scene);
    const rejected = Promise.all([assert.rejects(decals, /destroyed/), assert.rejects(edit, /destroyed/)]);
    r.scene.destroy();
    await rejected;
    engine.destroy();
  } finally {
    fake.restore();
  }
});

/** The content with one more static, drawn with `material`. */
const withMaterial = (material: MaterialDesc): SceneContent => {
  const base = content();
  return {
    ...base, meshes: [...base.meshes, quad('extra', 1)], materials: [...base.materials!, material],
    statics: [...base.statics!, { mesh: 1, position: [-1, 0, 0.1] }],
  };
};

async function onWebGl(body: (gl: ReturnType<typeof samplingGl>, engine: Engine) => Promise<void>): Promise<void> {
  const gl = samplingGl();
  const engine = await createEngine(new FakeCanvas(gl.fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  try {
    await body(gl, engine);
    assert.deepEqual([...gl.conflicts], []);
    assert.deepEqual(gl.fake.misuse, []);
  } finally {
    engine.destroy();
  }
}

/** The units a frame of `r` draws the decals' textures from. */
async function units(gl: ReturnType<typeof samplingGl>, r: Run): Promise<string[]> {
  gl.drawnWith.clear();
  const before = gl.draws();
  await r.frame();
  assert.ok(gl.draws() > before, 'it drew');
  assert.deepEqual(r.thrown, []);
  return [...gl.drawnWith].sort();
}

test('webgl2: a bump map added after createDecals moves the pictures of that scene off its unit, not of another', () => onWebGl(async (gl, engine) => {
  const r = await run(engine), other = await run(engine);
  await decalsOn(r.scene);
  await decalsOn(other.scene);
  assert.deepEqual(await units(gl, r), ['decalData@30', 'decalMaps@29']);
  await settle(r, [add(r.scene, BUMP, 'added')]);
  assert.deepEqual(await units(gl, r), ['decalData@22', 'decalMaps@20']);
  assert.deepEqual(await units(gl, other), ['decalData@30', 'decalMaps@29']);
  assert.deepEqual(await units(gl, r), ['decalData@22', 'decalMaps@20']);
}));

test('webgl2: a level with a bump map takes decals after a plain level of the same engine did', () => onWebGl(async (gl, engine) => {
  const plain = await run(engine);
  await decalsOn(plain.scene);
  const bumped = await run(engine, withMaterial(BUMP));
  await decalsOn(bumped.scene);
  assert.deepEqual(await units(gl, bumped), ['decalData@22', 'decalMaps@20']);
  assert.deepEqual(await units(gl, plain), ['decalData@30', 'decalMaps@29']);
}));

test('webgl2: an edit that leaves the decals no unit is refused with nothing changed, and the next one goes in', () => onWebGl(async (gl, engine) => {
  // Coat and specular maps bind 16, 17, 19, 20 and 22: with a bump map's 23 to 30, two units are left for four textures.
  const full: MaterialDesc = {
    name: 'full', colorTexture: 0, specular: { strength: 1, strengthTexture: 3, colorTexture: 3 },
    clearcoat: { strength: 1, roughness: 0.3, strengthTexture: 4, roughnessTexture: 4, normalTexture: 1 },
  };
  const from = withMaterial(full);
  const r = await run(engine, { ...from, textures: [...from.textures!, image('specular', 'specular'), image('coat', 'orm')] });
  await decalsOn(r.scene);
  await createReflectionProbes(r.scene, { max: 2, size: 64 });
  assert.deepEqual(await units(gl, r), ['decalData@30', 'decalMaps@29']);
  const materials = (): number => (r.scene.internal as unknown as { materials: { names: readonly string[] } }).materials.names.length;
  const count = materials();
  const refused = assert.rejects(add(r.scene, BUMP, 'refused'),
    /materials \d+ to \d+: its materials leave no two texture units free on WebGL 2 for the decals \(units 30 and 29\) and the reflection probes \(units 28 and 27\)/);
  for (let f = 0; f < 10; f++) await r.frame();
  await refused;
  assert.equal(materials(), count);
  await settle(r, [add(r.scene, PLAIN, 'added')]);
  assert.deepEqual(await units(gl, r), ['decalData@30', 'decalMaps@29']);
  assert.equal(engine.stats.lateCompiles, 0);
}));

test('webgl2: a first-person layer draws with an empty data texture beside decals an edit moved', () => onWebGl(async (gl, engine) => {
  const r = await run(engine);
  await decalsOn(r.scene);
  r.scene.add('quad', { visibility: 2, position: [0, 0, 1] });
  await createFirstPersonLayer(r.scene, { visibility: 2, fovY: 0.8 });
  await r.frame();
  const internal = r.scene.internal as unknown as { decalData: { unit: number; texture: unknown } };
  assert.equal(internal.decalData.unit, 30);
  await settle(r, [add(r.scene, BUMP, 'added')]);
  gl.dataAtDraw.length = 0;
  assert.deepEqual(await units(gl, r), ['decalData@22', 'decalMaps@20']);
  // The world's draws read the decals' data, the layer's the empty one, both on the unit the scene names.
  assert.equal(internal.decalData.unit, 22);
  const textures = new Set(gl.dataAtDraw);
  assert.equal(textures.size, 2);
  assert.ok(textures.has(internal.decalData.texture) && !textures.has(undefined));
}));

// ---- Views that show a view target, and the direct output ----

const screens = (): SceneContent => ({
  meshes: [quad('a'), quad('b', 1)], textures: [image('color', 'color'), { name: 'screen', usage: 'color', target: { width: 64, height: 32 } }],
  materials: [{ name: 'wall', colorTexture: 0 }, { name: 'monitor', colorTexture: 1 }], lights: [{ kind: 'directional', direction: [0, -1, -1] }],
  statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [1, 0, 0], visibility: 2 }],
});

/** Frames of `r` until `left` says nothing loads, then a few more; through `draw`, which may become a view list's. */
async function until(r: Run, left: () => number, draw: () => Promise<void> = r.frame): Promise<void> {
  for (let f = 0; f < 400 && left() > 0; f++) {
    await draw();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
  assert.equal(left(), 0, 'every load settled');
  for (let f = 0; f < 10; f++) await draw();
}

for (const first of ['views', 'decals'] as const) {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    test(`${backend}: a temporal view of a view target prepared ${first === 'views' ? 'before' : 'while'} createDecals loads: every frame draws`, async () => {
      const fake = backend === 'webgpu' ? installFakeWebGpu({ slowPipelines: true }) : null, gl = backend === 'webgl2' ? samplingGl(4) : null;
      const engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.fake.gl, 64, 48).canvas, { backend, tier: 'high' });
      try {
        const r = await run(engine, screens());
        const second = engine.createCamera();
        lookAt(second, 1, 0, 5, 0, 0, 0);
        let views: Awaited<ReturnType<Engine['prepareViews']>> | null = null, left = 2;
        const prepare = (): Promise<void> => engine.prepareViews(r.scene, [{ camera: second, destination: 0, mask: 1 }, { camera: r.camera, temporalScale: 1 }])
          .then((made) => { views = made; }).finally(() => { left--; });
        const decals = (): Promise<void> => decalsOn(r.scene).then(() => {}).finally(() => { left--; });
        let now = 1000;
        const draw = async (): Promise<void> => {
          if (views === null) return r.frame();
          try { engine.frameViews(r.scene, views, now += 16); } catch (error) { r.thrown.push((error as Error).message); }
          await tick();
        };
        const loads: Promise<void>[] = [];
        if (first === 'views') {
          loads.push(prepare());
          // The views' programs are linking: a few turns of the sixteen it takes.
          for (let f = 0; f < 16; f++) { await tick(); await new Promise((resolve) => { setTimeout(resolve, 1); }); }
          loads.push(decals());
        } else loads.push(decals(), prepare());
        await until(r, () => left, draw);
        await Promise.all(loads);
        assert.deepEqual(r.thrown.slice(0, 2), []);
        assert.equal(engine.stats.gpuErrors, 0);
        assert.equal(engine.stats.lateCompiles, 0);
      } finally {
        engine.destroy();
        fake?.restore();
      }
    });
  }

  test(`webgpu: the direct output turned on ${first === 'views' ? 'before' : 'while'} createDecals loads comes to be`, async () => {
    const fake = installFakeWebGpu({ slowPipelines: true });
    const reported: unknown[] = [];
    const engine = await createEngine(fake.canvas, { tier: 'high', onError: (error) => reported.push(error) });
    try {
      engine.post.bloom = 0;
      // Only a scene that no edit changes draws straight into the canvas.
      const r = await run(engine, content(), false);
      let left = 1;
      const on = (): void => { engine.post.directOutput = true; };
      if (first === 'views') { on(); await r.frame(); }
      const loaded = decalsOn(r.scene).finally(() => { left--; });
      if (first === 'decals') { await r.frame(); on(); }
      await until(r, () => left);
      await loaded;
      for (let f = 0; f < 60 && !engine.stats.direct; f++) {
        await r.frame();
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      }
      assert.equal(engine.stats.direct, true);
      assert.deepEqual(r.thrown, []);
      assert.deepEqual(reported, []);
    } finally {
      engine.destroy();
      fake.restore();
    }
  });
}

for (const order of [['decals', 'probes'], ['probes', 'decals']] as const) {
  test(`webgl2: ${order.join(' then ')} on one scene, then a bump map: all four textures on units of their own`, () => onWebGl(async (gl, engine) => {
    const r = await run(engine);
    const attach = { decals: () => decalsOn(r.scene), probes: () => createReflectionProbes(r.scene, { max: 2, size: 64 }) };
    for (const what of order) await attach[what]();
    const units = async (): Promise<number[]> => {
      gl.pointed.clear();
      await r.frame();
      assert.deepEqual(r.thrown, []);
      return ['decalData', 'decalMaps', 'roomData', 'roomProbes'].map((name) => gl.unitOf(name));
    };
    const before = await units();
    assert.equal(new Set(before).size, 4, before.join());
    await settle(r, [add(r.scene, BUMP, 'added')]);
    const after = await units();
    assert.equal(new Set(after).size, 4, after.join());
    assert.ok(after.every((unit) => unit < 23), `the bump map binds 23 to 30: ${after.join()}`);
  }));

  test(`webgl2: ${order.join(' and ')} created at once both load`, () => onWebGl(async (gl, engine) => {
    const r = await run(engine);
    const attach = { decals: () => decalsOn(r.scene), probes: () => createReflectionProbes(r.scene, { max: 2, size: 64 }) };
    let left = order.length;
    const loads = order.map((what) => (attach[what]() as Promise<unknown>).finally(() => { left--; }));
    await until(r, () => left);
    await Promise.all(loads);
    assert.deepEqual(r.thrown, []);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.ok(gl.draws() > 0);
  }));
}

test('webgl2: scenes in turn on one engine take the same units each time, and a destroyed one holds none', () => onWebGl(async (gl, engine) => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    for (const from of [content(), withMaterial(BUMP)]) {
      const r = await run(engine, from);
      await settle(r, [decalsOn(r.scene), createReflectionProbes(r.scene, { max: 2, size: 64 }), add(r.scene, PLAIN, 'added')]);
      seen.add(`${from.materials!.length > 1 ? 'bump' : 'plain'} ${(await units(gl, r)).join(' ')}`);
      r.scene.destroy();
    }
  }
  assert.equal(seen.size, 2, [...seen].join('; '));
  // One whose scene went while it loaded leaves nothing held either.
  const r = await run(engine);
  const lost = assert.rejects(decalsOn(r.scene), /destroyed/);
  r.scene.destroy();
  await lost;
  const next = await run(engine);
  await settle(next, [decalsOn(next.scene), add(next.scene, PLAIN, 'added')]);
  assert.deepEqual([...gl.conflicts], []);
  assert.equal(next.scene.destroy(), undefined);
}));

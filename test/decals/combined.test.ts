// Decals beside what else changes the forward shader (fake WebGPU and WebGL 2): surface and light hooks, a shader
// definition, unlit materials, shaped lights and a camera's views. Every text the scene's variants compile holds the
// decal call, or createDecals would draw without decals in silence; the GPU half is examples/decals-check.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { preprocess, samplersOf } from '../render/glsl-text.ts';
import { irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { decalsGlsl } from '../../shaders/gl/decals.glsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals, type DecalMaterialDesc } from '../../src/decals/index.ts';
import { createEngine, lookAt, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { areaLight } from '../../src/lights/index.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { optional, TEX_BASE, TEX_NORMAL, TEX_ORM, UNLIT } from '../../src/render/materials.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const MARKS: readonly DecalMaterialDesc[] = [{ name: 'soot', color: [0, 0, 0, 1] }];
const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

const OPTIONS: SceneOptions = {
  hooks: [{
    name: 'tint',
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }',
  }, {
    name: 'lit', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }',
  }],
  shaders: [{
    name: 'plain', maxDisplacement: 0, compat: 'tint',
    wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal));
}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  return vec4f(shade(f, MaterialSurface(vec3f(0.5), f.normal, 0.5, 0.0, 1.0, vec3f(0.0))), 1.0);
}`,
  }],
};
/** Four squares. A light hook and an area light do not go together: the scene has one of the two. */
const content = (lamps: boolean): SceneContent => ({
  meshes: [quad], textures: [],
  materials: [{ name: 'plain' }, lamps ? { name: 'hooked', hook: 'tint' } : { name: 'hooked', hook: 'lit' }, { name: 'own', shader: 'plain' }, { name: 'flat', unlit: true }],
  lights: [lamps
    ? areaLight({ position: [0, 1, 1], direction: [0, -1, -1], width: 1, height: 1, intensity: 4, range: 5 })
    : { kind: 'directional', direction: [0, -1, -1] }],
  statics: [0, 1, 2, 3].map((m) => ({ mesh: 0, position: [m * 2 - 3, 0, 0], materials: [m] })),
});

for (const lamps of [true, false]) {
  const what = lamps ? 'a shaped light' : 'a light hook';

  test(`webgpu: a surface hook, a shader definition, an unlit material and ${what} compile with the decals`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const scene = await engine.createScene(content(lamps), { ...OPTIONS, hooks: OPTIONS.hooks!.filter((h) => !lamps || h.name !== 'lit') });
      const device = fake.device()!, seen: string[] = [];
      const module = device.createShaderModule.bind(device);
      device.createShaderModule = (d) => { seen.push(d.code); return module(d); };
      await createDecals(scene, { materials: MARKS, textureSize: 4 });
      for (const part of [lamps ? 'hookSurfaceApply' : 'hookLightApply', 'fn shaderFragment']) {
        assert.ok(seen.some((code) => code.includes(part)), part);
      }
      assert.ok(seen.every((code) => code.includes('decalApply(in, &s)')));
      const views = await engine.prepareViews(scene, [{ camera: engine.createCamera() }]);
      engine.frameViews(scene, views, 16);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
      scene.destroy();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally {
      fake.restore();
    }
  });

  test(`webgl2: the same with ${what}; the shader definition draws as its stand-in hook`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', onError: () => {} });
    try {
      const scene = await engine.createScene(content(lamps), { ...OPTIONS, hooks: OPTIONS.hooks!.filter((h) => !lamps || h.name !== 'lit') });
      const before = fake.named('shaderSource').length;
      await createDecals(scene, { materials: MARKS, textureSize: 4 });
      const fragments = fake.named('shaderSource').slice(before).map((c) => c[2] as string).filter((t) => t.includes('Surface s = '));
      assert.ok(fragments.some((t) => t.includes('Surface s = hookSurfaceApply')) && fragments.some((t) => t.includes('#define UNLIT')));
      assert.equal(fragments.some((t) => t.includes('hookLightApply')), !lamps);
      for (const text of fragments) assert.ok(text.includes('  decalApply(s);\n'));
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, 16);
      assert.equal(engine.stats.lateCompiles, 0);
      scene.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally {
      engine.destroy();
    }
  });
}

// The figures of docs/guides/decals.md: what one fragment stage samples, against the 16 many phones take.
test('webgl2: the fragment samplers of an ordinary lit surface with decals', async () => {
  const lit = optionsOf(TEX_BASE | TEX_NORMAL | TEX_ORM, 0, 0);
  const unlit = optionsOf(TEX_BASE | UNLIT, 0, 0);
  await loadForwardText(lit);
  await loadForwardText(unlit);
  const count = (text: string): number => samplersOf(preprocess(text)).length;
  const stock = forwardFragmentGlsl(lit);
  assert.equal(count(stock), 9);
  assert.equal(count(decalsGlsl(stock)), 11);
  assert.equal(count(decalsGlsl(irradianceGridGlsl(stock, false))), 12);
  assert.equal(count(decalsGlsl(forwardFragmentGlsl(unlit))), 4);
});

/** An opaque wall, one that multiplies what is behind, and one a depth bias lifts: the states' ids are bits 19 to 23. */
const stated = (): SceneContent => ({
  meshes: [quad], textures: [], lights: [],
  materials: [{ name: 'plain' }, { name: 'shade', alphaMode: 'multiply' }, { name: 'lifted', depthBias: 4 }],
  statics: [0, 1, 2].map((m) => ({ mesh: 0, position: [m * 2 - 2, 0, 0], materials: [m] })),
});

test('webgl2: with a multiply and a depth bias material the decals\' mode bit stays out of the states\' text edits', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  const words: number[] = [];
  let family: NonNullable<typeof optional.m> | undefined, real: NonNullable<typeof optional.m>['glsl'];
  try {
    const scene = await engine.createScene(stated());
    family = optional.m!;
    real = family.glsl!;
    family.glsl = (text, word2, multisampled) => { words.push(word2); return real!(text, word2, multisampled); };
    const before = fake.named('shaderSource').length;
    await createDecals(scene, { materials: MARKS, textureSize: 4 });
    // A depth bias leaves the text alone (render-states.ts textWord): the multiply surface's words are all that arrive.
    assert.ok(words.length >= 1, 'the states\' edit ran');
    for (const word of words) assert.equal(word & 1 << 27, 0);
    const fragments = fake.named('shaderSource').slice(before).map((c) => preprocess(c[2] as string).join('\n')).filter((t) => t.includes('Surface s = '));
    const takes = fragments.filter((t) => t.includes('  decalApply(s);'));
    // The multiply surface is blended and takes none; the plain and the lifted ones do.
    assert.ok(takes.length >= 1 && takes.length < fragments.length);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    if (family !== undefined) family.glsl = real!;
    engine.destroy();
  }
});

test('webgpu: a multiply pipeline has the decals off, a depth bias one on', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene(stated());
    const device = fake.device()!, pipelines: GPURenderPipelineDescriptor[] = [];
    const make = device.createRenderPipelineAsync.bind(device);
    device.createRenderPipelineAsync = (d) => { pipelines.push(d); return make(d); };
    await createDecals(scene, { materials: MARKS, textureSize: 4 });
    const color = (d: GPURenderPipelineDescriptor): GPUColorTargetState => [...d.fragment!.targets][0]!;
    const biased = pipelines.filter((d) => d.depthStencil!.depthBias === 4);
    const multiply = pipelines.filter((d) => color(d).blend?.color.srcFactor === 'dst');
    assert.ok(biased.length > 0 && multiply.length > 0);
    for (const d of biased) assert.equal(d.fragment!.constants?.DECALS, undefined);
    for (const d of multiply) assert.equal(d.fragment!.constants?.DECALS, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

const FADING: SceneOptions = { cutoff: { size: { hideBelow: 10, showAbove: 20 }, fade: true } };

test('webgpu: decals and a cutoff fade edit the same shadeSurface', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene(stated(), FADING);
    const device = fake.device()!, seen: string[] = [];
    const module = device.createShaderModule.bind(device);
    device.createShaderModule = (d) => { seen.push(d.code); return module(d); };
    await createDecals(scene, { materials: MARKS, textureSize: 4 });
    assert.ok(seen.length > 0 && seen.every((code) => code.includes('decalApply(in, &s)') && code.includes('orderedDither(in.clip.xy)')));
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgl2: a scene with decals and a cutoff fade builds both, and neither mode bit counts as a lobe', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  const words: number[] = [];
  let family: NonNullable<typeof optional.m> | undefined, real: NonNullable<typeof optional.m>['glsl'];
  try {
    const scene = await engine.createScene(stated(), FADING);
    family = optional.m!;
    real = family.glsl!;
    family.glsl = (text, word2, multisampled) => { words.push(word2); return real!(text, word2, multisampled); };
    const before = fake.named('shaderSource').length;
    await createDecals(scene, { materials: MARKS, textureSize: 4 });
    assert.ok(words.length >= 1);
    for (const word of words) assert.equal(word & (1 << 26 | 1 << 27), 0);
    const fragments = fake.named('shaderSource').slice(before).map((c) => c[2] as string).filter((t) => t.includes('Surface s = '));
    assert.ok(fragments.some((t) => t.includes('  decalApply(s);') && t.includes('orderedDither')));
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    if (family !== undefined) family.glsl = real!;
    engine.destroy();
  }
});

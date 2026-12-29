// SceneOptions.cutoff with fade: what the CPU cuts (no hysteresis, the gone threshold), the four numbers it hands the
// shaders, what is refused, and that every kind of forward text takes the fade's edits on both backends, which fail a
// load when an anchor is missing. The pictures are examples/cutoff-fade-check.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { forwardModuleWgsl, MODULE_FOG } from '../../shaders/forward.wgsl.ts';
import { ORDERED_DITHER_WGSL } from '../../shaders/ordered-dither.wgsl.ts';
import { forwardFragmentGlsl, forwardVertexGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { cutFadeGlsl } from '../../shaders/gl/cutoff-fade.glsl.ts';
import { impostorForwardGlsl } from '../../shaders/gl/impostor-draw.glsl.ts';
import { impostorForwardWgsl } from '../../shaders/impostor-draw.wgsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { glVertexLayout } from '../../src/render/gl/vertex.ts';
import { ALPHA_MASK, FEATURE_IMPOSTOR, TEX_BASE, TEX_ORM } from '../../src/render/materials.ts';
import { CONDITIONS, frameSpecializedWgsl } from '../../src/render/forward-frame.ts';
import { FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { createCutoffs, Cutoffs, F_CUT, FRAME_CUTOFF_FADE } from '../../src/render/cutoff.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const FADE = { size: { hideBelow: 10, showAbove: 20 }, distance: { hideBeyond: 90, showWithin: 70 }, fade: true };
// The fade's edits of the frame sets, added as the first scene that fades adds them.
createCutoffs(FADE, undefined, CONDITIONS);

/** One material of every kind whose text differs. */
const MATERIALS: SceneContent['materials'] = [
  { name: 'plain' },
  { name: 'mask', alphaMode: 'mask', alphaCutoff: 0.5 },
  { name: 'blend', alphaMode: 'blend', alpha: 0.5 },
  { name: 'glow', alphaMode: 'additive' },
  { name: 'flat', unlit: true },
  { name: 'coat', clearcoat: { strength: 1 } },
  { name: 'shine', specular: { strength: 0.5 } },
  { name: 'glass', glass: { transmission: 1, thickness: 0.1 } },
  { name: 'cloth', sheen: { color: [1, 1, 1], roughness: 0.5 } },
  { name: 'own', hook: 'tint' },
  { name: 'bent', hook: 'bend' },
];

const content = (): SceneContent => ({
  meshes: [quad, { ...quad, name: 'stretchy', stretch: true }],
  materials: MATERIALS,
  statics: MATERIALS.map((_, i) => ({ mesh: 0, materials: [i], position: [i, 0, 0] as [number, number, number] })),
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 2, castShadows: true }],
});

const options = (): SceneOptions => ({
  cutoff: FADE,
  fog: { density: 0.01 },
  hooks: [
    { name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }' },
    { name: 'bend', castShadows: true, maxDisplacement: 0.1, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.1, 0.0), v.normal, v.tangent); }' },
  ],
});

async function draws(engine: Engine, sceneOptions: SceneOptions, scene = content()): Promise<void> {
  const s = await engine.createScene(scene, sceneOptions);
  s.add(0);
  s.add(1, { scale: [2, 1, 1] });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 8, 0, 0, 0);
  engine.frame(s, camera, 16);
  assert.equal(engine.stats.gpuErrors, 0);
  s.destroy();
}

test('webgpu: every kind of material composes with the fade, with fog and without', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', onError: message => assert.fail(message) });
    await draws(engine, options());
    const { fog: _, ...noFog } = options();
    await draws(engine, noFog);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: every kind of material composes with the fade, with fog and without', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 320, 180).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: message => assert.fail(message) });
  await draws(engine, options());
  const sources = gl.calls.filter(c => c[0] === 'shaderSource').map(c => String(c[2]));
  const fragments = sources.filter(s => s.includes('orderedDither(gl_FragCoord.xy)'));
  const vertices = sources.filter(s => s.includes('floatBitsToUint(cutGone(f.inst, f.ps, f.q))'));
  assert.ok(fragments.length > 8 && vertices.length === fragments.length, `${fragments.length} fading fragment and ${vertices.length} vertex texts`);
  const { fog: _, ...noFog } = options();
  await draws(engine, noFog);
  engine.destroy();
});

test('the fade is a part of the frame set: the stock text stays, the fading one measures and discards', () => {
  for (const features of [0, MODULE_FOG]) {
    const stock = forwardModuleWgsl(features);
    assert.equal(frameSpecializedWgsl(stock, 0, 'm'), stock);
    const fading = frameSpecializedWgsl(stock, FRAME_CUTOFF_FADE, 'm');
    assert.ok(fading.includes(ORDERED_DITHER_WGSL) && fading.includes('cut: vec4f,') && fading.includes('bitcast<u32>(cutGone(inst, f.ps, f.q))'));
    assert.ok(fading.includes('if (bitcast<f32>(in.ids.w) > orderedDither(in.clip.xy)) { discard; }'));
  }
});

test('with fade a part is drawn to the threshold where it is gone and from there again: no hysteresis', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  // 180 rows, fovY 90°: a quad of cull radius √2 is 180·√2/√(z² − 2) pixels: 14.2 at z = 18, 6.4 at z = 40.
  const engine = await createEngine(new FakeCanvas(gl.gl, 320, 180).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const scene = await engine.createScene({ meshes: [quad], materials: [{ name: 'a' }], lights: [] }, { cutoff: { size: { hideBelow: 10, showAbove: 20 }, fade: true } });
  scene.add(0);
  const camera = engine.createCamera({ fovY: Math.PI / 2 });
  const at = (z: number): number => {
    lookAt(camera, 0, 0, z, 0, 0, 0);
    engine.frame(scene, camera, 0);
    return (scene.internal as unknown as GlRenderScene).dynamic.visibleItems;
  };
  assert.deepEqual([at(10), at(18), at(40), at(18), at(10)], [1, 1, 0, 1, 1]);
  engine.destroy();
});

test('the four numbers: the gone height, one over the band, the gone distance, one over its band', () => {
  const frame = (cutoff: ConstructorParameters<typeof Cutoffs>[0]): number[] => {
    const f = new Float32Array(FRAME_FLOATS);
    new Cutoffs(cutoff).view({} as never, 100, f);
    return Array.from(f.subarray(F_CUT, F_CUT + 4));
  };
  assert.deepEqual(frame(FADE), [10, Math.fround(0.1), 90, Math.fround(0.05)]);
  // A pair left out never takes a pixel.
  assert.deepEqual(frame({ size: { hideBelow: 4, showAbove: 8 }, fade: true }), [4, 0.25, Math.fround(1e30), 1]);
  assert.deepEqual(frame({ distance: { hideBeyond: 50, showWithin: 40 }, fade: true }), [-1, 1, 50, Math.fround(0.1)]);
  assert.deepEqual(frame({ distance: { hideBeyond: 50, showWithin: 40 } }), [0, 0, 0, 0], 'without fade nothing is written');
});

test('what a fade refuses', async () => {
  assert.throws(() => new Cutoffs({ size: { hideBelow: 1, showAbove: 2 }, fade: 1 as never }), /cutoff\.fade must be true or false/);
  const gl = createFakeGl();
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 64).canvas, { backend: 'webgl2' });
  const shaders = [{
    name: 'own', maxDisplacement: 0, compat: 'omit' as const, params: { base: 'vec4f' as const }, varyings: { uv: 'vec2f' as const },
    wgsl: 'fn vertex(v: MaterialVertexIn) -> MaterialVertexOut { let world = toWorld(v.position); return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.uv)); } fn fragment(f: MaterialFragmentIn) -> vec4f { return f.params.base; }',
  }];
  await assert.rejects(engine.createScene({ meshes: [quad], materials: [{ name: 'a' }], lights: [] }, { cutoff: FADE, shaders }), /cutoff\.fade does not reach the materials of SceneOptions\.shaders/);
  engine.destroy();
});

// Baked impostors compose their own vertex stage and fragment entry, which the fade's anchors have to meet.
test('the impostor texts of both backends take the fade', async () => {
  await loadForwardText({ glass: false, clearcoat: false, specular: false, secondaryUv: false, customEnvironment: false });
  const wgsl = frameSpecializedWgsl(impostorForwardWgsl(forwardModuleWgsl(0)), FRAME_CUTOFF_FADE, 'm');
  assert.ok(wgsl.includes('bitcast<u32>(cutGone(inst, f.ps, f.q))') && wgsl.includes('orderedDither(in.clip.xy)'));
  assert.match(wgsl, /fn impostorSample\(/);
  const o = optionsOf(FEATURE_IMPOSTOR | TEX_BASE | TEX_ORM, 0, ALPHA_MASK);
  const impostor = impostorForwardGlsl(forwardVertexGlsl(o, glVertexLayout('static').glsl), forwardFragmentGlsl(o));
  const { vertex, fragment } = cutFadeGlsl(impostor.vertex, impostor.fragment);
  assert.ok(vertex.includes('floatBitsToUint(cutGone(f.inst, f.ps, f.q))') && fragment.includes('orderedDither(gl_FragCoord.xy)'));
});

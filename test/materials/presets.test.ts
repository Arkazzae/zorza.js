// The ready-made looks of zorzajs/materials (src/materials/presets.ts) without a GPU: each hook keeps to the portable
// subset with the engine's names, composes into the forward shaders of both renderers (lit and, for the matcap,
// unlit), and a WebGL 2 scene (on the fake context) builds and draws with each; their options are checked. What each
// look draws is checked on a GPU by examples/material-presets-check (?backend=webgl2 for WebGL 2), and the composed
// shaders compile under Naga and glslang in test/tools/validate-shaders.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localReflection, planarReflection, reflectCamera, reflectionProjection, matcap, rim, toon } from '../../src/materials/index.ts';
import { checkHookDesc, hookForwardWgsl } from '../../src/render/hooks.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { forwardModuleWgsl, MODULE_EXTENDED } from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText, forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { TEX_BASE, UNLIT } from '../../src/render/materials.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const names = new Set(HOOK_ENGINE_NAMES);

test('each look keeps to the portable subset, with the parts and inputs it declares', () => {
  const t = checkHookDesc(toon(), names);
  assert.deepEqual([t.name, t.surface, t.light, t.vertex, t.castShadows, t.params.map(p => `${p.name}:${p.type}@${p.offset}`)],
    ['toon', true, true, false, true, ['fill:vec3f@0', 'rim:f32@3', 'highlight:f32@4']]);
  const m = checkHookDesc(matcap(), names);
  assert.deepEqual([m.name, m.surface, m.light, m.surfaceFrame, m.textures, m.params], ['matcap', true, false, true, ['matcap'], []]);
  const r = checkHookDesc(rim(), names);
  assert.deepEqual([r.name, r.surface, r.light, r.surfaceFrame, r.params.map(p => p.name)], ['rim', true, false, true, ['color']]);
});

test('the options are written into the code as WGSL literals, and a name and shadows are the caller\'s', () => {
  const t = toon({ name: 'toon5', bands: 5, rimWidth: 1, highlightSize: 0.125, castShadows: false });
  assert.equal(t.name, 'toon5');
  assert.equal(t.castShadows, false);
  assert.match(t.wgsl, /const toonBands = 5\.0;/);
  assert.match(t.wgsl, /const toonRimWidth = 1\.0;/);
  assert.match(t.wgsl, /const toonHighlightSize = 0\.125;/);
  assert.match(rim({ power: 2.5 }).wgsl, /const rimPower = 2\.5;/);
  assert.match(rim().wgsl, /const rimPower = 3\.0;/);
  assert.match(toon().wgsl, /const toonBands = 3\.0;/);
  // Two band counts in one engine are two hooks: their names must differ, as the engine keeps a name's source.
  assert.notEqual(toon({ bands: 2 }).wgsl, toon({ bands: 4 }).wgsl);
  for (const bands of [2, 16]) checkHookDesc(toon({ bands }), names);
});

test('options outside their range are refused, naming the look and the option', () => {
  for (const bands of [1, 17, 2.5, Number.NaN, '3' as unknown as number]) assert.throws(() => toon({ bands }), /toon: bands must be a whole number from 2 to 16/);
  for (const rimWidth of [0, -0.1, 1.5, Number.POSITIVE_INFINITY]) assert.throws(() => toon({ rimWidth }), /toon: rimWidth must be a number above 0 up to 1/);
  assert.throws(() => toon({ highlightSize: 0 }), /toon: highlightSize must be a number above 0 up to 1/);
  for (const power of [0.25, 17, Number.NaN]) assert.throws(() => rim({ power }), /rim: power must be a number from 0.5 to 16/);
  assert.throws(() => matcap({ name: 3 as unknown as string }), /matcap: name must be a string/);
  assert.throws(() => rim({ castShadows: 1 as unknown as boolean }), /rim: castShadows must be a boolean/);
});

test('each look composes into the forward shaders of both renderers', () => {
  const cases = [
    { hook: toon(), wgsl: 0, gl: optionsOf(0, 0, 0, false) },
    { hook: toon({ bands: 7 }), wgsl: 0, gl: optionsOf(0, 0, 0, true) },
    { hook: rim(), wgsl: 0, gl: optionsOf(0, 0, 0, false) },
    // The matcap on an unlit material samples only the base colour texture and its own.
    { hook: matcap(), wgsl: MODULE_EXTENDED, gl: optionsOf(UNLIT | TEX_BASE, 0, 0, false) },
  ];
  for (const c of cases) {
    const def = { id: 1, ...checkHookDesc(c.hook, names) };
    const wgsl = hookForwardWgsl(forwardModuleWgsl(c.wgsl), def);
    assert.ok(wgsl.includes(`// ---- hook ${c.hook.name}`), c.hook.name);
    assert.ok(wgsl.includes('let s = hookSurfaceApply(in, sampleSurface(in, front));'), c.hook.name);
    assert.equal(wgsl.includes('direct += hookLightApply(hookSurf,'), def.light, c.hook.name);
    const { fragment } = hookForwardGlsl(forwardVertexGlsl(c.gl, ''), forwardFragmentGlsl(c.gl), def);
    assert.ok(fragment.includes('Surface s = hookSurfaceApply(sampleSurface(gl_FrontFacing));'), c.hook.name);
    assert.equal(fragment.includes('direct += hookLightApply(hookSurf,'), def.light, c.hook.name);
    if (c.hook.name === 'matcap') assert.match(fragment, /texture\(matcap, /);
  }
});

const quad = buildMesh({
  name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
});

test('a WebGL 2 scene builds and draws each look, and refuses the toon on an unlit material', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const pixel = { width: 1, height: 1, data: new Uint8Array([200, 100, 50, 255]) };
  const content: SceneContent = {
    meshes: [quad],
    textures: [{ usage: 'color', image: pixel }],
    materials: [
      { name: 'cel', hook: 'toon', hookParams: { fill: [0.1, 0.1, 0.1], rim: 0.5, highlight: 1 } },
      { name: 'clay', unlit: true, hook: 'matcap', hookTextures: { matcap: 0 }, wrap: 'clamp' },
      { name: 'glow', hook: 'rim', hookParams: { color: [0, 1, 2] } },
    ],
    statics: [0, 1, 2].map(k => ({ mesh: 0, position: [k * 2 - 2, 0, 0], materials: [k] })),
    lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 2, castShadows: true }],
  } as unknown as SceneContent;
  const scene = await engine.createScene(content, { mergeStatics: false, hooks: [toon(), matcap(), rim()] });
  const sources = fake.named('shaderSource').map(c => c[2] as string);
  for (const name of ['toon', 'matcap', 'rim']) assert.ok(sources.some(s => s.includes(`// ---- hook ${name}`)), name);
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.lateCompiles, 0);
  scene.materials[0].params.fill = [0.2, 0.2, 0.3];
  scene.destroy();
  const unlitToon = { ...content, materials: [{ name: 'flat', unlit: true, hook: 'toon' }], statics: [{ mesh: 0, position: [0, 0, 0] }] } as unknown as SceneContent;
  await assert.rejects(engine.createScene(unlitToon, { hooks: [toon()] }), /hook 'toon' has a light function, and an unlit material draws its base colour without lights/);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('planar and box-projected reflection hooks are portable and reflection reverses twice', () => {
  const planar = checkHookDesc(planarReflection(), names), local = checkHookDesc(localReflection(), names);
  assert.equal(planar.adjustUv, true);
  assert.ok(local.surface && local.receiveIrradianceGrid);
  const a = createCamera({ position: [1,3,4], target: [0,1,0] }), b = createCamera(), c = createCamera();
  reflectCamera(a, b, [0,2,0,-2]);
  assert.deepEqual(Array.from(b.position), [1,-1,4]);
  assert.deepEqual(Array.from(b.up), [0,-1,0]);
  reflectCamera(b, c, [0,2,0,-2]);
  assert.deepEqual(c.position, a.position);
  assert.deepEqual(c.target, a.target);
  assert.deepEqual(c.up, a.up);
  assert.throws(() => reflectCamera(a, b, [0,0,0,0]), /plane/);
  updateCamera(b, 640, 480);
  const params: Record<string, number | readonly number[]> = {};
  reflectionProjection(params, b.viewProj);
  assert.deepEqual(params.mirrorW, [b.viewProj[3], b.viewProj[7], b.viewProj[11], b.viewProj[15]]);
});

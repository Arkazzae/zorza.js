// Custom material definitions (RFC 20 rung 2, slices 2.1 and 2.2; src/render/material-shaders.ts): the description is
// checked by the portable subset with the signatures (and a masked one's coverage), its compat against the registry;
// composing appends the definition to the engine's forward and depth texts without changing them; a material naming a
// definition becomes a hooked material of it with its blend and cull; and on the fake WebGPU device a scene with one
// compiles its pipelines at load, one block per word, while a scene without one creates what it did before.
// examples/material-shader-check holds the GPU side to engine materials.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import forwardDefault, { forwardModuleWgsl, MODULE_EXTENDED, MODULE_FOG } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { resolveMaterial, type ResolvedContent } from '../../src/render/content-defaults.ts';
import { editDescChecks } from '../../src/render/edit-checks.ts';
import { CUSTOM_VARIANT_FIRST } from '../../src/render/forward-variants.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { checkHookDesc, createHookRegistry, engineModuleNames, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import {
  checkCompat, checkShaderDesc, compatContent, isShaderDef, SHADER_ENGINE_NAMES_BEYOND_HOOKS, shaderDepthWgsl, shaderForwardWgsl, TINT_LOCATION, VARYING_LOCATION, withShaderMaterials, type ShaderDef, type ShaderDesc,
} from '../../src/render/material-shaders.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** What the modules a definition is appended to declare: the forward text, its fog and extended forms, and the depth text. */
const NAMES = engineModuleNames(forwardModuleWgsl(0), forwardModuleWgsl(MODULE_FOG), forwardModuleWgsl(MODULE_EXTENDED), shadowDepthWgsl);
/** The engine's factor-only material as a definition: the oracle of the GPU page. */
const PLAIN: ShaderDesc = {
  name: 'plain', maxDisplacement: 0, castShadows: true, compat: 'omit',
  params: { base: 'vec4f', pbr: 'vec2f', emissive: 'vec3f' }, varyings: { uv: 'vec2f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.uv));
}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  let p = f.params;
  return vec4f(shade(f, MaterialSurface(p.base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);
}`,
};
const defOf = (d: ShaderDesc, id = 7): ShaderDef => ({ id, ...checkShaderDesc(d, NAMES) });

test('a material vertex program reports a derivative at the original call', () => {
  const wgsl = PLAIN.wgsl.replace('toWorld(v.position)', 'toWorld(dpdx(v.position))');
  assert.throws(() => defOf({ ...PLAIN, wgsl }), /plain.*2:23: dpdx.*fragment.*vertex/);
});

test('a definition needs both programs with their signatures, maxDisplacement and compat; what slice 2.1 lacks is refused', () => {
  const def = defOf(PLAIN);
  assert.ok(isShaderDef(def) && def.vertex && !def.surface);
  assert.deepEqual(def.shader.varyings, [{ name: 'uv', type: 'vec2f', location: VARYING_LOCATION }]);
  assert.deepEqual([def.shader.blend, def.shader.cull, def.shader.fog], ['opaque', 'back', true]);
  const bad = (d: Partial<ShaderDesc> & Record<string, unknown>, re: RegExp): void => { assert.throws(() => checkShaderDesc({ ...PLAIN, ...d } as ShaderDesc, NAMES), re); };
  bad({ wgsl: PLAIN.wgsl.replace(/fn fragment[^]*$/, '') }, /declares no fn fragment/);
  bad({ wgsl: PLAIN.wgsl.replace('fn vertex(v: MaterialVertexIn)', 'fn vertex(v: VertexHookIn)').replace(/toWorld\(v\.position\)/, 'v.position') }, /vertex must be fn vertex\(v: MaterialVertexIn\) -> MaterialVertexOut/);
  bad({ wgsl: PLAIN.wgsl.replace('-> vec4f {\n  let p', '-> vec3f {\n  let p').replace(/vec4f\(shade\(([^]*)\), 1\.0\);/, 'shade($1);') }, /fragment must be fn fragment\(f: MaterialFragmentIn\) -> vec4f/);
  bad({ maxDisplacement: undefined as unknown as number }, /maxDisplacement[^]*is required/);
  bad({ compat: undefined as unknown as string }, /compat is required/);
  bad({ blend: 'mask' }, /blend 'mask' needs a coverage function/);
  bad({ cull: 'front' as 'back' }, /'front' comes with rung 2 slice 2\.5/);
  bad({ blend: 'premultiplied' }, /a premultiplied definition casts no shadow/);
  bad({ attributes: { bend: 'f32' } }, /attributes: not in rung 2 yet/);
  bad({ varyings: Object.fromEntries(Array.from({ length: 9 }, (_, k) => [`v${k}`, 'f32'])) }, /9 varyings; a definition has 8 at most/);
  bad({ varyings: { loop: 'f32' } }, /varying name loop is a word WGSL reserves/);
  bad({ varyings: { input: 'f32' } }, /varying name input is a word GLSL reserves, so the definition could not run on WebGL 2/);
  bad({ wgsl: `fn shadeSurface() -> f32 { return 1.0; }\n${PLAIN.wgsl}` }, /'shadeSurface' is a name of the engine's shaders/);
  bad({ wgsl: `fn shaderFetched() -> f32 { return 1.0; }\n${PLAIN.wgsl}` }, /'shaderFetched' is a name of the engine's shaders/);
  bad({ wgsl: `${PLAIN.wgsl}\nfn helper() { discard; }` }, /discard/);
});

test('compat is \'omit\' or a material hook of the registry whose parameters of the definition\'s names have its types', () => {
  const reg = createHookRegistry();
  const stand = { id: 1, name: 'stand', params: [{ name: 'base', type: 'vec4f', width: 4, offset: 0 }] } as unknown as HookDef;
  reg.list.push(stand); reg.byName.set('stand', stand);
  checkCompat(reg, defOf({ ...PLAIN, compat: 'omit' }));
  checkCompat(reg, defOf({ ...PLAIN, compat: 'stand' }));
  assert.throws(() => checkCompat(reg, defOf({ ...PLAIN, compat: 'nothing' })), /compat 'nothing' is neither 'omit' nor a material hook/);
  const clash = { ...stand, name: 'clash', params: [{ name: 'base', type: 'vec3f', width: 3, offset: 0 }] } as HookDef;
  reg.list.push(clash); reg.byName.set('clash', clash);
  assert.throws(() => checkCompat(reg, defOf({ ...PLAIN, compat: 'clash' })), /parameter base is a vec4f, and its compat hook 'clash' has it as a vec3f/);
  const other = defOf({ ...PLAIN, name: 'other' }, 3);
  reg.list.push(other); reg.byName.set('other', other);
  assert.throws(() => checkCompat(reg, defOf({ ...PLAIN, compat: 'other' })), /it is a shader definition/);
});

test('composing appends to the engine\'s texts, which stay as they are, and the programs translate to GLSL', () => {
  const def = defOf(PLAIN);
  const plainText = forwardModuleWgsl(0), depthText = shadowDepthWgsl;
  const forward = shaderForwardWgsl(plainText, def);
  assert.ok(forward.startsWith(plainText));
  assert.equal(plainText, forwardDefault, 'forwardModuleWgsl(0) is the engine\'s default text');
  for (const entry of ['fn vs_shader_static(', 'fn vs_shader_skinned(', 'fn fs_shader_opaque(', 'fn fs_shader_blend(']) assert.equal(forward.split(entry).length, 2, entry);
  assert.ok(!forward.includes('applyFog('), 'no fog in a text without it');
  assert.match(forward, /@location\(5\) v0: vec2f,/);
  assert.match(forward, /shaderParamsOf\(p\.ids\.x, frame\.counts\.w\), MaterialVaryings\(p\.v0\)/);
  const fogged = shaderForwardWgsl(forwardModuleWgsl(MODULE_FOG), def);
  assert.match(fogged, /return applyFog\(vec4f\(shaderFragment\(p, front\)\.rgb, 1\.0\), p\.clip\);/);
  assert.match(fogged, /return applyFog\(shaderFragment\(p, front\), p\.clip\);/);
  const depth = shaderDepthWgsl(depthText, def);
  assert.ok(depth.includes('return shadowView.viewProj * vec4f(world, 1.0);'), 'the depth pass clips with the light\'s view');
  assert.ok(depth.includes('fn vs_depth_static_shader(') && depth.includes('fn vs_depth_skinned_shader('));
  assert.equal(shadowDepthWgsl, depthText);
  const glsl = hookGlsl(def.module);
  assert.match(glsl, /MaterialVertexOut vertex\(MaterialVertexIn v\)/);
  assert.match(glsl, /vec4 fragment\(MaterialFragmentIn f\)/);
});

test('a material naming a definition becomes its hooked material, with its blend, cull and fog; what it cannot be is refused', () => {
  const opaque = defOf(PLAIN, 7), clear = defOf({ ...PLAIN, name: 'clear', blend: 'premultiplied', cull: 'none', castShadows: false, fog: false }, 8);
  const content = (materials: Record<string, unknown>[]): ResolvedContent => ({
    meshes: [], textures: [], statics: [], lights: [], materials: materials.map((m, i) => resolveMaterial(m as never, i)),
  }) as unknown as ResolvedContent;
  const out = withShaderMaterials(content([{ name: 'a', shader: 'plain' }, { name: 'b', shader: 'clear' }, { name: 'c' }]), [opaque, clear], null);
  assert.deepEqual(out.materials.map((m) => [m.hook, m.alphaMode, m.doubleSided, m.fog]), [['plain', 'opaque', false, undefined], ['clear', 'blend', true, false], [undefined, 'opaque', false, undefined]]);
  const plainContent = content([{ name: 'c' }]);
  assert.equal(withShaderMaterials(plainContent, [opaque], null), plainContent, 'content without definitions is returned as it is');
  const bad = (m: Record<string, unknown>, re: RegExp, fog: 'hdr' | 'srgb' | null = null): void => { assert.throws(() => withShaderMaterials(content([m]), [opaque, clear], fog), re); };
  bad({ name: 'x', shader: 'none' }, /shader 'none' is not one of the scene's definitions/);
  bad({ name: 'x', shader: 'plain', hook: 'plain' }, /names both a hook and a shader definition/);
  bad({ name: 'x', shader: 'plain', colorTexture: 0 }, /takes no engine textures/);
  bad({ name: 'x', shader: 'plain', alphaMode: 'mask' }, /alphaMode 'mask', but shader 'plain' blends 'opaque'/);
  bad({ name: 'x', shader: 'plain', doubleSided: true }, /culls back faces/);
  bad({ name: 'x', shader: 'plain' }, /display-space fog/, 'srgb');
  assert.throws(() => editDescChecks().material({ name: 'x', shader: 'plain' } as never, 0, 0, () => undefined), /cannot name a shader definition yet/);
});

const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const card = buildMesh({ name: 'card', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2], material: 1 });
const sceneContent = (cardMaterial: Record<string, unknown>, extra: Record<string, unknown>[] = []): SceneContent => ({
  meshes: [ground, card], textures: [],
  materials: [{ name: 'ground' }, { name: 'card', ...cardMaterial }, ...extra],
  statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, 0] }],
  lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
}) as SceneContent;
const VALUES = { base: [0.8, 0.3, 0.2, 1], pbr: [0.5, 0], emissive: [0, 0, 0] };

test('on the device: a definition\'s pipelines compile at load from its texts, one block per word; a scene without one makes what it did', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  const dev = fake.device() as unknown as Record<string, (d: { label?: string; vertex?: { entryPoint: string }; fragment?: { entryPoint: string } }) => unknown>;
  const made: { label: string; vertex?: string; fragment?: string }[] = [];
  for (const k of ['createRenderPipeline', 'createRenderPipelineAsync']) {
    const f = dev[k]?.bind(dev);
    if (f !== undefined) dev[k] = (d) => { made.push({ label: String(d.label), vertex: d.vertex?.entryPoint, fragment: d.fragment?.entryPoint }); return f(d); };
  }
  try {
    const camera = engine.createCamera();
    const plain = await engine.createScene(sceneContent({}), { mergeStatics: false });
    // The effects nobody asked for are issued after the first frame, one pipeline a frame: let them all go out first.
    for (let f = 0; f < 8; f++) engine.frame(plain, camera, f * 16);
    const before = engine.stats.pipelines, plainMade = made.length;
    plain.destroy();
    const again = await engine.createScene(sceneContent({}), { mergeStatics: false, shaders: [] });
    engine.frame(again, camera, 16);
    assert.equal(engine.stats.pipelines, before, 'an empty definition list makes nothing');
    assert.equal(made.length, plainMade);
    again.destroy();
    const scene = await engine.createScene(sceneContent({ shader: 'plain', hookParams: VALUES }, [{ name: 'card2', shader: 'plain', hookParams: { ...VALUES, pbr: [0.9, 1] } }]), { mergeStatics: false, shaders: [PLAIN] });
    const forward = made.filter((m) => /\.hook-plain(\.f\d+)?$/.test(m.label));
    assert.ok(forward.length > 0 && forward.every((m) => m.vertex === 'vs_shader_static' && m.fragment === 'fs_shader_opaque'), JSON.stringify(forward));
    assert.ok(made.some((m) => m.label === 'shadow.depth.static.opaque.shader-plain' && m.vertex === 'vs_depth_static_shader'), 'its casters draw with its vertex program');
    // Two materials of one definition with other values share the definition's word: one block of the custom range.
    const blocks = new Set(forward.map((m) => m.label));
    assert.equal(blocks.size, 1, [...blocks].join());
    const h = scene.add(1, { materials: [2] });
    engine.frame(scene, camera, 32);
    const set = (scene.internal as unknown as { dynamic: { firstItem: Uint32Array; itemVariant: Uint16Array } }).dynamic;
    assert.ok(set.itemVariant[set.firstItem[h.slot]] >= CUSTOM_VARIANT_FIRST);
    scene.materials[2].params.pbr = [0.25, 0.5];
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    await assert.rejects(engine.createScene(sceneContent({ shader: 'plain' }), { shaders: [{ ...PLAIN, wgsl: PLAIN.wgsl.replace('p.pbr.y, 1.0,', 'p.pbr.y, 0.5,') }] }), /another scene registered this name with other source/);
    await assert.rejects(engine.createScene(sceneContent({}), { shaders: [{ ...PLAIN, name: 'stood', compat: 'nobody' }] }), /compat 'nobody' is neither 'omit' nor a material hook/);
    const stand: HookDesc = { name: 'stand', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }', params: { base: 'vec4f' } };
    const stood = await engine.createScene(sceneContent({ shader: 'stood', hookParams: VALUES }), { hooks: [stand], shaders: [{ ...PLAIN, name: 'stood', compat: 'stand' }] });
    stood.destroy();
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('the names a definition may not take are written out for WebGL 2 as the WGSL declares them', () => {
  // On a mismatch, write the names NAMES has beyond HOOK_ENGINE_NAMES into SHADER_ENGINE_NAMES_BEYOND_HOOKS.
  assert.deepEqual([...HOOK_ENGINE_NAMES, ...SHADER_ENGINE_NAMES_BEYOND_HOOKS].sort(), [...NAMES].sort());
});

const STAND: HookDesc = {
  name: 'stand', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn {\n  var o = s;\n  o.base = s.params.base.rgb;\n  return o;\n}',
  params: { base: 'vec4f' }, textures: ['detail'],
};

test('WebGL 2 draws a material naming a definition with its compat stand-in: a hook with the values it declares, or nothing', () => {
  const reg = createHookRegistry();
  const stand = { id: 1, ...checkHookDesc(STAND, new Set(HOOK_ENGINE_NAMES)) } as HookDef;
  reg.list.push(stand); reg.byName.set('stand', stand);
  const content = (materials: Record<string, unknown>[]): ResolvedContent => ({
    meshes: [], textures: [], statics: [], lights: [], materials: materials.map((m, i) => resolveMaterial(m as never, i)),
  }) as unknown as ResolvedContent;
  const reports: string[] = [];
  const report = { onError: (m: string): void => { reports.push(m); } };
  const shaders = [{ ...PLAIN, compat: 'stand', cull: 'none' as const, fog: false }, { ...PLAIN, name: 'gone', compat: 'omit' }];
  const out = compatContent(content([
    { name: 'a', shader: 'plain', hookParams: VALUES, hookTextures: { detail: 0, other: 1 } }, { name: 'b', shader: 'gone', hookParams: VALUES }, { name: 'c' },
  ]), { shaders }, reg, null, report);
  const [a, b, c] = out.materials;
  assert.deepEqual([a.hook, a.shader, a.hookParams, a.hookTextures, a.doubleSided, a.fog], ['stand', undefined, { base: VALUES.base }, { detail: 0 }, true, false]);
  assert.deepEqual([b.hook, b.shader, b.hookParams, b.color, b.alpha, b.alphaMode, b.alphaCutoff], [undefined, undefined, undefined, [0, 0, 0], 0, 'mask', 0.5]);
  assert.deepEqual([c.name, c.hook, c.shader], ['c', undefined, undefined]);
  assert.deepEqual(reports, ["shader 'gone': its compat is 'omit', so its materials draw nothing on WebGL 2"]);
  // Another scene of the same engine: the same definitions are taken, and 'omit' is not reported again.
  compatContent(content([{ name: 'b', shader: 'gone' }]), { shaders }, reg, null, report);
  assert.equal(reports.length, 1);
  // What WebGPU refuses, WebGL 2 refuses with the same words.
  const bad = (descs: unknown, materials: Record<string, unknown>[], re: RegExp, space: 'hdr' | 'srgb' | null = null): void => {
    assert.throws(() => compatContent(content(materials), { shaders: descs }, reg, space === null ? null : { space }, report), re);
  };
  bad([{ ...PLAIN, wgsl: PLAIN.wgsl.replace('p.pbr.y, 1.0,', 'p.pbr.y, 0.5,'), compat: 'stand', cull: 'none', fog: false }], [], /another scene registered this name with other source/);
  bad([{ ...PLAIN, name: 'stand' }], [], /a hook has this name/);
  bad([{ ...PLAIN, name: 'lost', compat: 'nobody' }], [], /compat 'nobody' is neither 'omit' nor a material hook/);
  bad([{ ...PLAIN, name: 'clash', wgsl: `fn applyFog(c: vec4f) -> vec4f { return c; }\n${PLAIN.wgsl}` }], [], /'applyFog' is a name of the engine's shaders/);
  bad(undefined, [{ name: 'x', shader: 'plain' }], /shader 'plain' is not one of the scene's definitions/);
  bad(shaders, [{ name: 'x', shader: 'plain', colorTexture: 0 }], /takes no engine textures/);
  bad(shaders, [{ name: 'x', shader: 'gone' }], /display-space fog/, 'srgb');
  const plainContent = content([{ name: 'c' }]);
  assert.equal(compatContent(plainContent, {}, reg, null, report), plainContent, 'content without definitions is returned as it is');
});

test('on WebGL 2 a scene with definitions loads: the stand-in hook\'s program draws one material, and an omitted one is reported once', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const errors: string[] = [];
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (m) => { errors.push(m); } });
  try {
    const camera = glEngine.createCamera();
    const scene = await glEngine.createScene(sceneContent({ shader: 'plain', hookParams: VALUES }, [{ name: 'gone', shader: 'gone', hookParams: VALUES }]),
      { mergeStatics: false, hooks: [{ ...STAND, textures: undefined }], shaders: [{ ...PLAIN, compat: 'stand' }, { ...PLAIN, name: 'gone', compat: 'omit' }] });
    const sources = gl.named('shaderSource').map((c) => c[2] as string);
    assert.ok(sources.some((s) => s.includes('Surface s = hookSurfaceApply(sampleSurface(gl_FrontFacing));')), 'the stand-in hook is composed');
    scene.add(1, { materials: [2] });
    glEngine.frame(scene, camera, 16);
    assert.deepEqual(errors.filter((e) => e.includes("compat is 'omit'")), ["shader 'gone': its compat is 'omit', so its materials draw nothing on WebGL 2"]);
    assert.equal(glEngine.stats.gpuErrors, 0, 'the notice is not counted as a GPU error');
    assert.equal(glEngine.stats.lateCompiles, 0);
    scene.destroy();
    await assert.rejects(glEngine.createScene(sceneContent({ shader: 'plain' })), /shader 'plain' is not one of the scene's definitions/);
    assert.deepEqual(gl.misuse, []);
  } finally {
    glEngine.destroy();
  }
});

/** A masked definition: PLAIN's programs, and its coverage from a texture's alpha times the base alpha. */
const MASKED: ShaderDesc = {
  ...PLAIN, name: 'masked', blend: 'mask', textures: ['mask'],
  wgsl: `${PLAIN.wgsl}
fn coverage(f: MaterialFragmentIn) -> f32 {
  return textureSample(mask, hookSampler, f.varyings.uv).a * f.params.base.a;
}`,
};

test('a masked definition (blend \'mask\') declares fn coverage, which no other definition may; it casts shadows', () => {
  const def = defOf(MASKED);
  assert.deepEqual([def.shader.blend, def.castShadows], ['mask', true]);
  const bad = (d: Partial<ShaderDesc>, re: RegExp): void => { assert.throws(() => checkShaderDesc({ ...MASKED, ...d } as ShaderDesc, NAMES), re); };
  bad({ wgsl: PLAIN.wgsl }, /blend 'mask' needs a coverage function: fn coverage\(f: MaterialFragmentIn\) -> f32/);
  bad({ blend: 'opaque' }, /fn coverage is read only by a masked definition \(blend 'mask'\), and this one is 'opaque'/);
  bad({ blend: 'premultiplied', castShadows: false }, /and this one is 'premultiplied'/);
  bad({ wgsl: MASKED.wgsl.replace('fn coverage(f: MaterialFragmentIn) -> f32 {\n  return textureSample(mask, hookSampler, f.varyings.uv).a * f.params.base.a;', 'fn coverage(f: MaterialFragmentIn) -> vec2f {\n  return vec2f(f.params.base.a);') },
    /coverage must be fn coverage\(f: MaterialFragmentIn\) -> f32, not \(MaterialFragmentIn\) -> vec2<f32>/);
  bad({ blend: 'additive' as 'mask' }, /blend additive: 'opaque', 'mask' or 'premultiplied'/);
});

test('a masked definition discards below the material\'s alphaCutoff in its colour and depth texts; the others are as they were', () => {
  const masked = defOf(MASKED), plain = defOf(PLAIN);
  const forward = shaderForwardWgsl(forwardModuleWgsl(0), masked);
  assert.equal(forward.split('fn fs_shader_mask(').length, 2);
  assert.match(forward, /let f = shaderFragmentIn\(p, front\);\n {2}if \(coverage\(f\) < materials\[p\.ids\.x\]\.emissive\.w\) \{ discard; \}\n {2}return vec4f\(fragment\(f\)\.rgb, 1\.0\);/);
  assert.match(shaderForwardWgsl(forwardModuleWgsl(MODULE_FOG), masked), /return applyFog\(vec4f\(fragment\(f\)\.rgb, 1\.0\), p\.clip\);/);
  assert.ok(!shaderForwardWgsl(forwardModuleWgsl(0), plain).includes('fs_shader_mask'), 'an opaque definition has no masked entry point');
  const depth = shaderDepthWgsl(shadowDepthWgsl, masked);
  assert.ok(depth.startsWith(shadowDepthWgsl.split('struct ShadowView {')[0]), 'the engine\'s depth text comes first');
  assert.equal(depth.split('fn fs_depth_shader_mask(').length, 2);
  assert.match(depth, /fn vs_depth_static_shader\(v: StaticIn, @builtin\(instance_index\) ii: u32\) -> ShaderDepthOut \{/);
  assert.match(depth, /fn vs_depth_skinned_shader\(v: SkinnedIn, @builtin\(instance_index\) ii: u32\) -> ShaderDepthOut \{/);
  assert.match(depth, /@location\(5\) v0: vec2f,/);
  assert.match(depth, /o\.ids = vec2u\(f\.inst\.material, u32\(shadowView\.hook\.y\)\);/);
  assert.match(depth, /MaterialFragmentIn\(p\.world, n, n, front, p\.time, p\.user, p\.tint, shaderParamsOf\(p\.ids\.x, p\.ids\.y\), MaterialVaryings\(p\.v0\)\);\n {2}if \(coverage\(f\) < materials\[p\.ids\.x\]\.emissive\.w\) \{ discard; \}/);
  const opaqueDepth = shaderDepthWgsl(shadowDepthWgsl, plain);
  assert.ok(!opaqueDepth.includes('ShaderDepthOut') && /fn vs_depth_static_shader\(v: StaticIn, @builtin\(instance_index\) ii: u32\) -> DepthOut \{/.test(opaqueDepth), 'an opaque definition\'s casters hand on what fs_depth_mask reads');
  assert.match(hookGlsl(masked.module), /float coverage\(MaterialFragmentIn f\)/);
  // The instance's tint reaches both programs' fragments: interpolated as the engine's in the colour pass, flat as its
  // alpha is in the shadow pass, at the location after the varyings'.
  assert.equal(TINT_LOCATION, 13);
  assert.match(forward, /@location\(13\) tint: vec4f,\n\}/);
  assert.match(forward, /o\.tint = f\.inst\.tint;/);
  assert.match(forward, /viewDirection\(p\.world\), front, frame\.time\.x, p\.user, p\.tint, shaderParamsOf/);
  assert.match(depth, /@location\(13\) @interpolate\(flat\) tint: vec4f,\n\}/);
  assert.match(MASKED.wgsl, /f\.params\.base\.a/);
  defOf({ ...MASKED, name: 'tinted', wgsl: MASKED.wgsl.replace('* f.params.base.a;', '* f.params.base.a * f.tint.a;') });
});

test('a material naming a masked definition is a mask material with its own alphaCutoff', () => {
  const masked = defOf(MASKED, 9), plain = defOf(PLAIN, 7);
  const content = (materials: Record<string, unknown>[]): ResolvedContent => ({
    meshes: [], textures: [], statics: [], lights: [], materials: materials.map((m, i) => resolveMaterial(m as never, i)),
  }) as unknown as ResolvedContent;
  const out = withShaderMaterials(content([{ name: 'a', shader: 'masked' }, { name: 'b', shader: 'masked', alphaMode: 'mask', alphaCutoff: 0.3 }]), [masked, plain], null);
  assert.deepEqual(out.materials.map((m) => [m.hook, m.alphaMode, m.alphaCutoff]), [['masked', 'mask', 0.5], ['masked', 'mask', 0.3]]);
  assert.throws(() => withShaderMaterials(content([{ name: 'x', shader: 'masked', alphaMode: 'blend' }]), [masked], null), /alphaMode 'blend', but shader 'masked' blends 'mask'/);
  assert.throws(() => withShaderMaterials(content([{ name: 'x', shader: 'plain', alphaMode: 'mask' }]), [plain], null),
    /alphaMode 'mask', but shader 'plain' blends 'opaque' \(a masked definition declares blend 'mask' and fn coverage\)/);
});

test('on the device: a masked definition\'s pipelines take its masked entry points and cost what an opaque one does; its scene draws the HDR way', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 });
  const dev = fake.device() as unknown as Record<string, (d: { label?: string; vertex?: { entryPoint: string }; fragment?: { entryPoint: string } }) => unknown>;
  const made: { label: string; vertex?: string; fragment?: string }[] = [];
  for (const k of ['createRenderPipeline', 'createRenderPipelineAsync']) {
    const f = dev[k]?.bind(dev);
    if (f !== undefined) dev[k] = (d) => { made.push({ label: String(d.label), vertex: d.vertex?.entryPoint, fragment: d.fragment?.entryPoint }); return f(d); };
  }
  const withTexture = (c: SceneContent): SceneContent => ({ ...c, textures: [{ name: 'holes', usage: 'color', image: { width: 2, height: 2, data: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 255]) } }] }) as SceneContent;
  try {
    const camera = engine.createCamera();
    const base = await engine.createScene(sceneContent({}), { mergeStatics: false });
    engine.frame(base, camera, 0);
    const p0 = engine.stats.pipelines;
    base.destroy();
    const opaque = await engine.createScene(withTexture(sceneContent({ shader: 'plain', hookParams: VALUES })), { mergeStatics: false, shaders: [PLAIN] });
    engine.frame(opaque, camera, 16);
    assert.equal(engine.stats.direct, false, 'a definition draws the HDR way (direct-pass.ts directVariantsOk)');
    const p1 = engine.stats.pipelines;
    opaque.destroy();
    const scene = await engine.createScene(withTexture(sceneContent({ shader: 'masked', hookParams: VALUES, hookTextures: { mask: 0 }, alphaCutoff: 0.25 })), { mergeStatics: false, shaders: [MASKED] });
    engine.frame(scene, camera, 32);
    const forward = made.filter((m) => /\.hook-masked(\.f\d+)?$/.test(m.label));
    assert.ok(forward.length > 0 && forward.every((m) => m.vertex === 'vs_shader_static' && m.fragment === 'fs_shader_mask' && m.label.includes('.mask.')), JSON.stringify(forward));
    assert.ok(made.some((m) => m.label === 'shadow.depth.static.mask.shader-masked' && m.vertex === 'vs_depth_static_shader' && m.fragment === 'fs_depth_shader_mask'), 'its casters meet its coverage');
    assert.ok(made.some((m) => m.label === 'shadow.depth.static.mask.shader-plain' && m.fragment === 'fs_depth_mask'), 'an opaque definition keeps the engine\'s mask fragment');
    assert.equal(engine.stats.pipelines - p1, p1 - p0, 'as many pipelines as the opaque definition made');
    assert.equal(engine.stats.direct, false, 'a masked definition draws the HDR way');
    const h = scene.add(1, { materials: [1] });
    engine.frame(scene, camera, 48);
    const set = (scene.internal as unknown as { dynamic: { firstItem: Uint32Array; itemVariant: Uint16Array } }).dynamic;
    assert.ok(set.itemVariant[set.firstItem[h.slot]] >= CUSTOM_VARIANT_FIRST);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

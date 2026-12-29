// WebGL 2 contexts that answer less than the specification promises for a texture limit (src/render/gl/low-limits.ts,
// gl/unit-fit.ts), on the call-recording context (test/gpu/fake-gl.ts), which links anything: the samplers of every
// program it is given are counted in the text instead. An engine starts on what the start needs, a scene that fits
// draws as it is, one that does not gives up maps in a fixed order with one report, and what cannot be drawn fails by
// name. From the promise on, none of it runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, impostorQuad, lookAt, type Engine, type EngineOptions, type IrradianceGridDesc, type SceneContent, type SceneInput, type SceneOptions } from '../../src/engine.ts';
import type { ParticleKindDesc } from '../../src/fx/particles.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { createHookRegistry, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import { createWaters } from '../../src/water/index.ts';
import { ALPHA_OPAQUE, FEATURE_CLEARCOAT_ALL, FEATURE_GLASS, FEATURE_SPECULAR_SHIFT, FEATURE_THICKNESS_MAP, FEATURE_TRANSMISSION_MAP, FEATURE_VOLUME_FADE, SPECULAR_BOTH_MAPS, TEX_ALL, UNLIT } from '../../src/render/materials.ts';
import { coatGlassGlsl } from '../../src/render/gl/coat-glass.ts';
import { registerGlHooks, hookDepthGlsl, hookForwardGlsl, hookMoversGlsl } from '../../src/render/gl/hooks.ts';
import type { LowLimits } from '../../src/render/gl/low-limits.ts';
import { GL_VOLUME_FADE, GL_VOLUME_GLASS, optionsOf } from '../../src/render/gl/programs.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { moverSamplers } from '../../src/render/gl/taa.ts';
import { fitGlMaterials, GIVE_WAY } from '../../src/render/gl/unit-fit.ts';
import {
  forwardFragmentGlsl, forwardFragmentSamplers, forwardVertexGlsl, FRAGMENT_SAMPLERS, MORPH_VERTEX_SAMPLERS, START_FRAGMENT_SAMPLERS, START_UNITS,
  START_VERTEX_SAMPLERS, UNIT_HOOK_TEXTURES,
} from '../../shaders/gl/forward.glsl.ts';
import { impostorForwardGlsl } from '../../shaders/gl/impostor-draw.glsl.ts';
import { irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { outputFragmentGlsl } from '../../shaders/gl/output.glsl.ts';
import { PARTICLE_UNITS } from '../../shaders/gl/particle-units.glsl.ts';
import { shadowDepthVertexGlsl } from '../../shaders/gl/shadow.glsl.ts';
import { MOVER_MORPH, MOVER_SKINNED, MOVER_STRETCH, TAA_MOVERS_HOOK_ANCHOR, TAA_MOVERS_MAIN_ANCHOR, taaMoversVertexGlsl } from '../../shaders/gl/taa-movers.glsl.ts';
import { volumeForwardGlsl } from '../../shaders/gl/volume-glass.glsl.ts';
import { createFakeGl, FakeCanvas, type FakeGl, type FakeGlOptions } from '../gpu/fake-gl.ts';
import { preprocess, samplersOf } from './glsl-text.ts';
import { LOBE_SLOTS } from '../../src/render/lobe-layout.ts';

/** The samplers a stage's text declares, one a line: a declaration samplersOf cannot read would be one too few. */
function count(text: string): number {
  const lines = preprocess(text), samplers = samplersOf(lines).length;
  assert.equal(lines.filter(l => /\buniform\b[^/]*sampler/.test(l)).length, samplers);
  return samplers;
}

/** Every program the context was given: its fragment and vertex stage's samplers, by the texts handed to shaderSource. */
function programs(fake: FakeGl): { fragment: number; vertex: number; text: string }[] {
  const sources = new Map(fake.named('shaderSource').map(c => [c[1], c[2] as string])), stages = new Map<unknown, string[]>();
  for (const [, program, shader] of fake.named('attachShader')) stages.set(program, [...(stages.get(program) ?? []), sources.get(shader)!]);
  return [...stages.values()].map(([vertex, text]) => ({ vertex: count(vertex), fragment: count(text), text }));
}

/** The largest unit a program's sampler was pointed at, or a texture bound to. */
function largestUnit(fake: FakeGl): number {
  const units = fake.named('activeTexture').map(c => (c[1] as number) - fake.gl.TEXTURE0);
  return Math.max(...units, ...fake.named('bindSampler').map(c => c[1] as number));
}

async function start(limits: FakeGlOptions, options: Partial<EngineOptions> = {}): Promise<{ fake: FakeGl; engine: Engine; reports: string[] }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], ...limits }), reports: string[] = [];
  // The fake finds every name in every program, a real context only a declared one: no program here has a KHR lobe,
  // and the lobes' code, once a test has loaded it, asks every later program for its samplers (materials.ts optional).
  const location = fake.gl.getUniformLocation;
  fake.gl.getUniformLocation = (program, name) => (LOBE_SLOTS.some(slot => slot.name === name) ? null : location(program, name));
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, {
    backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: m => { reports.push(m); }, ...options,
  });
  return { fake, engine, reports };
}

const corners = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs = [0, 1, 1, 1, 1, 0, 0, 0], indices = [0, 1, 2, 0, 2, 3];
const panel = buildMesh({ name: 'panel', positions: corners, uvs, indices });
const bear = buildMesh({ name: 'bear', positions: corners, uvs, indices, joints: new Array(16).fill(0), weights: new Array(4).fill([1, 0, 0, 0]).flat() });
const image = { width: 1, height: 1, data: new Uint8Array(4).fill(200) };
const textures: NonNullable<SceneContent['textures']> = [
  { name: 'colour', usage: 'color', image }, { name: 'normal', usage: 'normal', image }, { name: 'orm', usage: 'orm', image },
  { name: 'emissive', usage: 'emissive', image }, { name: 'specular', usage: 'specular', image }, { name: 'linear', usage: 'transmission', image },
];
const sun = { kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true } as const;

/** Glass with every map there is, a coat with its three over it: 18 samplers with the default environment, 19 with a custom one. */
const FULL = {
  name: 'full', colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3, emissive: [1, 1, 1], metallic: 1, roughness: 0.4,
  specular: { strengthTexture: 4, colorTexture: 4 }, glass: { transmission: 1, thickness: 0.5, transmissionTexture: 5, thicknessTexture: 5 },
  clearcoat: { strength: 1, strengthTexture: 5, roughnessTexture: 5, normalTexture: 1 },
} as const;

/** Every field a material can give up, in the order the engine takes them. */
const ORDER = [
  'clearcoat.normalTexture', 'clearcoat.roughnessTexture', 'specular.colorTexture', 'specular.strengthTexture', 'glass.thicknessTexture', 'clearcoat',
  'normalTexture', 'ormTexture', 'emissiveTexture and its emission',
];

test('webgl2 limits: what the start needs is what its programs declare', async () => {
  const plain = optionsOf(0, 0, ALPHA_OPAQUE), morphed = { ...plain, morph: true };
  assert.equal(count(forwardFragmentGlsl(plain)), START_FRAGMENT_SAMPLERS);
  assert.equal(count(forwardVertexGlsl(plain, '')), START_VERTEX_SAMPLERS);
  assert.equal(count(forwardVertexGlsl(morphed, '')), START_VERTEX_SAMPLERS + MORPH_VERTEX_SAMPLERS);
  // No other option adds a table to the vertex stage.
  for (const option of ['skinned', 'stretch', 'secondaryUv', 'baseUv', 'uvxNormal', 'vertexColor', 'fog', 'glass', 'unlit', 'impostor'] as const) {
    const o = { ...plain, [option]: true }, vertex = forwardVertexGlsl(o, '');
    assert.equal(count(option === 'impostor' ? impostorForwardGlsl(vertex, forwardFragmentGlsl(o)).vertex : vertex), START_VERTEX_SAMPLERS, option);
  }
  assert.ok(count(outputFragmentGlsl(false, false)) <= START_FRAGMENT_SAMPLERS);
  const { fake, engine } = await start({
    maxTextureImageUnits: START_FRAGMENT_SAMPLERS, maxVertexTextureImageUnits: START_VERTEX_SAMPLERS, maxCombinedTextureImageUnits: START_UNITS,
  });
  const scene = await engine.createScene({ meshes: [panel, bear], materials: [{ name: 'plain' }, { name: 'flat', unlit: true }], statics: [{ mesh: 0 }], lights: [sun] });
  scene.add(1, { materials: [1] });
  scene.add(1);
  engine.post.bloom = 0.1;
  engine.post.depthOfField = true;
  engine.frame(scene, engine.createCamera(), 0);
  await new Promise(r => setTimeout(r, 20));
  engine.frame(scene, engine.createCamera(), 16);
  for (const p of programs(fake)) {
    assert.ok(p.fragment <= START_FRAGMENT_SAMPLERS && p.vertex <= START_VERTEX_SAMPLERS, p.text.slice(0, 200));
    assert.ok(p.fragment + p.vertex <= START_UNITS);
  }
  const pointed = fake.named('uniform1i').map(c => c[2] as number);
  assert.equal(Math.max(largestUnit(fake), ...pointed) + 1, START_UNITS, 'the output pass has the last unit');
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 limits: at 13 fragment units a skinned glass bear under two suns draws as it is, every program within 13, nothing reported', async () => {
  const { fake, engine, reports } = await start({ maxTextureImageUnits: 13 });
  engine.post.bloom = 0.05;
  const scene = await engine.createScene({
    meshes: [panel, bear],
    materials: [{ name: 'floor', unlit: true }, { name: 'gummy', color: [0.9, 0.1, 0.1], roughness: 0.1, glass: { transmission: 1, thickness: 0.4 } }],
    statics: [{ mesh: 0 }], lights: [sun, { ...sun, direction: [1, -1, 0] }],
  });
  scene.add(1, { materials: [1] });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  for (let t = 0; t < 3; t++) engine.frame(scene, camera, t * 16);
  const built = programs(fake);
  assert.ok(built.some(p => p.text.includes('#define GLASS')) && built.length > 8, `${built.length} programs`);
  for (const p of built) assert.ok(p.fragment <= 13, `${p.fragment} samplers: ${p.text.slice(0, 200)}`);
  assert.equal(Math.max(...built.map(p => p.fragment)), 7, 'the glass: the material table, the lit five and the capture');
  assert.deepEqual(reports, []);
  assert.equal(engine.stats.gpuErrors, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 limits: at 13 glass with every map under a custom environment gives some up, once, and every program fits', async () => {
  const { fake, engine, reports } = await start({ maxTextureImageUnits: 13 });
  const environment = await engine.createEnvironment({ width: 8, height: 4, data: new Float32Array(8 * 4 * 3).fill(0.5) }, { size: 32 });
  const scene = await engine.createScene({
    meshes: [panel], textures, statics: [{ mesh: 0 }, { mesh: 0, materials: [1] }], lights: [sun],
    materials: [FULL, { ...FULL, name: 'opaque', glass: undefined }, { name: 'plain' }],
  }, { environment });
  engine.frame(scene, engine.createCamera(), 0);
  engine.frame(scene, engine.createCamera(), 16);
  assert.equal(reports.length, 1);
  assert.equal(reports[0], 'createScene: this WebGL 2 context samples at most 13 textures in a fragment stage, so it draws '
    + `material 0 (full) without ${ORDER.slice(0, 6).join(', ')}; material 1 (opaque) without ${ORDER.slice(0, 3).join(', ')}`);
  const built = programs(fake);
  assert.equal(Math.max(...built.map(p => p.fragment)), 13, 'filled, not overfilled');
  assert.equal(engine.stats.gpuErrors, 0);
  // Its texture sets hold none of what it gave up, and its coat.
  const groups = (scene.internal as unknown as GlRenderScene).materials.bindGroups;
  assert.ok(groups[0].specular === null && groups[0].thickness === null && groups[0].normal !== null && groups[0].transmission !== null);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

/** What fitGlMaterials takes off `desc` at `fragment` units, and the material left. */
function fit(desc: object, fragment: number, custom = false, mode = 0): { gone: string[]; m: ReturnType<typeof resolveMaterial>; reports: string[] } {
  const reports: string[] = [], low: LowLimits = { fragment, vertex: 16, combined: 32, tight: true, noTaa: null };
  const [m] = fitGlMaterials(low, { onError: r => { reports.push(r); } }, 'test', [resolveMaterial(desc, 0)], 0, textures.length, { fog: null, glassFallback: false, custom, mode });
  return { gone: reports[0]?.split(' without ')[1].split(', ') ?? [], m, reports };
}

test('webgl2 limits: the order maps give way in, one sampler each, and what is never given up', async () => {
  // The coat code is set by the scene that declares a coat (materials.ts coatCode), as it is before a fit.
  const { engine } = await start({});
  await engine.createScene({ meshes: [panel], materials: [{ clearcoat: { strength: 1 } }] });
  engine.destroy();
  for (let k = 0; k <= ORDER.length; k++) {
    const { gone, m, reports } = fit(FULL, 18 - k);
    assert.deepEqual(gone, ORDER.slice(0, k), `${18 - k} units`);
    assert.equal(reports.length, k === 0 ? 0 : 1);
    assert.equal(m.colorTexture, 0);
    assert.equal(m.glass?.transmissionTexture, 5);
    // A metallic-roughness map leaves a dielectric, an emissive map no emission.
    assert.deepEqual([m.metallic, m.roughness], [k < 8 ? 1 : 0, 0.4]);
    assert.deepEqual(Array.from(m.emissive), k < 9 ? [1, 1, 1] : [0, 0, 0]);
  }
  assert.throws(() => fit(FULL, 8), /^EngineError: material 0 \(full\), even without the maps it can do without, needs 9 fragment texture units, and this WebGL 2 context has 8$/);
  // A coat without a strength map covers everything: it takes no sampler and stays.
  const coated = fit({ ...FULL, clearcoat: { strength: 1, normalTexture: 1 } }, 9);
  assert.ok(!coated.gone.includes('clearcoat') && coated.m.clearcoat?.strength === 1);
  // A map whose placement the game moves keeps its slot, and a dropped one leaves the secondary UV list.
  const moved = fit({ ...FULL, clearcoat: undefined, animatedUv: ['specular', 'normal'], secondaryUv: ['specularColor', 'orm', 'emissive'] }, 11);
  assert.deepEqual(moved.gone, ['specular.colorTexture', 'glass.thicknessTexture', 'ormTexture', 'emissiveTexture and its emission']);
  assert.deepEqual(moved.m.secondaryUv, []);
  // Nothing to take off an unlit material or an impostor, whose program reads both atlases.
  const impostor = { name: 'imp', alphaMode: 'mask', colorTexture: 0, ormTexture: 2, impostor: { grid: 8 } };
  assert.deepEqual([fit({ unlit: true, colorTexture: 0, normalTexture: 1 }, 2).gone, fit(impostor, 8).gone], [[], []]);
  assert.throws(() => fit(impostor, 7), /material 0 \(imp\).* needs 8 fragment texture units/);
});

test('webgl2 limits: a KHR lobe\'s maps give way before the coat, and a whole lobe before the normal map', async () => {
  const { engine } = await start({});
  // The lobes' code is set by the scene that declares one (materials.ts optional), as it is before a fit.
  await engine.createScene({ meshes: [panel], materials: [{ sheen: { color: [1, 1, 1] } }] });
  engine.destroy();
  // The program samples the instance table, the colour map and the five lit tables, the specular factors need no map,
  // and each lobe map is one: 7, plus sheen 2, diffuse 1, iridescence 2 and anisotropy 1, 13 in all.
  const desc = {
    name: 'lobes', colorTexture: 0,
    sheen: { color: [1, 1, 1], colorTexture: 0, roughnessTexture: 2 }, diffuseRoughness: { roughness: 1, texture: 2 },
    iridescence: { strength: 1, strengthTexture: 2, thicknessTexture: 3 }, anisotropy: { strength: 1, texture: 2 },
  };
  assert.deepEqual(fit(desc, 13).gone, []);
  assert.deepEqual(fit(desc, 10).gone, ['diffuseRoughness.texture', 'sheen.roughnessTexture', 'iridescence.thicknessTexture']);
  const { gone, m } = fit(desc, 7);
  assert.deepEqual(gone, ['diffuseRoughness.texture', 'sheen.roughnessTexture', 'iridescence.thicknessTexture', 'iridescence', 'anisotropy', 'sheen']);
  assert.equal(m.colorTexture, 0);
});

const IRRADIANCE: IrradianceGridDesc = {
  size: [2, 2, 2], bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, irradiance: new Float32Array(8 * 18).fill(0.5),
};
const HOOKS: HookDesc[] = [
  { name: 'wave', textures: ['height', 'tint'], params: { k: 'f32' }, maxDisplacement: 1, castShadows: true, receiveIrradianceGrid: true, wgsl: `
fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position + vec3f(0.0, v.params.k * textureSampleLevel(height, hookSampler, v.uv, 0.0).r, 0.0), v.normal, v.tangent);
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSample(tint, hookSampler, s.uv).rgb; return o; }` },
];
/** A mesh with one morph target of position deltas. */
const morphed = { ...panel, name: 'morphed', morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(4 * 2 * 4), scales: [1, 1, 1] } };
const volume = (glass: boolean) => ({
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1], medium: { scattering: [0.1, 0.1, 0.1], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
  glass, localLights: true, detail: { size: { width: 2, height: 2, depth: 2 }, density: new Uint8Array(8).fill(100), scale: 2 },
} as const);
const smoke: ParticleKindDesc = { name: 'smoke', capacity: 8, maxEmitters: 1, rate: 30, life: 1, size: 0.5, blend: 'premultiplied', sort: true, lit: true, volumeFade: true, texture: 0, soft: 0.5 };

/**
 * A scene with every kind of program the renderer makes for one, and frames with every post effect on, with
 * particles or with views that keep a history of their own.
 */
async function everything(limits: FakeGlOptions, full: SceneContent['materials'], particles = true): Promise<{ fake: FakeGl; reports: string[]; scene: GlRenderScene; caps: unknown }> {
  const { fake, engine, reports } = await start(limits);
  engine.post.taa = engine.post.depthOfField = engine.post.autoExposure = true;
  engine.post.bloom = 0.1;
  const environment = await engine.createEnvironment({ width: 8, height: 4, data: new Float32Array(8 * 4 * 3).fill(0.5) }, { size: 32 });
  const content: SceneInput = {
    meshes: [panel, bear, morphed, impostorQuad('far', [0, 0, 0], 1, 3)], textures: [...textures, { name: 'mirror', usage: 'color', target: { width: 32, height: 32 } }],
    materials: [
      { name: 'leaf', alphaMode: 'mask', colorTexture: 0 }, { name: 'veil', alphaMode: 'blend', alpha: 0.5, colorTexture: 0, volumeFade: true },
      { name: 'waves', hook: 'wave', hookParams: { k: 1 }, hookTextures: { height: 0, tint: 0 } },
      { name: 'far', alphaMode: 'mask', alphaCutoff: 0.5, colorTexture: 0, ormTexture: 2, impostor: { grid: 8, kind: 'hemisphere' } }, ...full!,
    ],
    statics: [{ mesh: 0 }, { mesh: 0, materials: [1] }, { mesh: 0, materials: [2] }, { mesh: 2 }, { mesh: 3 }],
    lights: [sun, { kind: 'point', position: [0, 2, 0], intensity: 1, range: 10 }],
  };
  const options: SceneOptions = {
    environment, hooks: HOOKS, irradianceGrid: IRRADIANCE, volumes: [volume(true)], ...(particles ? { particles: [smoke] } : {}), lines: true, fog: { color: [0.5, 0.5, 0.5], density: 0.01 },
  };
  const scene = await engine.createScene(content, options);
  await createWaters(scene, [{ bounds: [-9, -9, 9, 9] }]);
  for (let i = 0; i < full!.length; i++) scene.add(1, { materials: [4 + i] });
  if (particles) scene.addEmitter('smoke', { position: [0, 0, 0] });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  for (let t = 0; t < 4; t++) {
    engine.frame(scene, camera, t * 16);
    await new Promise(r => setTimeout(r, 5));
  }
  if (!particles) {
    const views = await engine.prepareViews(scene, [{ camera, destination: 0, temporalScale: 0.75 }, { camera, temporalScale: 1 }]);
    for (let t = 4; t < 8; t++) engine.frameViews(scene, views, t * 16);
    assert.ok(views.temporal(0)!.historyFrames > 0);
    views.release();
  }
  const internal = scene.internal as unknown as GlRenderScene;
  const result = { fake, reports, scene: internal, caps: { grid: scene.irradianceGridCaps?.supported, glass: scene.volumeCaps?.glass, fade: scene.volumeCaps?.fade, taa: engine.caps.taa } };
  assert.equal(engine.stats.gpuErrors, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  return result;
}

test('webgl2 limits: at 13 every program of a scene with every feature fits, the volumetric glass off only where the fitted glass leaves it no room', async () => {
  const glass = { name: 'glass', roughness: 0.2, glass: { transmission: 1, thickness: 0.4 } };
  const plain = await everything({ maxTextureImageUnits: 13 }, [glass]);
  assert.deepEqual(plain.reports, []);
  assert.deepEqual(plain.caps, { grid: true, glass: true, fade: true, taa: true });
  const full = await everything({ maxTextureImageUnits: 13 }, [glass, FULL]);
  assert.equal(full.reports.length, 1);
  assert.match(full.reports[0], /^createScene: .* so it draws material 5 \(full\) without clearcoat\.normalTexture, /);
  assert.deepEqual(full.caps, { grid: true, glass: false, fade: true, taa: true }, 'its own maps go before the volumetric glass\'s textures come');
  for (const { fake } of [plain, full]) {
    const built = programs(fake), text = fake.named('shaderSource').map(c => c[2]).join('\n');
    // The scene did ask for them all: glass, the volumes in it and on their own, the grid, a hook, an impostor, particles, the
    // post effects with last frame's tables, and the water that reads the depth.
    for (const name of ['opaqueColor', 'volumeCoverage', 'density', 'irradianceGrid', 'tint', 'v_impPoint', 'morphDeltas', 'spriteTex', 'velocityTex', 'prevBlocks', 'cocTex', 'exposureState', 'opaqueDepth']) {
      assert.match(text, new RegExp(`(uniform|in) [^;]*\\b${name}\\b`), name);
    }
    for (const p of built) assert.ok(p.fragment <= 13 && p.vertex <= 16 && p.fragment + p.vertex <= 32, `${p.fragment} + ${p.vertex}: ${p.text.slice(0, 200)}`);
    assert.ok(largestUnit(fake) < 32);
  }
});

test('webgl2 limits: at 13 with no more vertex units and units in all than such a scene needs, every unit its passes bind exists', async () => {
  const glass = { name: 'glass', roughness: 0.2, glass: { transmission: 1, thickness: 0.4 } };
  const { fake, reports, caps } = await everything(
    { maxTextureImageUnits: 13, maxVertexTextureImageUnits: 9, maxCombinedTextureImageUnits: START_UNITS }, [glass, FULL], false);
  assert.equal(reports.length, 1, 'the fitted glass');
  assert.deepEqual(caps, { grid: false, glass: false, fade: false, taa: true }, 'the readers whose units are above START_UNITS');
  const built = programs(fake);
  assert.equal(Math.max(...built.map(p => p.vertex)), 9, 'last frame\'s tables with the morph ones, or a hook\'s textures');
  for (const p of built) assert.ok(p.fragment <= 13 && p.fragment + p.vertex <= START_UNITS, `${p.fragment} + ${p.vertex}: ${p.text.slice(0, 200)}`);
  assert.ok(largestUnit(fake) < START_UNITS, `unit ${largestUnit(fake)}`);
  // The sampler uniforms, by the programs that were given a unit: 'uniform1i' takes them all, and no other integer here is larger.
  assert.ok(Math.max(...fake.named('uniform1i').map(c => c[2] as number)) < START_UNITS);
});

test('webgl2 limits: from 16 units on nothing is fitted, reported or loaded, and the programs are the ones of any other context', async () => {
  const sources = (fake: FakeGl): unknown[] => fake.named('shaderSource').map(c => c[2]);
  const mine = [{ ...FULL, clearcoat: undefined }];
  const [at16, at32] = [await everything({}, mine), await everything({ maxTextureImageUnits: 32, maxVertexTextureImageUnits: 32, maxCombinedTextureImageUnits: 96 }, mine)];
  assert.equal(at16.reports.length, 0);
  assert.equal(Math.max(...programs(at16.fake).map(p => p.fragment)), FRAGMENT_SAMPLERS, 'the fullest program is drawn whole');
  // The volumetric glass counts the context's own limit, and has room at 32: the rest is the same text in the same order.
  const without = (all: unknown[]): unknown[] => all.filter(t => !(t as string).includes('#define GLASS'));
  assert.deepEqual(without(sources(at16.fake)), without(sources(at32.fake)));
  const { fake, engine } = await start({});
  const gets = fake.gl.getParameter.bind(fake.gl);
  const scene = await engine.createScene({ meshes: [panel], materials: [{}], statics: [{ mesh: 0 }] });
  const asked: number[] = [];
  (fake.gl as unknown as { getParameter(p: number): unknown }).getParameter = p => { asked.push(p); return gets(p); };
  engine.frame(scene, engine.createCamera(), 0);
  engine.frame(scene, engine.createCamera(), 16);
  assert.deepEqual(asked, [], 'no frame asks for a limit');
  engine.destroy();
});

test('webgl2 limits: a material that cannot fit fails by name with what it needs and what there is', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `t${i}`);
  const hook: HookDesc = {
    name: 'many', textures: names, wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = ${names.map(n => `textureSample(${n}, hookSampler, s.uv).rgb`).join(' + ')}; return o; }`,
  };
  const { fake, engine, reports } = await start({ maxTextureImageUnits: 13 });
  const content = (material: object): SceneContent => ({ meshes: [panel], textures, materials: [{ name: 'ok' }, { name: 'greedy', hook: 'many', ...material }] });
  await assert.rejects(engine.createScene(content({ colorTexture: 0, normalTexture: 1 }), { hooks: [hook] }),
    /^EngineError: material 1 \(greedy\) with the textures of its hook 'many', even without the maps it can do without, needs 15 fragment texture units, and this WebGL 2 context has 13$/);
  assert.deepEqual(reports, [], 'no report for a scene that is not built');
  // Fewer of them fit once its own maps have given way.
  const five = { ...hook, name: 'five', textures: names.slice(0, 5), wgsl: hook.wgsl.replace(/ \+ textureSample\(t[567].*?\.rgb/g, '') };
  const scene = await engine.createScene(content({ hook: 'five', colorTexture: 0, normalTexture: 1, ormTexture: 2 }), { hooks: [five] });
  assert.equal(reports.length, 1);
  assert.match(reports[0], /material 1 \(greedy\) without normalTexture$/);
  assert.equal(Math.max(...programs(fake).map(p => p.fragment)), 13);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 limits: a context below what the start needs is refused with every limit that is short', async () => {
  const refused = (limits: FakeGlOptions): Promise<unknown> => start(limits).then(() => assert.fail('started'), (e: unknown) => String(e));
  assert.match(String(await refused({ maxTextureImageUnits: 5, maxVertexTextureImageUnits: 3, maxCombinedTextureImageUnits: 8, maxUniformBlockSize: 1024 })),
    /MAX_TEXTURE_IMAGE_UNITS is 5 and must be at least 6; MAX_VERTEX_TEXTURE_IMAGE_UNITS is 3 and must be at least 4; MAX_COMBINED_TEXTURE_IMAGE_UNITS is 8 and must be at least 27; MAX_UNIFORM_BLOCK_SIZE is 1024 and must be at least \d+/);
  const one = String(await refused({ maxTextureImageUnits: 13, maxVertexTextureImageUnits: 0 }));
  assert.match(one, /MAX_VERTEX_TEXTURE_IMAGE_UNITS is 0 and must be at least 4/);
  assert.doesNotMatch(one, /MAX_TEXTURE_IMAGE_UNITS|COMBINED|UNIFORM/);
});

test('webgl2 limits: morph targets, hooks and particles that need more vertex units or units in all are refused by name; volumes and the grid leave their readers out', async () => {
  const low = await start({ maxVertexTextureImageUnits: 5, maxCombinedTextureImageUnits: PARTICLE_UNITS - 1 });
  const { engine } = low;
  await assert.rejects(engine.createScene({ meshes: [panel, morphed], materials: [{}] }), /mesh 1 \(morphed\) with morph targets needs 6 vertex texture units, and this WebGL 2 context has 5/);
  await assert.rejects(engine.createScene({ meshes: [panel], materials: [{ name: 'waves', hook: 'wave' }] }, { hooks: HOOKS }),
    /material 0 \(waves\) with its hook 'wave' needs 7 vertex texture units, and this WebGL 2 context has 5/);
  await assert.rejects(engine.createScene({ meshes: [panel], materials: [{}] }, { particles: [smoke] }), /SceneOptions\.particles needs 31 combined texture units, and this WebGL 2 context has 30/);
  const scene = await engine.createScene({ meshes: [panel], materials: [{ alphaMode: 'blend', volumeFade: true }, { glass: { transmission: 1 } }] }, { volumes: [volume(true)], irradianceGrid: IRRADIANCE });
  assert.deepEqual([scene.volumeCaps?.glass, scene.volumeCaps?.fade, scene.irradianceGridCaps?.supported], [false, false, false]);
  engine.destroy();
  const units = await start({ maxCombinedTextureImageUnits: START_UNITS });
  await assert.rejects(units.engine.createScene({ meshes: [panel], materials: [{ name: 'm', hook: 'five' }] },
    { hooks: [{ name: 'five', textures: ['t0', 't1', 't2', 't3', 't4'], wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' }] }),
    new RegExp(`material 0 \\(m\\) with its hook 'five' needs ${UNIT_HOOK_TEXTURES + 5} combined texture units, and this WebGL 2 context has ${START_UNITS}`));
  units.engine.destroy();
});

test('webgl2 limits: temporal antialiasing needs last frame\'s tables in the vertex stage: below them it is off with one report, and a kind that does not fit leaves its scene drawn', async () => {
  const hook = [...registerGlHooks(createHookRegistry(), HOOKS).values()][0];
  const layout = 'layout(location = 0) in vec4 a_position;';
  for (const kind of [0, MOVER_SKINNED, MOVER_STRETCH, MOVER_MORPH, MOVER_MORPH | MOVER_STRETCH | MOVER_SKINNED]) {
    const text = taaMoversVertexGlsl(kind, layout);
    assert.equal(count(text), moverSamplers(kind, null), `kind ${kind}`);
    if (!(kind & MOVER_MORPH)) assert.equal(count(hookMoversGlsl(text, hook, TAA_MOVERS_MAIN_ANCHOR, TAA_MOVERS_HOOK_ANCHOR)), moverSamplers(kind, hook), `kind ${kind} hooked`);
  }
  const content: SceneContent = { meshes: [panel, morphed], materials: [{}], statics: [{ mesh: 0 }, { mesh: 1 }] };
  const off = await start({ maxVertexTextureImageUnits: 5 });
  assert.equal(off.engine.caps.taa, false);
  off.engine.post.taa = true;
  const plain = await off.engine.createScene({ ...content, meshes: [panel], statics: [{ mesh: 0 }] });
  for (let t = 0; t < 3; t++) off.engine.frame(plain, off.engine.createCamera(), t * 16);
  assert.equal(off.reports.length, 1);
  assert.match(off.reports[0], /temporal antialiasing needs 6 vertex texture units/);
  off.engine.destroy();
  const on = await start({ maxVertexTextureImageUnits: 8 });
  assert.equal(on.engine.caps.taa, true);
  on.engine.post.taa = true;
  const scene = await on.engine.createScene(content);
  for (let t = 0; t < 3; t++) on.engine.frame(scene, on.engine.createCamera(), t * 16);
  assert.equal(on.reports.length, 2, 'its two morph kinds, static and skinned');
  for (const r of on.reports) assert.match(r, /taa movers (static|skinned) morph: needs 9 vertex texture units, and this WebGL 2 context has 8/);
  for (const p of programs(on.fake)) assert.ok(p.vertex <= 8);
  assert.equal(on.engine.stats.gpuErrors, 0);
  on.engine.destroy();
  assert.deepEqual(on.fake.misuse, []);
});

test('webgl2 limits: a material an edit adds gives up maps as the build\'s do, beside what the scene draws with, in one report', async () => {
  const { fake, engine, reports } = await start({ maxTextureImageUnits: 9 });
  const maps = { colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3, clearcoat: { strength: 1, normalTexture: 1 } };
  const scene = await engine.createScene({ meshes: [panel], textures, materials: [{ name: 'first', ...maps }], statics: [{ mesh: 0 }] }, { editable: true, irradianceGrid: IRRADIANCE });
  assert.equal(scene.irradianceGridCaps?.supported, false, 'the fitted material fills the stage');
  assert.deepEqual(reports.splice(0).map(r => r.split(' draws ')[1]), ['material 0 (first) without clearcoat.normalTexture, normalTexture']);
  const add = async (name: string, more: object = {}): Promise<void> => {
    const edit = scene.edit();
    edit.addMaterials([{ name, ...maps, ...more }]);
    const done = edit.commit();
    for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
      await new Promise(r => setImmediate(r));
      engine.frame(scene, engine.createCamera(), k * 16);
    }
    await done;
  };
  await add('second');
  assert.equal(reports.length, 1);
  assert.match(reports[0], /^scene edit: .* draws material 1 \(second\) without clearcoat\.normalTexture, normalTexture$/);
  for (const p of programs(fake)) assert.ok(p.fragment <= 9);
  scene.destroy();
  // A scene that draws the grid keeps its place for it.
  reports.length = 0;
  const grid = await engine.createScene({ meshes: [panel], textures, materials: [{ name: 'plain', clearcoat: { strength: 1 } }], statics: [{ mesh: 0 }] }, { editable: true, irradianceGrid: IRRADIANCE });
  assert.equal(grid.irradianceGridCaps?.supported, true);
  const edit = grid.edit();
  edit.addMaterials([{ name: 'third', ...maps }]);
  await edit.commit();
  assert.match(reports.join(), /material 1 \(third\) without clearcoat\.normalTexture, normalTexture, ormTexture$/);
  for (const p of programs(fake)) assert.ok(p.fragment <= 9);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 limits: the counted samplers are the ones a program declares, with maps, coat, volumes, grid and hook textures', () => {
  const hook = [...registerGlHooks(createHookRegistry(), HOOKS).values()][0] as HookDef;
  const spec = SPECULAR_BOTH_MAPS << FEATURE_SPECULAR_SHIFT, glass = FEATURE_GLASS | FEATURE_TRANSMISSION_MAP | FEATURE_THICKNESS_MAP;
  for (const custom of [false, true]) {
    for (const word of [0, UNLIT, TEX_ALL, TEX_ALL | spec, TEX_ALL | spec | FEATURE_CLEARCOAT_ALL, TEX_ALL | spec | glass, TEX_ALL | spec | glass | FEATURE_CLEARCOAT_ALL, TEX_ALL | FEATURE_VOLUME_FADE]) {
      for (const mode of [0, GL_VOLUME_GLASS, GL_VOLUME_FADE]) {
        const o = optionsOf(word, 0, ALPHA_OPAQUE, custom, mode), where = `word ${word}, custom ${custom}, mode ${mode}`;
        let text = forwardFragmentGlsl(o);
        if (o.glass && o.clearcoat) text = coatGlassGlsl(text);
        if (o.volumeGlass || o.volumeFade) text = volumeForwardGlsl(text, o.volumeGlass === true, false);
        assert.equal(count(text), forwardFragmentSamplers(o), where);
        if (o.glass || o.unlit) continue;
        assert.equal(count(irradianceGridGlsl(text)), forwardFragmentSamplers(o) + 1, `${where}, the grid`);
        assert.equal(count(hookForwardGlsl(forwardVertexGlsl(o, ''), text, hook).fragment), forwardFragmentSamplers(o) + 2, `${where}, a hook`);
      }
    }
  }
  const o = optionsOf(0, 0, ALPHA_OPAQUE);
  assert.equal(count(hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), hook).vertex), START_VERTEX_SAMPLERS + 3, 'the material table and two textures');
  // The shadow pass draws the hook with the same tables or fewer.
  assert.ok(count(hookDepthGlsl(shadowDepthVertexGlsl({ skinned: false, stretch: false, mask: true, morph: false }, ''), '', hook).vertex) <= START_VERTEX_SAMPLERS + 3);
});

for (const [field, material, combined] of [['occlusion', { occlusion: { texture: 2 } }, 30], ['bump', { bump: { texture: 2, factor: 0.02 } }, 31]] as const) {
  test(`webgl2 limits: the ${field} map has a unit of its own, and a context without it draws the material without the map`, async () => {
    const content = (): SceneContent => ({ meshes: [panel], textures, materials: [{ name: 'mapped', colorTexture: 0, ...material }], statics: [{ mesh: 0 }], lights: [sun] });
    const short = await start({ maxCombinedTextureImageUnits: 28 });
    await short.engine.createScene(content());
    assert.deepEqual(short.reports, [`createScene: this WebGL 2 context has 28 texture units in all, so it draws material 0 (mapped) without ${field}`]);
    assert.ok(largestUnit(short.fake) < 28);
    // An edit that brings one gives it up too.
    short.reports.length = 0;
    const scene = await short.engine.createScene({ ...content(), materials: [{ name: 'plain' }] }, { editable: true });
    const edit = scene.edit();
    const added = edit.addMaterials([{ name: 'late', colorTexture: 0, ...material }]);
    edit.addStatics([{ mesh: edit.addMeshes([buildMesh({ name: 'more', positions: corners, uvs, indices, material: added })]) }]);
    await edit.commit();
    assert.deepEqual(short.reports, [`scene edit: this WebGL 2 context has 28 texture units in all, so it draws material 1 (late) without ${field}`]);
    assert.ok(largestUnit(short.fake) < 28);
    short.engine.destroy();
    assert.deepEqual(short.fake.misuse, []);
    const enough = await start({ maxCombinedTextureImageUnits: combined });
    await enough.engine.createScene(content());
    assert.deepEqual(enough.reports, []);
    enough.engine.destroy();
  });
}

/**
 * Every map an opaque material can have: 6 tables a lit program always reads, colour, normal, ORM and emissive maps,
 * two specular maps, the coat's three, and the occlusion and height maps of their own: 6 + 4 + 2 + 3 + 2 = 17.
 */
const EVERY = {
  ...FULL, name: 'every', glass: undefined, occlusion: { texture: 2 }, bump: { texture: 2, factor: 0.02 },
} as const;
const TAKEN = [
  'occlusion', 'bump', 'clearcoat.normalTexture', 'clearcoat.roughnessTexture', 'specular.colorTexture', 'specular.strengthTexture',
  'clearcoat', 'normalTexture', 'ormTexture',
];

// Units in a fragment stage, and how many of TAKEN have to go: one sampler each, from 17.
for (const [units, gone] of [[16, 1], [15, 2], [13, 4], [9, 8], [8, 9]] as const) {
  test(`webgl2 limits: at ${units} units every map of a material gives way in order, the occlusion map first`, async () => {
    const { fake, engine, reports } = await start({ maxTextureImageUnits: units });
    const scene = await engine.createScene({ meshes: [panel], textures, materials: [EVERY], statics: [{ mesh: 0 }], lights: [sun] });
    engine.frame(scene, engine.createCamera(), 0);
    assert.deepEqual(reports, [`createScene: this WebGL 2 context samples at most ${units} textures in a fragment stage, so it draws `
      + `material 0 (every) without ${TAKEN.slice(0, gone).join(', ')}`]);
    assert.equal(Math.max(...programs(fake).map(p => p.fragment)), units, 'filled, not overfilled');
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  });
}

test('webgl2 limits: at 9 units a normal map stays beside two maps of its own, which go instead', async () => {
  const { engine, reports } = await start({ maxTextureImageUnits: 9 });
  await engine.createScene({ meshes: [panel], textures, statics: [{ mesh: 0 }],
    materials: [{ name: 'two', colorTexture: 0, normalTexture: 1, occlusion: { texture: 2 }, bump: { texture: 2, factor: 0.02 } }] });
  assert.match(reports.join(), /draws material 0 \(two\) without occlusion$/);
  engine.destroy();
});

test('webgl2 limits: on 16 units a material an edit adds gives up its occlusion map, and a volumetric fade takes none', async () => {
  const { fake, engine, reports } = await start({});
  const scene = await engine.createScene({ meshes: [panel], textures, materials: [{ name: 'plain' }], statics: [{ mesh: 0 }] }, { editable: true });
  const edit = scene.edit();
  edit.addMaterials([EVERY]);
  await edit.commit();
  assert.deepEqual(reports, ['scene edit: this WebGL 2 context samples at most 16 textures in a fragment stage, so it draws material 1 (every) without occlusion']);
  for (const p of programs(fake)) assert.ok(p.fragment <= 16);
  // A volumetric fade reads two textures more. No map is given up for them: the fade turns off instead.
  reports.length = 0;
  const faded = await engine.createScene({ meshes: [panel], textures, materials: [{ ...EVERY, name: 'faded', alphaMode: 'blend', volumeFade: true }] },
    { volumes: [volume(false)] });
  assert.match(reports.join(), /draws material 0 \(faded\) without occlusion$/);
  assert.equal(faded.volumeCaps?.fade, false);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 limits: the requirements page lists the maps in the order the engine takes them', () => {
  const page = readFileSync(new URL('../../docs/start/requirements.md', import.meta.url), 'utf8');
  const list = page.slice(page.indexOf('### Texture units on WebGL 2')).split('\n').filter(line => /^\d+\. /.test(line));
  const named = list.slice(0, 9).join('\n').match(/`[^`]+`/g)!.map(name => name.slice(1, -1)).filter(name => name !== 'roughness');
  assert.deepEqual(named, GIVE_WAY.map(([field]) => field.split(' ')[0]));
});

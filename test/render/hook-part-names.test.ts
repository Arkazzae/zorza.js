// A hook's helper named like a declaration of an optional part of the engine's shaders (fog, a cutoff's fade, decals,
// ...) is refused by name at load, on both backends, whether the scene has the part or not. The list of those names
// (hook-engine-names.ts HOOK_PART_NAMES) lacks none a part declares, so a hook that loads keeps loading when its scene
// or its material gets one more part, instead of ending in a shader that declares a name twice.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import * as forward from '../../shaders/forward.wgsl.ts';
import * as shadow from '../../shaders/shadow.wgsl.ts';
import velocityDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { HOOK_ENGINE_NAMES, HOOK_PART_NAMES } from '../../src/render/hook-engine-names.ts';
import { checkHookDesc } from '../../src/render/hooks.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const NAMES = [
  'fogFactor', 'orderedDither', 'volumeFade', 'lampArea', 'decalData', 'roomSample', 'materialSample', 'roomData', 'roomProbes', 'prev', 'pixelOf',
  'moved', 'placeUv', 'coatLayer', 'refractedColor',
];
const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
const content: SceneContent = { meshes: [quad], materials: [{ name: 'm', hook: 'mine' }], statics: [{ mesh: 0, position: [0, 0, 0] }] };
const options = (name: string): SceneOptions => ({
  hooks: [{ name: 'mine', wgsl: `fn ${name}(x: f32) -> f32 { return x; }\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * ${name}(1.0); return o; }` }],
}) as SceneOptions;
const refused = (name: string): RegExp => new RegExp(`hook mine: 1:\\d+: '${name}' is a name of the engine's shaders; rename it`);

test('webgpu: a helper with a name of an optional part is refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, {});
    for (const name of NAMES) await assert.rejects(engine.createScene(content, options(name)), refused(name));
    (await engine.createScene(content, options('mineOwn'))).destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: a helper with a name of an optional part is refused by name', async () => {
  const fake = createFakeGl();
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  for (const name of NAMES) await assert.rejects(engine.createScene(content, options(name)), refused(name));
  (await engine.createScene(content, options('mineOwn'))).destroy();
  engine.destroy();
});

await Promise.all([forward.loadGlassText(), forward.loadCoatText(), forward.loadImpostorText()]);

const known = new Set([...HOOK_ENGINE_NAMES, ...HOOK_PART_NAMES]);

/** What `wgsl` declares outside every brace. */
function moduleScopeNames(wgsl: string): string[] {
  let outside = '', depth = 0;
  for (const c of wgsl.replace(/\/\/[^\n]*/g, '')) {
    if (c === '}') depth--;
    if (depth === 0) outside += c;
    if (c === '{') depth++;
  }
  return [...outside.matchAll(/\b(?:fn|struct|const|override|alias|var(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/g)].map((m) => m[1]);
}

test('the list has every name an optional part of the forward module declares', () => {
  const parts = Object.entries(forward).filter(([k, v]) => k.startsWith('MODULE_') && typeof v === 'number') as [string, number][];
  assert.ok(parts.length >= 15, `${parts.length} parts`);
  for (const [part, feature] of parts) {
    const names = moduleScopeNames(forward.forwardModuleWgsl(feature));
    assert.ok(names.includes('shadeSurface'), part);
    assert.deepEqual(names.filter((n) => !known.has(n)), [], part);
  }
});

test('and every name of the shadow and motion passes a vertex hook is drawn in', () => {
  const texts = Object.entries(shadow).filter(([k, v]) => k.startsWith('shadowDepth') && typeof v === 'string') as [string, string][];
  assert.ok(texts.length >= 4, `${texts.length} shadow texts`);
  for (const [name, wgsl] of [...texts, ['velocity', velocityDrawWgsl] as const]) {
    assert.deepEqual(moduleScopeNames(wgsl).filter((n) => !known.has(n)), [], name);
  }
});

test('a texture of a hook may not take one of them either', () => {
  const wgsl = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.roughness = 0.5; return o; }';
  checkHookDesc({ name: 'mine', textures: ['puddles'], wgsl }, new Set(HOOK_ENGINE_NAMES));
  assert.throws(() => checkHookDesc({ name: 'mine', textures: ['clearcoatTex'], wgsl }, new Set(HOOK_ENGINE_NAMES)),
    /hook mine: texture name clearcoatTex is a name of the engine's shaders; rename it/);
});

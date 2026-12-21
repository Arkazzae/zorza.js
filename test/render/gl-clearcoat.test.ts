// KHR_materials_clearcoat on WebGL 2 (shaders/gl/forward.glsl.ts CLEARCOAT): a coated word's program, the coat's light
// beside the material's in both light loops and its layer over each lit return, the sampler count with its maps, their
// units (the first two the glass maps'; over glass the hook textures'), the material group binding them, and a light hook on
// a coated material whose coat still takes the light's shadow. On a GPU (Apple M5, Chrome)
// examples/clearcoat-check?backend=webgl2 holds the coat to the uncoated material and the coat's own cases.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { forwardFragmentGlsl, loadForwardText, forwardFragmentSamplers, forwardVertexGlsl, UNIT_CLEARCOAT, UNIT_CLEARCOAT_NORMAL, UNIT_CLEARCOAT_ROUGHNESS, UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward.glsl.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { forwardKey, optionsOf, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { checkHookDesc } from '../../src/render/hooks.ts';
import {
  FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_ALL, FEATURE_CLEARCOAT_NORMAL_MAP, FEATURE_FOG,
  FEATURE_SPECULAR_SHIFT, SPECULAR_BOTH_MAPS, TEX_ALL, UNLIT,
} from '../../src/render/materials.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { preprocess, samplersOf } from './glsl-text.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const COAT_WORDS = [
  FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_ALL, TEX_ALL | FEATURE_CLEARCOAT_ALL, TEX_ALL | FEATURE_CLEARCOAT_ALL | (SPECULAR_BOTH_MAPS << FEATURE_SPECULAR_SHIFT),
  FEATURE_CLEARCOAT | FEATURE_CLEARCOAT_NORMAL_MAP | FEATURE_FOG,
];

test('webgl2 coat: its own program, the coat\'s light in both loops, its layer over every lit return, its maps declared', () => {
  assert.equal(unsupportedFeatures(TEX_ALL | FEATURE_CLEARCOAT_ALL), null);
  const keys = new Set<number>();
  for (const word of COAT_WORDS) {
    for (const custom of [false, true]) {
      const o = optionsOf(word, 0, 0, custom);
      const where = `word ${word}, custom ${custom}`;
      assert.ok(o.clearcoat === true, where);
      const lines = preprocess(forwardFragmentGlsl(o)), text = lines.join('\n');
      assert.equal(text.split('coatDirect += coatSpecular(s.coatN, V, L, coatNoV, coatA, s.footprint) * radiance;').length - 1, 2, where);
      assert.ok(!text.includes('return direct + s.emissive;') && text.includes('vec3 coatLayer(Surface s, float NoV, vec3 under, vec3 coat)'), `${where}: every lit return passes through the layer`);
      assert.equal(forwardFragmentSamplers(o), samplersOf(lines).length, `${where}: the sampler count`);
      assert.ok(forwardFragmentSamplers(o) <= 16, where);
      keys.add(forwardKey(o));
    }
  }
  assert.equal(keys.size, COAT_WORDS.length * 2, 'each coat choice a program of its own');
  // Each map its own define; an unlit word never takes the coat (materials.ts clearcoatFeatures leaves it out).
  const all = forwardFragmentGlsl(optionsOf(FEATURE_CLEARCOAT_ALL, 0, 0));
  for (const d of ['CLEARCOAT', 'MAP_CLEARCOAT', 'MAP_CLEARCOAT_ROUGHNESS', 'MAP_CLEARCOAT_NORMAL']) assert.ok(all.includes(`#define ${d}\n`), d);
  assert.equal(optionsOf(UNLIT | FEATURE_CLEARCOAT_ALL, 0, 0).clearcoat, false);
  // Without a coat the text keeps its numbers: the layer is what lies under it.
  const plain = preprocess(forwardFragmentGlsl(optionsOf(TEX_ALL, 0, 0))).join('\n');
  assert.ok(!plain.includes('float coatSpecular(') && !plain.includes('vec3 coatLayer('));
  assert.ok(forwardFragmentGlsl(optionsOf(TEX_ALL, 0, 0)).includes('#define COAT_LAYER(under, coat) (under)'));
  assert.ok(forwardKey(optionsOf(FEATURE_CLEARCOAT_ALL, 0, 0)) < 2 ** 32, 'below the hook\'s bits (programKey)');
});

test('webgl2 coat under a light hook: the radiance takes its shadow again before the coat\'s line', () => {
  const lit = { id: 1, ...checkHookDesc({ name: 'lit', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }' }, new Set(HOOK_ENGINE_NAMES)) };
  const o = optionsOf(TEX_ALL | FEATURE_CLEARCOAT_ALL, 0, 0);
  const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), forwardFragmentGlsl(o), lit);
  const after = 'LIGHT_BRDF(L, NoL)));\n    radiance *= hookShadow;\n#ifdef CLEARCOAT\n    coatDirect += coatSpecular(';
  assert.equal(fragment.split(after).length - 1, 2);
});

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3], material: 0 });

test('webgl2 coat: a scene draws it with its maps at their units, over glass at the hook textures\' units', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const pixels = (r: number, g: number, b: number): Uint8Array => Uint8Array.from({ length: 16 }, (_, k) => [r, g, b, 255][k % 4]);
  const coated: MaterialDesc = { name: 'coated', clearcoat: { strength: 1, roughness: 0.2, strengthTexture: 0, roughnessTexture: 1, normalTexture: 2 } };
  const content: SceneContent = {
    meshes: [panel],
    textures: [
      { name: 'strength', usage: 'orm', image: { width: 2, height: 2, data: pixels(255, 0, 0) } },
      { name: 'rough', usage: 'orm', image: { width: 2, height: 2, data: pixels(0, 128, 0) } },
      { name: 'bumps', usage: 'normal', image: { width: 2, height: 2, data: pixels(128, 128, 0) } },
    ],
    materials: [coated],
    statics: [{ mesh: 0, position: [0, 0, 0] }],
    lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
  } as unknown as SceneContent;
  const scene = await engine.createScene(content);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  let unit = -1;
  const bound = new Set<number>();
  for (const c of fake.calls) {
    if (c[0] === 'activeTexture') unit = (c[1] as number) - fake.gl.TEXTURE0;
    if (c[0] === 'bindTexture' && c[2] !== null) bound.add(unit);
  }
  for (const u of [UNIT_CLEARCOAT, UNIT_CLEARCOAT_ROUGHNESS, UNIT_CLEARCOAT_NORMAL]) assert.ok(bound.has(u), `unit ${u}`);
  assert.equal(engine.stats.lateCompiles, 0);
  scene.destroy();
  // Over glass, which takes no hook, the coat's maps go to the hook textures' units (shaders/gl/coat-glass.glsl.ts).
  const glassy = await engine.createScene({ ...content, materials: [{ ...coated, glass: { transmission: 1 } }] } as unknown as SceneContent);
  fake.calls.length = 0;
  engine.frame(glassy, camera, 16);
  bound.clear();
  for (const c of fake.calls) {
    if (c[0] === 'activeTexture') unit = (c[1] as number) - fake.gl.TEXTURE0;
    if (c[0] === 'bindTexture' && c[2] !== null) bound.add(unit);
  }
  for (const u of [UNIT_HOOK_TEXTURES, UNIT_HOOK_TEXTURES + 1, UNIT_HOOK_TEXTURES + 2]) assert.ok(bound.has(u), `unit ${u}`);
  assert.equal(engine.stats.lateCompiles, 0);
  glassy.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

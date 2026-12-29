// KHR_materials_sheen in the renderer's tables and texts: a black colour is the material without it, the second feature
// word and the lobe block, the refused combinations, the fit to a stage's textures and the composed shader texts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import {
  FEATURE_FOG, buildResolvedMaterialTables, optional, materialFeatures, materialFeatures2,
} from '../../src/render/materials.ts';
import { LOBES, LOBE_SHARED_SHEEN, fitLobes, lobeSamplers } from '../../src/render/lobes.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { FEATURE_LOBES, LOBE_MAP_SHIFT, ML_SHEEN, MLP_LINEAR, MLP_OFFSET, REGION_LOBES, REGION_LOBES_PLACEMENT } from '../../src/render/lobe-layout.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { MODULE_CLEARCOAT, MODULE_EXTENDED, MODULE_FOG, MODULE_SPECULAR, forwardModuleWgsl, loadCoatText } from '../../shaders/forward.wgsl.ts';
import { MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_MORPH, MODULE_PLACED, MODULE_SECONDARY_UV, MODULE_STRETCH } from '../../shaders/forward.wgsl.ts';
import { irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { volumeFadeWgsl } from '../../shaders/volume-glass.wgsl.ts';
import { volumeForwardGlsl } from '../../shaders/gl/volume-glass.glsl.ts';
import { directWgsl } from '../../src/render/forward-direct-text.ts';
import { forwardLobesWgsl } from '../../shaders/lobes.wgsl.ts';
import { forwardLobesGlsl } from '../../shaders/gl/lobes.glsl.ts';
import { forwardFragmentGlsl, loadForwardText } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import '../support/material-options.ts';

optional.m = LOBES;
await loadCoatText();
await loadForwardText({ glass: false, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const resolve = (m: Partial<MaterialDesc>): ReturnType<typeof resolveMaterial> => resolveMaterial({ name: 'm', ...m } as MaterialDesc, 0);
const SHEEN = { color: [0.8, 0.4, 0.2], roughness: 0.5 } as const;

test('a black or absent sheen colour, and an unlit material, leave both feature words as without sheen', () => {
  const plain = materialFeatures(resolve({}));
  for (const sheen of [{}, { color: [0, 0, 0] as const, roughness: 1, colorTexture: 0 }]) {
    const m = resolve({ sheen });
    assert.equal(materialFeatures2(m), 0);
    assert.equal(materialFeatures(m), plain);
    assert.deepEqual(buildResolvedMaterialTables([m], 1, null, false).data, buildResolvedMaterialTables([resolve({})], 1, null, false).data);
  }
  assert.equal(materialFeatures2(resolve({ unlit: true, sheen: SHEEN })), 0);
});

test('the second word names the maps, one texture for colour and roughness is one map', () => {
  assert.equal(materialFeatures2(resolve({ sheen: SHEEN })), FEATURE_LOBES);
  const two = materialFeatures2(resolve({ sheen: { ...SHEEN, colorTexture: 0, roughnessTexture: 1 } }));
  assert.equal(two, FEATURE_LOBES | (3 << LOBE_MAP_SHIFT));
  assert.equal(lobeSamplers(two), 2);
  const one = materialFeatures2(resolve({ sheen: { ...SHEEN, colorTexture: 0, roughnessTexture: 0 } }));
  assert.equal(one, FEATURE_LOBES | (1 << LOBE_MAP_SHIFT) | LOBE_SHARED_SHEEN);
  assert.equal(unsupportedFeatures(materialFeatures(resolve({ sheen: SHEEN })), two), null);
});

test('the lobe blocks hold the colour, the roughness and the textures\' placement', () => {
  const uv = [2, 0, 0, 3, 0.25, 0.5];
  const t = buildResolvedMaterialTables([resolve({}), resolve({ sheen: { color: '#ffffff', roughness: 0.25, colorTexture: 0, uv } })], 1, null, false);
  const n = 2, at = (REGION_LOBES * n + 1) * MATERIAL_FLOATS, place = (REGION_LOBES_PLACEMENT * n + 1) * MATERIAL_FLOATS;
  assert.deepEqual(Array.from(t.data.subarray(at + ML_SHEEN, at + ML_SHEEN + 4)), [1, 1, 1, 0.25]);
  assert.deepEqual(Array.from(t.data.subarray(place + MLP_LINEAR, place + MLP_LINEAR + 4)), uv.slice(0, 4));
  assert.deepEqual(Array.from(t.data.subarray(place + MLP_OFFSET, place + MLP_OFFSET + 2)), uv.slice(4));
  assert.deepEqual(Array.from(t.features2Of), [0, FEATURE_LOBES | (1 << LOBE_MAP_SHIFT)]);
});

test('what sheen cannot be combined with, and its bad numbers, are refused by name', () => {
  const build = (m: Partial<MaterialDesc>): unknown => buildResolvedMaterialTables([resolve(m)], 1, null, false);
  assert.throws(() => build({ sheen: SHEEN, glass: { transmission: 1 } }), /material 0 \(m\): sheen cannot be combined with glass/);
  assert.throws(() => build({ sheen: SHEEN, hook: 'wave' }), /sheen cannot be combined with a hook/);
  assert.throws(() => build({ sheen: { color: [2, 0, 0] } }), /sheen\.color must be three numbers in \[0, 1\]/);
  assert.throws(() => build({ sheen: { ...SHEEN, roughness: 1.5 } }), /sheen\.roughness must be a number in \[0, 1\]/);
  assert.throws(() => build({ sheen: { ...SHEEN, colorTexture: 4 } }), /sheen\.colorTexture 4 out of range/);
  assert.throws(() => build({ sheen: { ...SHEEN, intensity: 1 } as never }), /sheen\.intensity is not a field of it/);
});

test('a material over a stage\'s textures loses its sheen roughness map, then its sheen, and says so', (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (s: string) => warnings.push(s));
  const m = resolve({ sheen: { ...SHEEN, colorTexture: 0, roughnessTexture: 1 } });
  const fit = (limit: number): ReturnType<typeof resolve> => fitLobes([m], 2, x => 14 + lobeSamplers(materialFeatures2(x)), limit)[0];
  assert.equal(fit(16), m);
  assert.equal(warnings.length, 0);
  assert.deepEqual([fit(15).sheen!.colorTexture, fit(15).sheen!.roughnessTexture], [0, undefined]);
  assert.match(warnings[0], /material 0 \(m\): drawn without its sheen roughness map, as one shader stage samples at most 15 textures/);
  assert.equal(fit(13).sheen, undefined);
});

test('the lobe texts compose with the other features\' texts on both backends, and declare one sampler per map', () => {
  for (const word2 of [FEATURE_LOBES, FEATURE_LOBES | (3 << LOBE_MAP_SHIFT)]) {
    for (const extra of [0, MODULE_FOG, MODULE_CLEARCOAT, MODULE_EXTENDED]) {
      const wgsl = forwardLobesWgsl(forwardModuleWgsl(MODULE_SPECULAR | extra), word2);
      assert.equal(wgsl.split('direct += brdfLobes(').length - 1, 3);
      assert.equal(wgsl.split('var sheenColorTex').length - 1, word2 === FEATURE_LOBES ? 0 : 1);
    }
    const word = materialFeatures(resolve({ sheen: SHEEN }));
    for (const custom of [false, true]) {
      const o = optionsOf(word, 0, 0, custom, 0, word2);
      const glsl = forwardLobesGlsl(forwardFragmentGlsl(o), word2);
      const declared = [...glsl.matchAll(/^uniform .*sheen\w+Tex;/gm)].length;
      assert.equal(declared, lobeSamplers(word2));
          }
  }
});

test('the edits that come after the lobe text find their anchors in it', () => {
  const word2 = FEATURE_LOBES | (3 << LOBE_MAP_SHIFT);
  for (const extra of [MODULE_PLACED, MODULE_EXTENDED | MODULE_MORPH, MODULE_EXTENDED | MODULE_STRETCH, MODULE_SECONDARY_UV, MODULE_BASE_UV,
    MODULE_FOG | MODULE_ADDITIVE, MODULE_FOG | MODULE_DISPLAY_COLOR]) {
    assert.match(forwardLobesWgsl(forwardModuleWgsl(MODULE_SPECULAR | extra), word2), /direct \+= brdfLobes\(/);
  }
  for (const fog of [false, true]) {
    const text = forwardLobesWgsl(forwardModuleWgsl(MODULE_SPECULAR | (fog ? MODULE_FOG : 0)), word2);
    for (const multiple of [false, true]) assert.match(irradianceGridWgsl(text, multiple ? 'set' : 'grid'), /sheenIndirect\(s, NoV, indirectDiffuse/);
    assert.ok(volumeFadeWgsl(text, fog, false).includes('brdfLobes'));
    assert.ok(directWgsl(text, 'lobes').includes('brdfLobes'));
    const word = materialFeatures(resolve({ sheen: SHEEN, alphaMode: 'blend' }));
    const glsl = forwardLobesGlsl(forwardFragmentGlsl(optionsOf(word | (fog ? FEATURE_FOG : 0), 0, 2, false, 0, word2)), word2);
    for (const multiple of [false, true]) assert.match(irradianceGridGlsl(glsl, multiple ? 'set' : 'grid'), /sheenIndirect\(s, NoV, indirectDiffuse/);
    assert.ok(volumeForwardGlsl(glsl, false, false).includes('brdfLobes'));
  }
});

test('diffuse roughness takes the lobe word with its map, packs its factor and is dropped before sheen', (t) => {
  assert.equal(materialFeatures2(resolve({ diffuseRoughness: {} })), 0);
  assert.equal(materialFeatures2(resolve({ unlit: true, diffuseRoughness: { roughness: 1 } })), 0);
  assert.equal(materialFeatures2(resolve({ diffuseRoughness: { roughness: 0.5 } })), FEATURE_LOBES);
  // Slot 2 of the lobe maps.
  assert.equal(materialFeatures2(resolve({ diffuseRoughness: { roughness: 0.5, texture: 0 } })), FEATURE_LOBES | 4 << 1);
  const table = buildResolvedMaterialTables([resolve({}), resolve({ diffuseRoughness: { roughness: 0.25 } })], 0, null, false);
  assert.ok(table.data.includes(0.25));
  const two = { sheen: { color: [1, 1, 1] as const, colorTexture: 0 }, diffuseRoughness: { roughness: 1, texture: 0, uv: [2, 0, 0, 2, 0, 0] } };
  assert.throws(() => buildResolvedMaterialTables([resolve(two)], 1, null, false), /diffuseRoughness\.uv differs from sheen\.uv/);
  assert.throws(() => buildResolvedMaterialTables([resolve({ diffuseRoughness: { roughness: 2 } })], 0, null, false), /diffuseRoughness\.roughness must be a number in \[0, 1\]/);
  t.mock.method(console, 'warn', () => {});
  const m = resolve({ sheen: { color: [1, 1, 1], colorTexture: 0 }, diffuseRoughness: { roughness: 1, texture: 1 } });
  const [fitted] = fitLobes([m], 2, at => 14 + (at.diffuseRoughness?.texture !== undefined ? 1 : 0) + (at.sheen?.colorTexture !== undefined ? 1 : 0), 15);
  assert.deepEqual([fitted.diffuseRoughness!.roughness, fitted.diffuseRoughness!.texture, fitted.sheen!.colorTexture], [1, undefined, 0]);
});

test('iridescence takes the lobe word with its maps, packs its film and gives up its maps before the whole film', (t) => {
  assert.equal(materialFeatures2(resolve({ iridescence: {} })), 0);
  assert.equal(materialFeatures2(resolve({ iridescence: { strength: 1 } })), FEATURE_LOBES);
  // Slots 3 and 4 of the lobe maps, one of them for one texture that holds both channels (bit 8).
  assert.equal(materialFeatures2(resolve({ iridescence: { strength: 1, strengthTexture: 0, thicknessTexture: 1 } })), FEATURE_LOBES | 24 << 1);
  assert.equal(materialFeatures2(resolve({ iridescence: { strength: 1, strengthTexture: 0, thicknessTexture: 0 } })), FEATURE_LOBES | 8 << 1 | 1 << 8);
  const table = buildResolvedMaterialTables([resolve({}), resolve({ iridescence: { strength: 0.75, ior: 1.5, thicknessMinimum: 125, thicknessMaximum: 625 } })], 0, null, false);
  const at = table.data.indexOf(0.75);
  assert.deepEqual(Array.from(table.data.subarray(at, at + 4)), [0.75, 1.5, 125, 625]);
  assert.throws(() => buildResolvedMaterialTables([resolve({ iridescence: { strength: 1, ior: 0.5 } })], 0, null, false), /iridescence\.ior must be a number of at least 1/);
  t.mock.method(console, 'warn', () => {});
  const m = resolve({ iridescence: { strength: 1, strengthTexture: 0, thicknessTexture: 1 } });
  const count = (at: typeof m): number => 14 + (at.iridescence?.strengthTexture !== undefined ? 1 : 0) + (at.iridescence?.thicknessTexture !== undefined ? 1 : 0);
  const [one] = fitLobes([m], 2, count, 15);
  assert.deepEqual([one.iridescence!.strengthTexture, one.iridescence!.thicknessTexture], [0, undefined]);
  const [none] = fitLobes([m], 2, count, 14);
  assert.equal(none.iridescence, undefined);
});

test('anisotropy takes the lobe word with its map, packs its strength and turn and outlasts iridescence', (t) => {
  assert.equal(materialFeatures2(resolve({ anisotropy: { rotation: 1 } })), 0);
  assert.equal(materialFeatures2(resolve({ anisotropy: { strength: 0.5 } })), FEATURE_LOBES);
  assert.equal(materialFeatures2(resolve({ anisotropy: { strength: 0.5, texture: 0 } })), FEATURE_LOBES | 32 << 1);
  const table = buildResolvedMaterialTables([resolve({}), resolve({ anisotropy: { strength: 0.5, rotation: Math.PI / 6 } })], 0, null, false);
  const at = table.data.indexOf(0.5);
  assert.ok(Math.abs(table.data[at + 1] - Math.sqrt(3) / 2) < 1e-6 && Math.abs(table.data[at + 2] - 0.5) < 1e-6);
  assert.throws(() => buildResolvedMaterialTables([resolve({ anisotropy: { strength: 1, rotation: Number.NaN } })], 0, null, false), /anisotropy\.rotation must be a finite number/);
  t.mock.method(console, 'warn', () => {});
  const m = resolve({ anisotropy: { strength: 1, texture: 0 }, iridescence: { strength: 1, strengthTexture: 1 } });
  const count = (at: typeof m): number => 14 + (at.anisotropy?.texture !== undefined ? 1 : 0) + (at.iridescence?.strengthTexture !== undefined ? 1 : 0);
  const [fitted] = fitLobes([m], 2, count, 15);
  assert.equal(fitted.iridescence, undefined);
  assert.equal(fitted.anisotropy!.texture, 0);
});

test('a sheen colour may be written in hex, and a bad one fails by the material\'s name', () => {
  const table = buildResolvedMaterialTables([resolve({ sheen: { color: '#ff0000', roughness: 0.25 } })], 0, null, false);
  const at = REGION_LOBES * MATERIAL_FLOATS + ML_SHEEN;
  assert.deepEqual(Array.from(table.data.subarray(at, at + 4)), [1, 0, 0, 0.25]);
  assert.throws(() => buildResolvedMaterialTables([resolve({ sheen: { color: 'red' } })], 0, null, false), /material 0 \(m\): sheen\.color is 'red', not a colour/);
});

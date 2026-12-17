// The quality suite's clearcoat-over-glass fixture (bench/gen/coat-glass-glb.ts, models.ts FIXTURES): the file every
// engine loads holds the sweep it claims, frames like any other case, stays out of the default set and the noise
// floor, and reaches the renderer through the packer with both the coat and the glass of each sphere.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COAT_COLUMNS, GLASS_ROWS, buildCoatGlassGlb } from '../../bench/gen/coat-glass-glb.ts';
import { fitScene, readGlb } from '../../bench/quality/fit.ts';
import { FIXTURES, MODELS } from '../../bench/quality/models.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { buildMaterialTables, coatCode, FEATURE_CLEARCOAT, FEATURE_GLASS } from '../../src/render/materials.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

// A scene build loads the coat code before it checks a coat (renderer.ts); these tables are built directly.
coatCode.m = (await import('../../src/render/coat.ts')).COAT;

const SPHERES = COAT_COLUMNS.length * GLASS_ROWS.length;

test('coat-glass fixture: one sphere per coat and glass choice, deterministic, framed head-on', () => {
  const bytes = buildCoatGlassGlb();
  assert.deepEqual(buildCoatGlassGlb(), bytes, 'the same bytes each time');
  const doc = readGlb(bytes);
  const spheres = doc.json.materials.filter((m: any) => m.extensions?.KHR_materials_transmission);
  assert.equal(spheres.length, SPHERES);
  assert.deepEqual([...doc.json.extensionsUsed].sort(), ['KHR_materials_clearcoat', 'KHR_materials_ior', 'KHR_materials_transmission', 'KHR_materials_volume']);
  const coats = spheres.map((m: any) => m.extensions.KHR_materials_clearcoat ?? null);
  assert.equal(coats.filter((c: unknown) => c === null).length, GLASS_ROWS.length, 'an uncoated control in each row');
  assert.ok(new Set(coats.filter(Boolean).map((c: any) => c.clearcoatFactor)).size >= 2, 'coat strength sweeps');
  assert.ok(new Set(coats.filter(Boolean).map((c: any) => c.clearcoatRoughnessFactor)).size >= 3, 'coat roughness sweeps');
  assert.equal(new Set(spheres.map((m: any) => m.pbrMetallicRoughness.roughnessFactor)).size, 2, 'glass roughness sweeps');
  assert.equal(spheres.filter((m: any) => m.extensions.KHR_materials_volume).length, SPHERES / 2, 'half with a volume');
  const scene = fitScene(doc, 4 / 3, [0, 0]);
  assert.ok(scene.lights.length === 3 && scene.camera.eye[2] > 0);
});

test('coat-glass fixture: run only when named, never in the default 51 or the calibration sample', () => {
  assert.equal(MODELS.length, 51);
  assert.deepEqual(FIXTURES.map((m) => m.name), ['CoatOverGlass', 'CoatOverGlassEnvironment']);
  for (const m of FIXTURES) {
    assert.ok(m.generated === 'coat-glass' && !m.calibration && !m.model, m.name);
    assert.ok(!MODELS.some((x) => x.name === m.name), m.name);
  }
});

test('coat-glass fixture: the packed file gives the renderer each sphere\'s coat over its glass, without a warning', async () => {
  const r = buildPack([{ file: 'CoatOverGlass.glb', bytes: buildCoatGlassGlb() }], { codecs: nodeCodecs });
  const content = await (await openPack(r.bytes)).content();
  assert.deepEqual(content.warnings.filter((w) => /coat/.test(w)), []);
  const glass = content.materials.filter((m) => m.glass !== undefined);
  assert.equal(glass.length, SPHERES);
  assert.equal(glass.filter((m) => m.clearcoat !== undefined).length, SPHERES - GLASS_ROWS.length);
  const coated = glass.find((m) => m.clearcoat?.factor === 0.5 && m.clearcoat.roughnessFactor === 0.6)!;
  assert.ok(coated !== undefined);
  // Each coated glass material gets both the coat's bits and the glass's in its feature word.
  const words = buildMaterialTables(content.materials as MaterialDesc[], content.textures.length).featuresOf;
  content.materials.forEach((m, i) => {
    assert.equal((words[i] & FEATURE_GLASS) !== 0, m.glass !== undefined, m.name);
    assert.equal((words[i] & FEATURE_CLEARCOAT) !== 0, m.clearcoat !== undefined, m.name);
  });
});

test('coat-glass fixture: its materials as a scene declares them are drawn, not refused', () => {
  const materials: MaterialDesc[] = GLASS_ROWS.flatMap((row) => COAT_COLUMNS.map((coat): MaterialDesc => ({
    name: `glass ${row.roughness}`, baseColorFactor: [1, 1, 1, 1], roughnessFactor: row.roughness, metallicFactor: 0, ior: 1.5,
    glass: { transmissionFactor: 1, ...(row.volume ? { thicknessFactor: 0.9, attenuationDistance: 1.2, attenuationColor: [0.45, 0.78, 0.96] } : {}) },
    ...(coat ? { clearcoat: { factor: coat.factor, roughnessFactor: coat.roughness } } : {}),
  })));
  const words = buildMaterialTables(materials, 0).featuresOf;
  materials.forEach((m, i) => {
    assert.ok((words[i] & FEATURE_GLASS) !== 0, m.name);
    assert.equal((words[i] & FEATURE_CLEARCOAT) !== 0, m.clearcoat !== undefined, m.name);
  });
});

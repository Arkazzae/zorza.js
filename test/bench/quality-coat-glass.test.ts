// The quality suite's clearcoat-over-glass fixture (bench/gen/coat-glass-glb.ts, models.ts FIXTURES): the file every
// engine loads holds the sweep it claims, frames like any other case, and stays out of the default set and the noise
// floor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COAT_COLUMNS, GLASS_ROWS, buildCoatGlassGlb } from '../../bench/gen/coat-glass-glb.ts';
import { fitScene, readGlb } from '../../bench/quality/fit.ts';
import { FIXTURES, MODELS } from '../../bench/quality/models.ts';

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

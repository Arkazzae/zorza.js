// Plain materials (materials.ts isPlainMaterial): their tables need nothing of material-options.ts, so a scene of them
// never loads it. The rule must never call a material plain that the full check refuses or packs differently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { buildMaterialTables, isPlainMaterial, materialOptions, type MaterialTables } from '../../src/render/materials.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const mesh = () => buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });

const PLAIN: MaterialDesc[] = [
  {},
  { name: 'red', color: '#f00', emissive: '#fff', roughness: 0.25, metallic: 1, normalScale: 0.5, occlusionStrength: 0.75 },
  { color: [0.1, 0.2, 0.3], alpha: 0.5, alphaMode: 'blend', doubleSided: true, volumeFade: true },
  { alphaMode: 'mask', alphaCutoff: 0.25, unlit: true, fog: false },
  { alphaMode: 'additive', alpha: 0, unlit: false, fog: true },
  { colorTexture: 0, normalTexture: 1, ormTexture: 0, emissiveTexture: 1, uvScaleOffset: [2, 3, 0.5, 0.25] },
  { colorTexture: 1, uvScaleOffset: [1, 1, 0, 0], wrap: 'clamp', sampler: { magFilter: 'nearest' } },
  { colorTexture: undefined, normalTexture: undefined, uvScaleOffset: undefined, specular: undefined, glass: undefined },
];
const tablesOf = (m: MaterialDesc): MaterialTables => buildMaterialTables([m, { name: 'other' }], 2);
const plain = (m: MaterialDesc): boolean => isPlainMaterial(resolveMaterial(m, 0), 2);

// Before anything here loads the options' code.
const alone = PLAIN.map(tablesOf);

/** One value each that the full check takes and refuses, for every field that can make a material anything but plain. */
const VALUES: readonly unknown[] = [
  undefined, null, true, false, 0, 1, 2, -1, 0.5, 1.5, NaN, Infinity, '', 'opaque', 'clamp', 'color', {}, [], [1], [1, 1, 1], [1, 1, 1, 1], [1, NaN, 1], [, 1, 1],
  [1, 0, 0, 1, 0, 0], [1, 0, 0, 1, 0], [2, 2, 0, NaN], ['color'], { strength: 1 }, { transmission: 1 }, { grid: 4 }, new Float32Array([1, 1, 1]),
];
const FIELDS = [
  'name', 'color', 'alpha', 'emissive', 'roughness', 'metallic', 'normalScale', 'occlusionStrength', 'alphaMode', 'volumeFade', 'alphaCutoff', 'doubleSided', 'hook',
  'hookParams', 'hookTextures', 'shader', 'unlit', 'specular', 'ior', 'impostor', 'glass', 'fog', 'colorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture',
  'wrap', 'sampler', 'uvScaleOffset', 'normalUv', 'ormUv', 'emissiveUv', 'uvBaked', 'secondaryUv', 'animatedUv', 'colorUv', 'sheen', 'diffuseRoughness', 'iridescence',
  'anisotropy', 'clearcoat', 'constructor', 'toString', 'colour',
];

/** What building `m`'s tables gives: the tables, or the message it was refused with. */
function outcome(m: MaterialDesc): MaterialTables | string {
  try { return tablesOf(m); } catch (e) { return String((e as Error).message); }
}

test('a plain material needs none of the options, and packs the same bytes with them loaded', async () => {
  assert.equal(materialOptions.m, undefined, 'nothing loaded them yet');
  for (const m of PLAIN) assert.equal(plain(m), true, JSON.stringify(m));
  assert.deepEqual([...alone[5]!.uv.subarray(0, 4)], [2, 3, 0.5, 0.25]);
  assert.equal(alone[5]!.uvFold[0], 1);
  assert.equal(alone[5]!.data.length, 2 * 12, 'one region of two materials');
  // Every value of every field, first without the options' code, then with it.
  const cases = FIELDS.flatMap(field => VALUES.map(value => ({ field, value, m: { name: 'case', [field]: value } as unknown as MaterialDesc })));
  const without = cases.map(({ m }) => {
    try { return plain(m) ? outcome(m) : null; } catch { return null; } // resolveMaterial refused it
  });
  assert.ok(without.filter(o => o !== null).length > 100, 'enough of the cases are plain');
  materialOptions.m = (await import('../../src/render/material-options.ts')).OPTIONS;
  PLAIN.forEach((m, i) => assert.deepEqual(tablesOf(m), alone[i], JSON.stringify(m)));
  cases.forEach(({ m, field, value }, i) => {
    if (without[i] !== null) assert.deepEqual(outcome(m), without[i], `${field}: ${String(value)} is called plain, so the full check must agree`);
  });
});

test('what is not plain: options, wrong values, unknown fields', () => {
  for (const m of [
    { normalUv: [1, 0, 0, 1, 0.5, 0] }, { specular: {} }, { glass: { transmission: 1 } }, { hook: 'wave' }, { uvBaked: [1, 0, 0, 1, 0] }, { animatedUv: [] },
    { colorTexture: 2 }, { colorTexture: -1 }, { color: [1, 1, 1, 1] }, { color: [1, 1, NaN] }, { alpha: 1.5 }, { alpha: '1' }, { alphaMode: 'solid' }, { unlit: 1 },
    { uvScaleOffset: [1, 1, 0] }, { colour: [1, 1, 1] }, { constructor: 1 }, { ior: 1.4 },
  ]) assert.equal(plain(m as unknown as MaterialDesc), false, JSON.stringify(m));
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a scene loads the options for a material that is not plain, a second UV set or edits, before anything reads them`, async () => {
    const canvas = backend === 'webgpu' ? installFakeWebGpu().canvas : new FakeCanvas(createFakeGl().gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60, onError: () => {} });
    const build = async (material: MaterialDesc, options = {}): Promise<boolean> => {
      materialOptions.m = undefined;
      const scene = await engine.createScene({ meshes: [mesh()], materials: [material], statics: [{ mesh: 0 }] }, options);
      scene.destroy();
      return materialOptions.m !== undefined;
    };
    assert.equal(await build({ name: 'paint', color: [0.8, 0.5, 0.2] }), false);
    assert.equal(await build({ name: 'shiny', specular: { strength: 0.5 } }), true);
    assert.equal(await build({ name: 'paint' }, { editable: true }), true);
    materialOptions.m = undefined;
    await assert.rejects(engine.createScene({ meshes: [mesh()], materials: [{ name: 'paint', alpha: 2 }], statics: [{ mesh: 0 }] }),
      /material 0 \(paint\): alpha must be a number from 0 to 1, not 2/);
    engine.destroy();
  });
}

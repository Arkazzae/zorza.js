// A material's field names: in the development build a name MaterialDesc, MaterialSpecular, MaterialClearcoat or
// MaterialGlass does not have is refused with the closest name it has (the new one for a name of 0.7), since otherwise
// the material draws as if the field were absent. The production build has neither the check nor its text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { buildMaterialTables, coatCode } from '../../src/render/materials.ts';
import { COAT } from '../../src/render/coat.ts';
import { stripDevelopmentOnly } from '../../tools/production.ts';
import '../support/material-options.ts';

// A coat's checks load with the first scene that has one; these tables are built without a scene.
coatCode.m = COAT;

const refused = (m: Record<string, unknown>, message: RegExp): void => {
  assert.throws(() => buildMaterialTables([m as MaterialDesc], 0), message);
};

test('an unknown field is refused at each of the four places, naming the material, the field and the closest name', () => {
  refused({ name: 'paint', colour: [1, 0, 0] }, /material 0 \(paint\): unknown field colour; did you mean color\?/);
  refused({ name: 'paint', specular: { strenght: 0.5 } }, /material 0 \(paint\): unknown field specular\.strenght; did you mean specular\.strength\?/);
  refused({ name: 'paint', clearcoat: { strength: 1, rougness: 0.2 } }, /material 0 \(paint\): unknown field clearcoat\.rougness; did you mean clearcoat\.roughness\?/);
  refused({ name: 'pane', glass: { transmission: 1, thicknes: 0.1 } }, /material 0 \(pane\): unknown field glass\.thicknes; did you mean glass\.thickness\?/);
});

test('a name of 0.7 is refused with the name that replaced it', () => {
  refused({ name: 'old', baseColorFactor: [1, 1, 1, 1] }, /unknown field baseColorFactor; did you mean color \(and alpha for its fourth number\)\?/);
  refused({ name: 'old', roughnessFactor: 0.5 }, /unknown field roughnessFactor; did you mean roughness\?/);
  refused({ name: 'old', baseColorTexture: 0 }, /unknown field baseColorTexture; did you mean colorTexture\?/);
  refused({ name: 'old', specular: { factor: 1 } }, /unknown field specular\.factor; did you mean specular\.strength\?/);
  refused({ name: 'old', specular: { colorFactor: [1, 1, 1] } }, /unknown field specular\.colorFactor; did you mean specular\.color\?/);
  refused({ name: 'old', clearcoat: { factor: 1, texture: 0 } }, /unknown field clearcoat\.factor; did you mean clearcoat\.strength\?/);
  refused({ name: 'old', glass: { transmissionFactor: 1 } }, /unknown field glass\.transmissionFactor; did you mean glass\.transmission\?/);
});

test('every field the types have passes, at each of the four places', () => {
  const m: MaterialDesc = {
    name: 'all', color: [1, 1, 1], alpha: 1, emissive: [0, 0, 0], roughness: 0.5, metallic: 0, ior: 1.5, fog: true,
    specular: { strength: 1, color: [1, 1, 1] }, clearcoat: { strength: 1, roughness: 0.1, normalScale: 1 },
    glass: { transmission: 1, thickness: 0.1, attenuationColor: [1, 1, 1], attenuationDistance: 1 },
  };
  assert.ok(buildMaterialTables([m], 0).data.length > 0);
});

test('the production build holds neither the check nor its text', () => {
  const source = readFileSync(new URL('../../src/render/material-options.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('unknown field'), 'the development source has the check');
  const production = stripDevelopmentOnly(source, 'src/render/material-options.ts');
  for (const text of ['unknown field', 'checkMaterialFields', 'MATERIAL_FIELDS', 'baseColorFactor', 'did you mean']) {
    assert.ok(!production.includes(text), `production keeps ${text}`);
  }
});

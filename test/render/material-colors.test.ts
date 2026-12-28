// A material's colours (MaterialDesc.color, alpha, emissive, specular.color, glass.attenuationColor): a string is sRGB
// and becomes linear numbers where the material is resolved (content-defaults.ts resolveMaterial), for a scene and an
// edit alike; three numbers are linear as they are; alpha is a field of its own and reaches the parameter block; what is
// none of these fails naming the material and the field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { M_BASE_COLOR, M_EMISSIVE, MATERIAL_FLOATS, MG_ATTENUATION, MS_FACTOR, REGION_GLASS, REGION_SPECULAR } from '../../src/render/material-layout.ts';
import { buildMaterialTables } from '../../src/render/materials.ts';
import { installFakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import '../support/material-options.ts';

const lin = (byte: number): number => srgbToLinear(byte / 255);
const f32 = (values: number[]): number[] => values.map(Math.fround);
/** Material i's block in parameter region `region` of the tables of `n` materials. */
const block = (n: number, region: number, i: number): number => (region * n + i) * MATERIAL_FLOATS;

test('a colour string is sRGB: each of the four colours reaches the tables as linear numbers, #rgb as #rrggbb', () => {
  const given: MaterialDesc = {
    name: 'paint', color: '#c8102e', emissive: '#fff', specular: { color: '#808080' }, glass: { transmission: 1, attenuationColor: '#0a0b0c' },
  };
  const t = buildMaterialTables([given], 0);
  assert.deepEqual(Array.from(t.data.subarray(M_BASE_COLOR, M_BASE_COLOR + 3)), f32([lin(0xc8), lin(0x10), lin(0x2e)]));
  // The byte over 255, read as linear, is far from it: a hex colour is not three linear numbers.
  assert.ok(Math.abs(t.data[M_BASE_COLOR] - 0xc8 / 255) > 0.1);
  assert.deepEqual(Array.from(t.data.subarray(M_EMISSIVE, M_EMISSIVE + 3)), [1, 1, 1]);
  const g = block(1, REGION_GLASS, 0) + MG_ATTENUATION;
  assert.deepEqual(Array.from(t.data.subarray(g, g + 3)), f32([lin(10), lin(11), lin(12)]));
  // The specular block holds f0 × colour: the grey's linear value scales it, as the same three numbers do.
  const numbers = buildMaterialTables([{ ...given, color: [lin(0xc8), lin(0x10), lin(0x2e)], emissive: [1, 1, 1],
    specular: { color: [lin(0x80), lin(0x80), lin(0x80)] }, glass: { transmission: 1, attenuationColor: [lin(10), lin(11), lin(12)] } }], 0);
  assert.deepEqual(Array.from(t.data), Array.from(numbers.data));
  const s = block(1, REGION_SPECULAR, 0) + MS_FACTOR;
  assert.ok(t.data[s] > 0 && t.data[s] === numbers.data[s]);
  // The caller's material is left as it was.
  assert.ok(given.color === '#c8102e' && given.specular?.color === '#808080');
  // Numbers pass as they are: linear, and above 1 where a colour may be.
  const hdr = resolveMaterial({ name: 'hdr', color: [0.5, 0.25, 0], emissive: [4, 2, 0] }, 0);
  assert.deepEqual([hdr.color, hdr.emissive], [[0.5, 0.25, 0], [4, 2, 0]]);
});

test('alpha is a field of its own: it reaches the parameter block, and four numbers in color fail naming it', () => {
  const t = buildMaterialTables([{ name: 'veil', color: [0.2, 0.4, 0.6], alpha: 0.25, alphaMode: 'blend' }, { name: 'solid' }], 0);
  assert.deepEqual(Array.from(t.data.subarray(M_BASE_COLOR, M_BASE_COLOR + 4)), f32([0.2, 0.4, 0.6, 0.25]));
  assert.equal(t.data[MATERIAL_FLOATS + M_BASE_COLOR + 3], 1, 'alpha defaults to 1');
  assert.equal(t.data[M_EMISSIVE + 3], 0, 'the cutoff slot of a blended material stays 0');
  assert.throws(() => buildMaterialTables([{ name: 'old', color: [1, 0, 0, 0.5] }], 0), /material 0 \(old\): color has four numbers; alpha is a field of its own/);
  assert.throws(() => buildMaterialTables([{ name: 'm', alpha: 1.5 }], 0), /material 0 \(m\): alpha must be a number from 0 to 1, not 1\.5/);
  assert.throws(() => buildMaterialTables([{ name: 'm', color: [1, 0] }], 0), /material 0 \(m\): color needs 3 numbers/);
});

test('a string that is not a colour fails naming the material and the field', () => {
  assert.throws(() => buildMaterialTables([{ name: 'flag', color: 'red' }], 0), /material 0 \(flag\): color is 'red', not a colour/);
  assert.throws(() => buildMaterialTables([{}, { emissive: '#12345' }], 0), /material 1 \(material1\): emissive is '#12345', not a colour/);
  assert.throws(() => buildMaterialTables([{ name: 's', specular: { color: '#ggg' } }], 0), /material 0 \(s\): specular\.color is '#ggg'/);
  assert.throws(() => buildMaterialTables([{ name: 'g', glass: { transmission: 1, attenuationColor: 'rgb(1, 2, 3)' } }], 0),
    /material 0 \(g\): glass\.attenuationColor is 'rgb\(1, 2, 3\)'/);
});

const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const content = (materials: MaterialDesc[]): SceneContent => ({ meshes: [quad], textures: [], materials, statics: [{ mesh: 0 }] });

test('createScene and an edit read colour strings, and refuse a bad one naming the material', async (t) => {
  holdEditTimer(t);
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content([{ name: 'red', unlit: true, color: '#ff0000', alpha: 0.5, alphaMode: 'blend' }]), { editable: true });
    const m = scene.internal.materials;
    assert.deepEqual(Array.from(m.data.subarray(M_BASE_COLOR, M_BASE_COLOR + 4)), [1, 0, 0, 0.5]);
    await assert.rejects(engine.createScene(content([{ name: 'bad', color: 'crimson' }])), /material 0 \(bad\): color is 'crimson', not a colour/);
    const edit = scene.edit();
    assert.equal(edit.addMaterials([{ name: 'green', unlit: true, color: '#0f0' }]), 1);
    const done = edit.commit();
    for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, 16);
    await done;
    const at = MATERIAL_FLOATS + M_BASE_COLOR;
    assert.deepEqual(Array.from(scene.internal.materials.data.subarray(at, at + 4)), [0, 1, 0, 1]);
    const bad = scene.edit();
    assert.throws(() => bad.addMaterials([{ name: 'olive', color: 'olive' }]), /material 2 \(olive\): color is 'olive', not a colour/);
    bad.abort();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

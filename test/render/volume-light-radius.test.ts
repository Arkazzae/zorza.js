// LightDesc.radius in volumes: its checks, the march's radius form and the squared radii it reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLightRecords, writeLight } from '../../src/render/lights.ts';
import { checkLightRadii, writeLightRadii } from '../../src/render/volume-radius.ts';
import { VolumeField, type VolumeDesc } from '../../src/render/volume-fields.ts';
import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';

const point = (radius?: number, name?: string): LightDesc => ({ kind: 'point', position: [0, 0, 0], range: 5, radius, ...(name ? { name } : {}) });
const lights = (...descs: LightDesc[]) => {
  const list = createLightRecords(8, null);
  descs.forEach((d, i) => writeLight(list, i, d));
  return list;
};

test('a radius is checked as the volumes are made, naming the light', () => {
  assert.equal(checkLightRadii(lights(point(), point(0))), false);
  assert.equal(checkLightRadii(lights(point(), point(0.5))), true);
  for (const bad of [-1, Infinity, NaN, 1e30]) assert.throws(() => checkLightRadii(lights(point(bad, 'lamp'))), /light lamp: radius must be a finite number of metres/);
  const sun = { kind: 'directional', direction: [0, -1, 0], radius: 1 } as unknown as LightDesc;
  assert.throws(() => checkLightRadii(lights(sun)), /light 0: a directional light has no radius/);
});

test('the squared radii are written when one changes', () => {
  const list = lights(point(2), point()), out = new Float32Array(8);
  assert.equal(writeLightRadii(list, out), true);
  assert.deepEqual([out[0], out[1]], [4, 0]);
  assert.equal(writeLightRadii(list, out), false);
  writeLight(list, 1, point(3));
  assert.equal(writeLightRadii(list, out), true);
  assert.equal(out[1], 9);
});

const desc: VolumeDesc = { size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1], medium: { scattering: [1, 1, 1], extinction: 1 }, localLights: true };
const writer = { write: () => 0 };

test('only a box with local lights in a scene with a sized light takes the radius march', () => {
  assert.equal(new VolumeField(desc, writer).marchVariant(false, false, true), 66);
  assert.equal(new VolumeField({ ...desc, localLights: false }, writer).marchVariant(false, false, true), 0);
  for (const text of [volumeMarchWgsl(false, false, true), volumeMarchGlsl(false, false, true)]) assert.doesNotMatch(text, /Radius/);
  assert.match(volumeMarchWgsl(false, false, true, false, false, false, false, false, true), /layer \/ max\(d2, localLightRadius\[index\]\)/);
  assert.match(volumeMarchGlsl(false, false, true, false, false, false, false, true), /layer \/ max\(d2, uintBitsToFloat\(texelFetch\(localLightRadius/);
});

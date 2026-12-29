// VolumeDesc.lightMask (src/render/volume-fields.ts, volume-parameters.ts, shaders): the sun is filtered on the CPU,
// point and spot lights in a march variant that only a box made with a lightMask asks for.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLightRecords, L_COLOR, L_DIR, L_INFO, LIGHT_FLOATS } from '../../src/render/lights.ts';
import { VolumeField, type VolumeDesc } from '../../src/render/volume-fields.ts';
import { V_AMBIENT, V_SUN_COLOR, V_SUN_DIRECTION } from '../../src/render/volume-layout.ts';
import { VOLUME_UNIFORM_FLOATS, writeVolumeParameters, type VolumeFrame } from '../../src/render/volume-parameters.ts';
import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';

const writer = { write: () => 0 };
const desc: VolumeDesc = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1],
  medium: { scattering: [1, 1, 1], extinction: 1 },
};
const frame: VolumeFrame = {
  uniform: new Float32Array(1024), fullWidth: 64, fullHeight: 64, marchWidth: 32, marchHeight: 32,
  ambient: false, ditherSeed: 0, steps: 40, lightSteps: 4, near: 0.1,
};

/** One sun on `channels`. */
function sunOn(channels: number) {
  const lights = createLightRecords<null>(1, null);
  lights.count = 1;
  lights.f32[L_DIR + 1] = -1;
  lights.f32[L_COLOR] = 2;
  lights.u32[L_INFO + 3] = channels;
  lights.directional[0] = 0;
  lights.directionalCount = 1;
  return { lights, layers: new Float32Array(8).fill(1), fog: null };
}

function sun(field: VolumeField<typeof writer>, channels: number): number[] {
  const out = new Float32Array(VOLUME_UNIFORM_FLOATS);
  writeVolumeParameters(out, field, frame, sunOn(channels));
  return [out[V_SUN_DIRECTION + 3], out[V_SUN_COLOR]];
}

test('the sun reaches a box only on a channel of its lightMask', () => {
  const plain = new VolumeField(desc, writer);
  assert.deepEqual(sun(plain, 4), [1, 2]);
  // Without a mask the box takes the sun whatever its channels, as before the field existed.
  assert.deepEqual(sun(plain, 0), [1, 2]);
  const masked = new VolumeField({ ...desc, lightMask: 0b011 }, writer);
  assert.deepEqual(sun(masked, 0b100), [0, 0]);
  assert.deepEqual(sun(masked, 0b110), [1, 2]);
  plain.setLightMask(0);
  assert.deepEqual(sun(plain, 0xffffffff), [0, 0], 'live on a box without local lights');
  const high = new VolumeField({ ...desc, lightMask: 0x80000000 }, writer);
  assert.deepEqual(sun(high, 0xffffffff), [1, 2]);
});

test('only a box with local lights and a lightMask takes the filtering march, and it is given the whole mask', () => {
  const variant = (d: Partial<VolumeDesc>): number => new VolumeField({ ...desc, ...d }, writer).marchVariant(true);
  assert.equal(variant({ localLights: true }), 2);
  assert.equal(variant({ lightMask: 1 }), 0);
  assert.equal(variant({ localLights: true, lightMask: 0xffffffff }), 18);
  const out = new Float32Array(VOLUME_UNIFORM_FLOATS);
  writeVolumeParameters(out, new VolumeField({ ...desc, localLights: true, lightMask: 0xdeadbeef }, writer), frame, sunOn(1));
  assert.deepEqual([out[V_AMBIENT + 1], out[V_AMBIENT + 2]], [0xbeef, 0xdead]);
  assert.equal(volumeMarchWgsl(false, false, true), volumeMarchWgsl(false, false, true, false, false, false, false));
  assert.doesNotMatch(volumeMarchWgsl(false, false, true), /light\.info\.w/);
  assert.doesNotMatch(volumeMarchGlsl(false, false, true), /light\.info\.w|volumeLightMask/);
  assert.match(volumeMarchWgsl(false, false, true, false, false, false, true), /if \(\(light\.info\.w & \(u32\(volume\.ambient\.y\) \| \(u32\(volume\.ambient\.z\) << 16u\)\)\) == 0u\) \{ continue; \}/);
  const glsl = volumeMarchGlsl(false, false, true, false, false, true);
  assert.match(glsl, /volumeLightMask = uint\(volume\.ambient\.y\) \| \(uint\(volume\.ambient\.z\) << 16\);/);
  assert.match(glsl, /if \(\(light\.info\.w & volumeLightMask\) == 0u\) continue;/);
});

test('a wrong lightMask is refused by the name of the volume', () => {
  for (const lightMask of [-1, 1.5, NaN, 2 ** 32]) {
    assert.throws(() => new VolumeField({ ...desc, name: 'gas', lightMask }, writer), /volume gas: lightMask must be an integer/, String(lightMask));
    assert.throws(() => new VolumeField({ ...desc, lightMask }, writer, null, 3), /volume 3: lightMask must be/, String(lightMask));
  }
  const lamps = new VolumeField({ ...desc, name: 'mist', localLights: true }, writer);
  assert.throws(() => lamps.setLightMask(1), /volume mist: .*give lightMask/);
  lamps.setLightMask(0xffffffff);
  assert.equal(lamps.lightMask, 0xffffffff);
});

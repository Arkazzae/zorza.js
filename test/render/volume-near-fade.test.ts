// VolumeDesc.nearFade (src/render/volume-fields.ts, volume-parameters.ts, shaders): a march variant of its own, whose two
// numbers ride in the unused bottom row of worldToBox.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LightList } from '../../src/render/lights.ts';
import { VolumeField, type VolumeDesc } from '../../src/render/volume-fields.ts';
import { V_WORLD_TO_BOX } from '../../src/render/volume-layout.ts';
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
const lighting = { lights: { directionalCount: 0 } as LightList, layers: new Float32Array(4), fog: null };

function words(field: VolumeField<typeof writer>): number[] {
  const out = new Float32Array(VOLUME_UNIFORM_FLOATS);
  writeVolumeParameters(out, field, frame, lighting);
  // An affine inverse leaves zeros there, of either sign.
  return [out[V_WORLD_TO_BOX + 3] + 0, out[V_WORLD_TO_BOX + 7] + 0];
}

test('a box with a nearFade takes the fading march and is given its numbers, live', () => {
  const plain = new VolumeField(desc, writer);
  assert.equal(plain.marchVariant(true), 0);
  assert.deepEqual(words(plain), [0, 0], 'the affine row as it was');
  const field = new VolumeField({ ...desc, nearFade: [0.25, 2] }, writer);
  assert.equal(field.marchVariant(true), 32);
  assert.deepEqual(words(field), [0.25, 2]);
  field.setNearFade([1, 3]);
  assert.deepEqual(words(field), [1, 3]);
  field.setNearFade(null);
  // A fade that ends behind the eye weighs every point 1.
  assert.deepEqual(words(field), [-2, -1]);
  assert.deepEqual(words(new VolumeField(desc, writer)), [0, 0]);
});

test('the march text is as it was without a nearFade, and fades every density sample with one', () => {
  for (const text of [volumeMarchWgsl(true, true, true), volumeMarchGlsl(false, true, true)]) assert.doesNotMatch(text, /toNear|fade\./);
  for (const text of [volumeMarchWgsl(true, true, true, false, false, false, false, true), volumeMarchGlsl(false, true, true, false, false, false, true)]) {
    assert.equal(text.split('* smoothstep(fade.x, fade.y, t + toNear)').length - 1, 2, 'the emissive march and the lit one');
    assert.match(text, /entry = max\(max\(0\.0, hit\.x\), fade\.x - toNear\)/);
  }
});

test('a wrong nearFade is refused by the name of the volume', () => {
  for (const nearFade of [[1], [1, 1], [2, 1], [-1, 1], [0, Infinity], [NaN, 1], [0, 1, 2]]) {
    assert.throws(() => new VolumeField({ ...desc, name: 'dust', nearFade }, writer), /volume dust: nearFade must be/, String(nearFade));
  }
  const field = new VolumeField({ ...desc, name: 'mist' }, writer);
  assert.throws(() => field.setNearFade([0, 1]), /volume mist: give nearFade in the VolumeDesc/);
  field.setNearFade(null);
});

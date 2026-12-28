import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VolumeField, type VolumeDesc } from '../../src/render/volume-fields.ts';
import type { LightList } from '../../src/render/lights.ts';
import { V_AMBIENT, V_EMISSION, V_MARCH } from '../../src/render/volume-layout.ts';
import { volumeMarchRect, writeVolumeParameters, VOLUME_UNIFORM_FLOATS, type VolumeFrame } from '../../src/render/volume-parameters.ts';

import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';

test('the transport steps follow the grid texels a ray crosses, the tier count on the diagonal', () => {
  const writer = { write: () => 0 };
  const desc: VolumeDesc = {
    size: { width: 52, height: 26, depth: 13 }, position: [0, 0, 0], halfSize: [5, 2, 3],
    medium: { scattering: [0, 0, 0], extinction: 0.5, emission: [1, 1, 1] },
  };
  const frame: VolumeFrame = {
    uniform: new Float32Array(1024), fullWidth: 64, fullHeight: 64, marchWidth: 32, marchHeight: 32,
    ambient: false, ditherSeed: 0, steps: 40, lightSteps: 4, near: 0.1,
  };
  const lighting = { lights: { directionalCount: 0 } as LightList, layers: new Float32Array(4), fog: null };
  const out = new Float32Array(VOLUME_UNIFORM_FLOATS);
  writeVolumeParameters(out, new VolumeField(desc, writer), frame, lighting);
  // What the march computes: length(box-space segment * chord.xyz) steps, the box spanning 2 units per axis.
  const steps = (x: number, y: number, z: number): number => Math.hypot(x * out[72], y * out[73], z * out[74]);
  assert.ok(Math.abs(steps(2, 2, 2) - 40) < 1e-4);
  const diagonal = Math.hypot(52, 26, 13);
  assert.ok(Math.abs(steps(2, 0, 0) - 40 * 52 / diagonal) < 1e-4);
  assert.ok(Math.abs(steps(0, 0, 2) - 40 * 13 / diagonal) < 1e-4);
  assert.equal(out[75], 8);
  // The full ray crosses one texel of a flat grid. A texel-based estimate alone would take one step.
  const flat = new VolumeField({ ...desc, size: { width: 52, height: 26, depth: 1 } }, writer);
  writeVolumeParameters(out, flat, frame, lighting);
  assert.ok(steps(0, 0, 2) < 1);
  assert.equal(out[75], 8);
  writeVolumeParameters(out, flat, { ...frame, steps: 4 }, lighting);
  assert.equal(out[75], 4, 'the floor never exceeds the tier budget');
  writeVolumeParameters(out, flat, { ...frame, lightSteps: 12 }, lighting);
  assert.equal(out[75], 12, 'the floor preserves a larger local-light budget');
  for (const shader of [volumeMarchGlsl(false, true, true), volumeMarchWgsl(false, true, true)]) {
    assert.match(shader, /\(hit\.y - entry\)\), volume\.chord\.w, volume\.march\.x/);
  }
  // Detail noise is finer than the grid: such a field keeps the tier's count.
  const detailed = new VolumeField({ ...desc, detail: { size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64), scale: 2 } }, writer, writer);
  writeVolumeParameters(out, detailed, frame, lighting);
  assert.equal(out[75], 0);
});

test('local lighting can exceed the adaptive density count without changing sun, shadow, density or jitter samples', () => {
  const desc: VolumeDesc = {
    size: { width: 52, height: 26, depth: 1 }, position: [0, 0, 0], halfSize: [1, 1, 4], receiveShadows: true, localLights: true,
    medium: { scattering: [1, 1, 1], extinction: 0.3 },
  };
  const writer = { write: () => 0 };
  const lighting = { lights: { directionalCount: 0 } as LightList, layers: new Float32Array(4), fog: null };
  for (const lightSteps of [2, 4]) {
    const frame: VolumeFrame = {
      uniform: new Float32Array(1024), fullWidth: 240, fullHeight: 160, marchWidth: 120, marchHeight: 80,
      ambient: true, ditherSeed: 0.125, steps: 20, lightSteps, near: 0.1,
    };
    const baseline = new Float32Array(VOLUME_UNIFORM_FLOATS), out = baseline.slice();
    const ordinary = new VolumeField(desc, writer);
    assert.equal(ordinary.marchVariant(true), 3);
    writeVolumeParameters(baseline, ordinary, frame, lighting);
    for (const localLightSteps of [1, 17, 64]) {
      const field = new VolumeField({ ...desc, localLightSteps }, writer);
      assert.equal(field.marchVariant(false), 6);
      assert.equal(field.marchVariant(true), 7);
      writeVolumeParameters(out, field, frame, lighting);
      const expected = baseline.slice();
      expected[V_AMBIENT] = localLightSteps;
      assert.deepEqual(out, expected);
      assert.equal(out[V_MARCH + 1], lightSteps);
    }
  }
  // An ordinary field may reuse the same scratch block, but its program must not read the previous field's override.
  for (const text of [volumeMarchGlsl(false, true, true), volumeMarchWgsl(false, true, true)]) {
    assert.doesNotMatch(text, /volume\.ambient\.x/);
    assert.match(text, /i % lightInterval/);
  }
  for (const text of [volumeMarchGlsl(false, true, true, true), volumeMarchWgsl(false, true, true, true, true)]) {
    assert.match(text, /volume\.ambient\.x/);
    assert.doesNotMatch(text, /lightInterval/);
  }
});

test('volume march scissor covers composite and history taps at odd render sizes', () => {
  for (const divisor of [2, 4]) {
    const frame: VolumeFrame = {
      uniform: new Float32Array(0), fullWidth: 449, fullHeight: 253,
      marchWidth: Math.ceil(449 / divisor), marchHeight: Math.ceil(253 / divisor),
      ambient: false, ditherSeed: 0, steps: 40, lightSteps: 4, near: 0.1,
    };
    for (const [left, top, width, height] of [[0, 0, 13, 30], [11, 33, 115, 121], [391, 210, 58, 43]]) {
      const out = new Int32Array(4);
      volumeMarchRect(out, Int32Array.of(left, top, width, height), frame);
      for (const [start, count, full, coarse, axis] of [
        [left, width, frame.fullWidth, frame.marchWidth, 0],
        [top, height, frame.fullHeight, frame.marchHeight, 1],
      ]) {
        assert.ok(out[axis] >= 0);
        assert.ok(out[axis] + out[axis + 2] <= coarse);
        for (let i = start; i < start + count; i++) {
          const p = (i + 0.5) * coarse / full - 0.5;
          const tent = Math.floor(p), center = Math.floor(p + 0.5);
          for (const tap of [tent, tent + 1, center - 1, center, center + 1]) {
            const target = Math.max(0, Math.min(coarse - 1, tap));
            assert.ok(target >= out[axis] && target < out[axis] + out[axis + 2]);
          }
        }
      }
    }
  }
});

test('a box with its own ambient light adds it through the emission words and leaves the cube out', () => {
  const writer = { write: () => 0 };
  const desc: VolumeDesc = {
    size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1],
    medium: { scattering: [0.5, 0.25, 1], extinction: 2, emission: [0.125, 0, 0], anisotropy: 0.5 },
  };
  const frame: VolumeFrame = {
    uniform: new Float32Array(1024), fullWidth: 64, fullHeight: 64, marchWidth: 32, marchHeight: 32,
    ambient: true, ditherSeed: 0, steps: 40, lightSteps: 4, near: 0.1,
  };
  const lighting = { lights: { directionalCount: 0 } as LightList, layers: new Float32Array(4), fog: null };
  const write = (field: VolumeField<typeof writer>): number[] => {
    const out = new Float32Array(VOLUME_UNIFORM_FLOATS);
    writeVolumeParameters(out, field, frame, lighting);
    return [...out.subarray(V_EMISSION, V_EMISSION + 4), out[V_AMBIENT + 3]];
  };
  const field = new VolumeField(desc, writer);
  assert.deepEqual(write(field), [0.125, 0, 0, 0.5, 1]);
  field.setAmbient([0.5, 1, 0.25]);
  // emission + scattering × extinction × ambient; the fourth word is the anisotropy and stays.
  assert.deepEqual(write(field), [0.625, 0.5, 0.5, 0.5, 0]);
  field.setAmbient(null);
  assert.deepEqual(write(field), [0.125, 0, 0, 0.5, 1]);
  assert.deepEqual(write(new VolumeField({ ...desc, ambient: [0, 0, 0] }, writer)), [0.125, 0, 0, 0.5, 0]);
  for (const ambient of [[1, 1], [-1, 0, 0], [NaN, 0, 0], [Infinity, 0, 0]]) {
    assert.throws(() => new VolumeField({ ...desc, ambient }, writer), /volume ambient/, String(ambient));
    assert.throws(() => field.setAmbient(ambient), /volume ambient/, String(ambient));
  }
  assert.deepEqual(write(field), [0.125, 0, 0, 0.5, 1], 'a refused value changes nothing');
});

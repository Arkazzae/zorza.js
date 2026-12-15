import assert from 'node:assert/strict';
import test from 'node:test';
import type { Gl } from '../../src/gpu/gl.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createGlIrradianceGrid } from '../../src/render/gl/irradiance-grid.ts';
import { createGpuIrradianceGrid } from '../../src/render/irradiance-grid-webgpu.ts';
import { packIrradianceGrid, type IrradianceGridDesc } from '../../src/render/irradiance-grid.ts';

function samples(): IrradianceGridDesc {
  const irradiance = Float32Array.from({ length: 8 * 18 }, (_, i) => i / 16);
  const visibility = Float32Array.from({ length: 8 * 12 }, (_, i) => i % 2 ? 0.25 : 0.5);
  return { size: [2, 2, 2], bounds: { min: [-1, -2, -3], max: [1, 2, 5] }, irradiance, visibility, maxRayDistance: 8 };
}

test('irradiance grid packs bounds, x-fast RGB lobes and directional moments by probe', () => {
  const source = samples();
  const packed = packIrradianceGrid(source);
  assert.equal(packed.probes, 8);
  assert.equal(packed.visibility, true);
  assert.deepEqual([...packed.data.slice(0, 16)], [-1, -2, -3, 0, 0.5, 0.25, 0.125, 0, 2, 2, 2, 0.125, 1, 2, 5, 0]);
  const offset = 16 + 32 * 1;
  for (let lobe = 0; lobe < 6; lobe++) {
    assert.deepEqual([...packed.data.slice(offset + lobe * 4, offset + lobe * 4 + 4)],
      [...source.irradiance.slice(18 + lobe * 3, 21 + lobe * 3), 0.5]);
    assert.equal(packed.data[offset + 24 + lobe], 0.25);
  }
  const sample = packed.data[19];
  source.visibility!.fill(1);
  source.irradiance.fill(100);
  assert.equal(packed.data[19], sample);
});

test('irradiance grid updates copy and replace only a validated contiguous range', () => {
  const source = samples();
  const packed = packIrradianceGrid(source);
  const baseline = packed.data.slice();
  const irradiance = new Float32Array(2 * 18).fill(0.25);
  const visibility = new Float32Array(2 * 12).fill(1);
  packed.write({ firstProbe: 3, irradiance, visibility });
  assert.deepEqual([packed.first, packed.end], [112, 176]);
  assert.deepEqual(packed.data.slice(0, 112), baseline.slice(0, 112));
  assert.deepEqual(packed.data.slice(176), baseline.slice(176));
  assert.equal(packed.data[112], 0.25);
  assert.equal(packed.data[115], 1);
  const latest = packed.data.slice();
  for (const invalid of [NaN, Infinity, -Infinity, -0.5]) {
    irradiance[20] = invalid;
    assert.throws(() => packed.write({ irradiance, visibility }), /finite nonnegative/);
  }
  irradiance[20] = 0;
  for (const invalid of [NaN, Infinity, -Infinity, -0.5, 1.5]) {
    visibility[0] = invalid;
    assert.throws(() => packed.write({ irradiance, visibility }), /invalid normalized first-hit moments/);
    visibility[0] = 1;
    visibility[1] = invalid;
    assert.throws(() => packed.write({ irradiance, visibility }), /invalid normalized first-hit moments/);
    visibility[1] = 1;
  }
  assert.throws(() => packed.write({ irradiance, visibility, firstProbe: 7 }), /in-bounds range/);
  assert.deepEqual(packed.data, latest);
  assert.deepEqual([packed.first, packed.end], [112, 176]);
});

test('a ranged update reads one probe range from whole-grid arrays like a payload view of it', () => {
  const source = samples();
  const viewed = packIrradianceGrid(source), ranged = packIrradianceGrid(source);
  const irradiance = Float32Array.from(source.irradiance, (v, i) => v + (i % 5) / 8);
  const visibility = Float32Array.from(source.visibility!, (v, i) => (i % 2 ? 0.35 : 0.55));
  viewed.write({ firstProbe: 2, irradiance: irradiance.subarray(2 * 18, 5 * 18), visibility: visibility.subarray(2 * 12, 5 * 12) });
  const descriptor = { irradiance, visibility, firstProbe: 2, probeCount: 3 };
  ranged.write(descriptor);
  assert.deepEqual(ranged.data, viewed.data);
  assert.deepEqual([ranged.first, ranged.end], [viewed.first, viewed.end]);
  // Values outside the range are neither validated nor copied.
  irradiance[0] = NaN; visibility[0] = 2;
  descriptor.firstProbe = 7; descriptor.probeCount = 1;
  ranged.write(descriptor);
  assert.equal(ranged.data[16 + 7 * 32], irradiance[7 * 18]);
  assert.throws(() => ranged.write({ ...descriptor, probeCount: 0 }), /nonempty in-bounds range/);
  assert.throws(() => ranged.write({ ...descriptor, probeCount: 2 }), /nonempty in-bounds range/);
  assert.throws(() => ranged.write({ ...descriptor, irradiance: irradiance.subarray(18) }), /whole grid/);
  assert.throws(() => ranged.write({ ...descriptor, visibility: visibility.subarray(12) }), /visibility must match/);
  assert.throws(() => ranged.write({ ...descriptor, firstProbe: 0 }), /finite nonnegative/);
});

test('untyped updates reject coercible values without changing the last upload', () => {
  const source = samples();
  const packed = packIrradianceGrid(source);
  const baseline = packed.data.slice();
  const previousRange = [packed.first, packed.end];
  for (const value of [null, true, '0.5', 2 ** 128 - 2 ** 103]) {
    const irradiance = Array.from<unknown>(source.irradiance);
    const visibility = Array.from<unknown>(source.visibility!);
    irradiance[0] = value;
    assert.throws(() => packed.write({ ...source, irradiance: irradiance as unknown as Float32Array }), /finite nonnegative/);
    visibility[0] = value;
    visibility[1] = value;
    assert.throws(() => packed.write({ ...source, visibility: visibility as unknown as Float32Array }), /normalized first-hit/);
  }
  assert.throws(() => packed.write({ ...source, probeCount: -1 }), /nonempty in-bounds/);
  assert.throws(() => packed.write({ ...source, probeCount: null as unknown as number }), /nonempty in-bounds/);
  assert.throws(() => packed.write({ ...source, firstProbe: null as unknown as number }), /nonempty in-bounds/);
  assert.deepEqual(packed.data, baseline);
  assert.deepEqual([packed.first, packed.end], previousRange);
});

test('probe offsets pack in float 30 as whole steps of 1/254 of the spacing, and an update without them keeps them', () => {
  // Spacings 2, 4 and 8. Probe 1 moves 3 steps on x, −5 on y and half a spacing (127 steps) on z. Probe 2 moves 0.01 on
  // x, 1.27 steps, which rounds to 1, and −0 on y.
  const source = samples(), offsets = new Float32Array(24);
  offsets.set([3 * 2 / 254, -5 * 4 / 254, 4, 0.01, -0, 0], 3);
  const packed = packIrradianceGrid({ ...source, offsets });
  const code = (p: number) => packed.data[16 + p * 32 + 30];
  assert.deepEqual([code(0), code(1), code(2)], [0, 3 - 5 * 256 + 127 * 65536, 1]);
  assert.ok(Object.is(code(0), 0) && packed.data.every((v, i) => i < 16 || (i - 16) % 32 !== 31 || v === 0));
  packed.write({ irradiance: source.irradiance, visibility: source.visibility });
  assert.equal(code(1), 3 - 5 * 256 + 127 * 65536);
  const moved = new Float32Array(24);
  moved[3] = -2 * 2 / 254;
  const update = { irradiance: source.irradiance, visibility: source.visibility, offsets: moved, firstProbe: 1, probeCount: 1 };
  packed.write(update);
  assert.deepEqual([code(1), code(2)], [-2, 1]);
  const latest = packed.data.slice();
  for (const invalid of [NaN, Infinity, 1.01, -1.01]) {
    moved[3] = invalid;
    assert.throws(() => packed.write(update), /within half a probe spacing/);
  }
  assert.throws(() => packed.write({ ...update, offsets: new Float32Array(23) }), /three floats per probe/);
  assert.throws(() => packIrradianceGrid({ ...source, offsets: new Float32Array(3) }), /three floats per probe/);
  assert.deepEqual(packed.data, latest);
  // A grid without offsets has every probe at its lattice point, also in storage that held offsets.
  const storage = latest.slice();
  packIrradianceGrid(source, storage);
  for (let p = 0; p < 8; p++) assert.ok(Object.is(storage[16 + p * 32 + 30], 0));
});

test('irradiance grid bounds, capacity and optional visibility are checked', () => {
  const source = samples();
  assert.throws(() => packIrradianceGrid({ ...source, size: [1, 2, 2] }), /every axis/);
  assert.throws(() => packIrradianceGrid({ ...source, size: [32, 32, 32] }), /at most 4096/);
  assert.throws(() => packIrradianceGrid({ ...source, bounds: { min: [4, 2, 1], max: [4, 5, 6] } }), /increasing bounds/);
  assert.throws(() => packIrradianceGrid({ ...source, bounds: { min: [-3e38, 0, 0], max: [3e38, 1, 1] } }), /increasing bounds/);
  assert.throws(() => packIrradianceGrid({ ...source, maxRayDistance: undefined }), /finite positive distance/);
  const packed = packIrradianceGrid({ ...source, visibility: undefined, maxRayDistance: undefined });
  assert.equal(packed.visibility, false);
  assert.equal(packed.data[11], 0);
  assert.throws(() => packed.write(source), /visibility must match/);
  assert.throws(() => packed.write({ irradiance: new Float32Array(1) }), /complete probes/);
});

test('unsupported device limits yield explicit caps before allocating probe storage', () => {
  const source = samples();
  const mem = createMemory();
  const constrainedGpu = { limits: { maxStorageBufferBindingSize: 1024, maxBufferSize: 4096 } } as GPUDevice;
  const webgpu = createGpuIrradianceGrid(constrainedGpu, mem, source);
  assert.equal(webgpu.caps.supported, false);
  assert.match(webgpu.caps.reason ?? '', /WebGPU buffer limit/);
  assert.equal(webgpu.buffer, undefined);
  assert.throws(() => webgpu.update(source), /WebGPU buffer limit/);

  const constrainedGl = { caps: { maxTextureSize: 2048 }, gl: { getParameter: () => 16 } } as unknown as Gl;
  const webgl = createGlIrradianceGrid(constrainedGl, mem, source);
  assert.equal(webgl.caps.supported, false);
  assert.match(webgl.caps.reason ?? '', /WebGL 2 limits/);
  assert.equal(webgl.bind, undefined);
  assert.throws(() => webgl.update(source), /WebGL 2 limits/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtmosphere, type AtmosphereOptions } from '../../src/render/atmosphere.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';

const options: AtmosphereOptions = {
  position: [0, 0, 0], halfSize: [6, 4, 6], size: { width: 18, height: 24, depth: 18 },
  medium: { scattering: [1, 1, 1], extinction: 0.3 }, cloudBase: 0, cloudTop: 3, fog: 0.2,
  sun: { kind: 'directional', direction: [0, -1, 0], intensity: 3, castShadows: true },
};
const close = (x: number, ref: number) => assert.ok(Math.abs(x - ref) < 1e-10, x + ' != ' + ref);

test('two fronts converge and separate independently of growth and a reversal of the wind', () => {
  const air = createAtmosphere({ ...options, coverage: 0.1, growth: 0.05, wind: [2, 0], acceleration: [-1, 0],
    fronts: [{ center: [-2, 0], radius: 2, velocity: [1, 0], coverage: 0.8 },
      { center: [2, 0], radius: 2, velocity: [-1, 0], coverage: 0.5 }] });
  close(air.coverageAt(0, 0), 0.1);
  air.update(2);
  close(air.coverageAt(2, 0), 1 - 0.8 * 0.2 * 0.5);
  close(air.coverageAt(-3, 0), 0.2);
  close(air.densityAt(2, -4, 0), 0.2);
  close(air.densityAt(2, 1.5, 0), 0.92);
  const bytes = air.volume.density.slice();
  air.update(4);
  close(air.coverageAt(0, 0), 0.3);
  close(air.coverageAt(2, 0), 1 - 0.7 * 0.2);
  air.update(2);
  assert.deepEqual(air.volume.density, bytes);
});

test('ground fog keeps its documented density under a clear sky', () => {
  const air = createAtmosphere({ ...options, coverage: 0 });
  // The bottom cell centre is 1/6 m above the floor: smoothstep(23/24) * 0.2 * 255 = 50.7.
  assert.equal(air.volume.density[0], 51);
  close(air.densityAt(0, -4, 0), 0.2);
  close(air.densityAt(0, -2, 0), 0.1);
});

test('world detail moves with the integrated wind and depends on the time alone, not on earlier updates', () => {
  // With acceleration, a drift accumulated from the steps between updates would differ from the closed form.
  const moving = { ...options, coverage: 0.7, detailSize: 2, wind: [-1, 0.5], acceleration: [0.4, -0.2] } as const;
  const air = createAtmosphere(moving);
  const a = air.densityAt(1, 1, -1);
  assert.notEqual(a, air.densityAt(-0.2, 1, -0.4));
  air.update(3);
  // Drift at 3 s is 3 * (wind + acceleration * 3 / 2) = (-1.2, 0.6).
  close(air.densityAt(-0.2, 1, -0.4), a);
  for (const t of [0.5, 1.25, 7, 2.9, 3]) air.update(t);
  const direct = createAtmosphere(moving);
  direct.update(3);
  assert.deepEqual(air.volume.density, direct.volume.density);
});

test('transmission clips rays to world bounds and integrates closed-form fog and cloud profiles', () => {
  const air = createAtmosphere({ ...options, coverage: 1 });
  // Inside the plateau the entire 12 metre chord has unit density.
  close(air.transmittance([-200, 1.5, 0], [200, 1.5, 0], 1), Math.exp(-0.3 * 12));
  // Each smoothstep shoulder averages 1/2. Cloud integrates to 3 * 3/4, fog to 4 * 0.2 / 2.
  const depth = 0.3 * (2.25 + 0.4);
  // With 128 steps every profile joint falls on a step boundary, where the midpoint rule is exact for smoothstep
  // shoulders: its error sums h² / 24 * ∫f'', and f' is zero at both ends of each shoulder.
  close(air.transmittance([0, -4, 0], [0, 4, 0], 128), Math.exp(-depth));
  close(air.transmittance([0, 20, 0], [0, -20, 0], 128), Math.exp(-depth));
  // 97 steps leave the joints between samples. On each C1 piece the midpoint rule then errs by at most
  // length * h² / 24 * max|f''|: fog 0.2 * smoothstep(-y / 4) over 4 m has |f''| <= 0.2 * 6 / 16, and each cloud
  // shoulder smoothstep(4y / 3) over 0.75 m has |f''| <= 6 * 16 / 9.
  const h = 8 / 97, bound = 0.3 * h * h / 24 * (4 * 0.2 * 6 / 16 + 2 * 0.75 * 6 * 16 / 9);
  for (const [from, to] of [[[0, -4, 0], [0, 4, 0]], [[0, 20, 0], [0, -20, 0]]]) {
    const error = Math.abs(-Math.log(air.transmittance(from, to, 97)) - depth);
    assert.ok(error <= bound, `optical depth error ${error} exceeds ${bound}`);
  }
  close(air.transmittance([0, 1, 0], [0, 1, 0]), 1);
  close(air.transmittance([0, 5, 0], [6, 5, 0]), 1);
  assert.equal(air.densityAt(0, 3.25, 0), 0);
  assert.equal(air.densityAt(7, 1, 0), 0);
});

test('each scene receives its own current field once, flash motion and extinction use separate updates', () => {
  // No growth, wind or fronts: no input of the field moves, so between these times only the flash can change.
  const air = createAtmosphere({ ...options, coverage: 0.5, localLightSteps: 16,
    flash: { start: 5, duration: 2, velocity: [1, 0, 0], light: { kind: 'point', position: [0, 0, 0], intensity: 4, range: 1 } } });
  assert.equal(air.volume.receiveShadows, true);
  assert.equal(air.volume.localLightSteps, 16);
  assert.equal(air.lights[0], options.sun);
  let intensity = -1, x = -1, writes = 0;
  const scene = {
    writeVolume(i: number, data: Uint8Array) { assert.equal(i, 2); assert.equal(data, air.volume.density); writes++; },
    setLight(i: number, light: LightDesc) {
      assert.equal(i, 3);
      assert.equal(light.kind, 'point');
      intensity = light.intensity!;
      x = light.position![0];
    },
  };
  const n = air.volume.density.length;
  assert.equal(air.update(5, scene, 2, 3), n);
  assert.equal(intensity, 0);
  assert.equal(air.update(6, scene, 2, 3), 0);
  assert.equal(intensity, 4);
  assert.equal(x, 1);
  assert.equal(air.update(6, { ...scene }, 2, 3), n);
  assert.equal(air.update(7, scene, 2, 3), 0);
  assert.equal(intensity, 0);
  assert.equal(writes, 2);
  // Growing coverage changes the field at every step while the flash, outside its interval, stays dark.
  const growing = createAtmosphere({ ...options, coverage: 0.5, growth: 0.1,
    flash: { start: 5, duration: 2, light: { kind: 'point', position: [0, 0, 0], intensity: 4, range: 1 } } });
  let grown = 0;
  intensity = -1;
  const target = { ...scene, writeVolume(_: number, data: Uint8Array) { assert.equal(data, growing.volume.density); grown++; } };
  assert.equal(growing.update(1, target, 2, 3), n);
  assert.equal(growing.update(2, target, 2, 3), n);
  assert.equal(intensity, 0);
  growing.update(3);
  assert.equal(growing.update(3, target, 2, 3), n);
  assert.equal(growing.update(3, target, 2, 3), 0);
  assert.equal(grown, 3);
});

test('a destroyed scene receives nothing and reports no uploaded bytes', () => {
  const air = createAtmosphere({ ...options, coverage: 0.5, growth: 0.1,
    flash: { start: 0, duration: 2, light: { kind: 'point', position: [0, 0, 0], intensity: 4, range: 1 } } });
  let writes = 0, lights = 0, destroyed = false;
  const scene = {
    get destroyed() { return destroyed; },
    writeVolume() { writes++; },
    setLight() { lights++; },
  };
  assert.equal(air.update(1, scene), air.volume.density.length);
  destroyed = true;
  assert.equal(air.update(2, scene), 0);
  assert.equal(air.update(3, { ...scene, destroyed: true }), 0);
  assert.deepEqual([writes, lights], [1, 1]);
});

test('invalid extents, motion, light and sample budgets fail before rendering', () => {
  const front = { center: [0, 0], radius: 1, coverage: 0.5 } as const;
  const invalid: Partial<AtmosphereOptions>[] = [
    { halfSize: [1, 0, 1] }, { size: { width: 128, height: 128, depth: 128 } }, { coverage: 1.1 },
    { acceleration: [Infinity, 0] }, { fronts: [front, front, front] }, { fronts: [{ ...front, radius: 0 }] },
    { detailSize: -1 }, { cloudTop: 0 }, { localLightSteps: 65 },
    { flash: { start: 0, duration: 0, light: { kind: 'point', position: [0, 1, 0], range: 2 } } },
  ];
  for (const patch of invalid) assert.throws(() => createAtmosphere({ ...options, ...patch }));
  const air = createAtmosphere(options);
  assert.throws(() => air.update(NaN));
  assert.throws(() => air.transmittance([0, 0, 0], [0, 1, 0], 257));
});

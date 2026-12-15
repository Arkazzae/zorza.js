import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAtmosphere, type AtmosphereOptions } from '../../src/render/atmosphere.ts';

// Motion and coverage from the shared atmosphere example in the API reference.
const example: AtmosphereOptions = {
  position: [0, 40, 0], halfSize: [100, 50, 100], size: { width: 48, height: 32, depth: 48 },
  medium: { scattering: [1, 0.98, 0.95], extinction: 0.06, anisotropy: 0.3 },
  cloudBase: 22, cloudTop: 80, fog: 0.06, detailSize: 36, coverage: 0.12, growth: 0.01,
  wind: [1.5, 0], acceleration: [-0.05, 0],
  fronts: [{ center: [-50, 0], radius: 65, velocity: [2, 0], coverage: 0.8 },
    { center: [50, 0], radius: 65, velocity: [-2, 0], coverage: 0.9 }],
  sun: { kind: 'directional', direction: [0.4, -1, 0], intensity: 4, castShadows: true },
};

test('the example fronts leave the box by 168 seconds and full background coverage hides them from 88 seconds', () => {
  const weather = createAtmosphere(example);
  weather.update(87.9);
  assert.ok(weather.coverageAt(100, 100) < 1);
  weather.update(88);
  assert.equal(weather.coverageAt(100, 100), 1);
  assert.equal(weather.coverageAt(0, 0), 1);

  const moving = createAtmosphere({ ...example, growth: 0 });
  moving.update(167);
  assert.ok(moving.coverageAt(-100, 0) > example.coverage!);
  moving.update(168);
  assert.ok(Math.abs(moving.coverageAt(-100, 0) - example.coverage!) < 1e-12);
  assert.ok(Math.abs(moving.coverageAt(100, 0) - example.coverage!) < 1e-12);
});

test('the reference wind passes a cell per update at 5030 seconds and loses cell precision near 1.2 billion seconds', () => {
  const [wind] = example.wind!, [acceleration] = example.acceleration!;
  const cell = 2 * example.halfSize[0] / example.size.width;
  const speed = (t: number): number => Math.abs(wind + acceleration * t);
  assert.ok(speed(5029) < cell * 60 && speed(5031) > cell * 60);

  const drift = (t: number): number => wind * t + acceleration * t * t / 2;
  const spacing = (t: number): number => 2 ** (Math.floor(Math.log2(Math.abs(drift(t)))) - 52);
  assert.ok(spacing(1.2e9) < cell && spacing(1.201e9) >= cell);
});

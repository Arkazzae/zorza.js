import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createAtmosphere, type AtmosphereOptions } from '../../src/render/atmosphere.ts';
import { runProbe } from '../support/probe-process.ts';

// Detail, two fronts on their own courses, growth and a wind that reverses, so every time step changes the field.
const weather: AtmosphereOptions = {
  position: [0, 0, 0], halfSize: [6, 4, 6], size: { width: 18, height: 24, depth: 18 },
  medium: { scattering: [1, 1, 1], extinction: 0.3 }, cloudBase: -1, cloudTop: 3, fog: 0.3,
  coverage: 0.2, growth: 0.04, wind: [1.5, -0.5], acceleration: [-0.3, 0.1], detailSize: 2,
  fronts: [{ center: [-4, 0], radius: 3, velocity: [1, 0.2], coverage: 0.8 },
    { center: [4, 1], radius: 2.5, velocity: [-1.2, 0], coverage: 0.6 }],
  sun: { kind: 'directional', direction: [0, -1, 0], intensity: 3, castShadows: true },
};
const cells = 18 * 24 * 18, budget = 1000, every = Math.ceil(cells / budget);
const at = (call: number) => call * 0.05;

/** The field generated whole, in one call, for one time. */
function whole(seconds: number): Uint8Array {
  const air = createAtmosphere(weather);
  air.update(seconds);
  assert.equal(air.fieldTime, seconds);
  return air.volume.density;
}

function same(actual: Uint8Array, expected: Uint8Array, what: string): void {
  let differ = 0;
  for (let i = 0; i < expected.length; i++) if (actual[i] !== expected[i]) differ++;
  assert.ok(actual.length === expected.length && differ === 0, `${what}: ${differ} of ${expected.length} bytes differ`);
}

/** Cells the generator evaluated during `run`: it rounds exactly one value per cell. */
function generated(run: () => void): number {
  const round = Math.round;
  let n = 0;
  Math.round = (x: number) => { n++; return round(x); };
  try {
    run();
  } finally {
    Math.round = round;
  }
  return n;
}

test('a budget bounds the cells each update generates', () => {
  const air = createAtmosphere({ ...weather, budget });
  let total = 0, fields = 0;
  for (let call = 1; call <= 5 * every; call++) {
    const before = air.pendingCells, time = air.fieldTime;
    const n = generated(() => air.update(at(call)));
    assert.ok(n <= budget, `call ${call} generated ${n} cells`);
    // Each call spends its whole slice, short only where a field ends.
    assert.equal(n, Math.min(budget, before || cells));
    assert.equal(air.pendingCells, (before || cells) - n === 0 ? 0 : (before || cells) - n);
    if (air.fieldTime !== time) fields++;
    total += n;
  }
  assert.equal(fields, 5);
  assert.equal(total, fields * cells);
});

test('each published field equals the field generated whole for its time, byte for byte', () => {
  const air = createAtmosphere({ ...weather, budget });
  const received: [number, Uint8Array][] = [];
  const scene = { volumes: { 0: { write(data: Uint8Array) { received.push([air.fieldTime, data.slice()]); } } }, lights: { 1: { set() {} } } };
  for (let call = 1; call <= 6 * every; call++) air.update(at(call), scene);
  assert.equal(received.length, 7);
  for (const [seconds, data] of received) same(data, whole(seconds), `field for ${seconds} s`);
  // Neighbouring fields differ, so a field mixing the times of two slices could match neither.
  for (let i = 1; i < received.length; i++) assert.notDeepEqual(received[i][1], received[i - 1][1]);
});

test('a steadily advancing time publishes one field every ceil(cells / budget) updates', () => {
  const air = createAtmosphere({ ...weather, budget });
  const scene = { volumes: { 0: { write() {} } }, lights: { 1: { set() {} } } };
  const uploads: number[] = [];
  for (let call = 1; call <= 4 * every; call++) {
    const bytes = air.update(at(call), scene);
    if (bytes) uploads.push(call);
    assert.equal(bytes === 0 || bytes === cells, true);
    // The field completed on call n * every was started on the call after the previous one completed.
    const started = call < every ? 0 : (Math.floor(call / every) - 1) * every + 1;
    assert.equal(air.fieldTime, at(started), `field time after call ${call}`);
  }
  // The first update gives the scene the complete field from creation; later ones each bring a newer field.
  assert.deepEqual(uploads, [1, every, 2 * every, 3 * every, 4 * every]);
});

test('the first publish to a scene is a complete field, also while the next one is in progress', () => {
  const air = createAtmosphere({ ...weather, budget });
  let received: Uint8Array | undefined;
  const scene = () => ({ volumes: { 0: { write(data: Uint8Array) { received = data.slice(); } } }, lights: { 1: { set() {} } } });
  assert.equal(air.update(at(1), scene()), cells);
  same(received!, whole(0), 'first field');
  for (let call = 2; call <= every + 3; call++) air.update(at(call));
  assert.equal(air.fieldTime, at(1));
  assert.equal(air.pendingCells, cells - 3 * budget);
  assert.equal(air.update(at(every + 3), scene()), cells);
  same(received!, whole(at(1)), 'field during generation');
});

test('an unchanged time with nothing pending does no work, and stationary weather none at all', () => {
  const air = createAtmosphere({ ...weather, budget });
  const scene = { volumes: { 0: { write() {} } }, lights: { 1: { set() {} } } };
  let calls = 0, bytes = 0;
  while (air.fieldTime !== 2) { bytes += air.update(2, scene); calls++; }
  assert.deepEqual([calls, bytes, air.pendingCells], [every, 2 * cells, 0]);
  assert.equal(generated(() => { bytes = air.update(2, scene); }), 0);
  assert.equal(bytes, 0);
  const still = createAtmosphere({ ...weather, budget, growth: 0, wind: [0, 0], acceleration: [0, 0], fronts: [] });
  assert.equal(generated(() => { bytes = still.update(5, scene); }), 0);
  assert.deepEqual([bytes, still.fieldTime, still.pendingCells], [cells, 5, 0]);
});

test('without a budget the changing update generates the whole field, as before', () => {
  const air = createAtmosphere(weather);
  for (let call = 1; call <= 3; call++) {
    assert.equal(generated(() => air.update(at(call))), cells);
    assert.deepEqual([air.fieldTime, air.pendingCells], [at(call), 0]);
  }
  assert.equal(generated(() => air.update(at(3))), 0);
});

test('budget: true selects the default slice and invalid budgets fail at creation', () => {
  const large = createAtmosphere({ ...weather, size: { width: 64, height: 64, depth: 64 }, budget: true });
  large.update(1);
  assert.equal(large.pendingCells, 64 ** 3 - 12288);
  for (const bad of [0, -1, 2.5, NaN, Infinity, false]) {
    assert.throws(() => createAtmosphere({ ...weather, budget: bad as number }), /atmosphere budget/);
  }
});

test('updates allocate nothing, with or without a budget, as time advances or holds', async () => {
  // Synchronous V8 tiering, so warmup does not race background compilation.
  const script = fileURLToPath(new URL('./atmosphere-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = await runProbe([...flags, script]);
  assert.equal(run.status, 0, run.stderr || run.signal || 'atmosphere allocation probe failed');
});

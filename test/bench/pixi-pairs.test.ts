import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlOrder } from '../../tools/bench/pixi-controls.ts';
import { summarizeControls, pixiQuery, pageDigest, checkResume, backendOrder, CASES, judge, summarizeShot, type LaunchResult } from '../../tools/bench/pixi-pairs.ts';

function report(zorza: number, pixi: number, backend = 'webgpu', first = 'zorza') {
  const checks: { name: string; pass: boolean; measured: Record<string, unknown> }[] = [];
  function check(name: string, measured: Record<string, unknown>) { checks.push({ name, pass: true, measured }); }
  const cases = Object.fromEntries(CASES.map(name => {
    for (const phase of [0, 1]) check(`${name} matches every pixel in phase ${phase}`,
      { pixels: 0, maxDiff: 0, opaque: true, left: 512, right: 512 });
    const changed = name === 'labels' ? 19 : 9936;
    check(`${name} phase change produces new pixels`, { changed });
    if (name !== 'labels') check(`${name === 'sprites16' ? 16 : 17} textures match topmost pointer hits`, { wrong: 0, hits: 651, samples: 1024 });
    const draws = backend === 'webgl2' ? { zorza: 2, pixi: 1 } : { zorza: 1, pixi: 1 };
    check(`${name} observed both renderers' draws`, draws);
    const counters = (draws: number) => ({ idle: { draws, bufferBytes: 0, textureBytes: 0 }, update: { draws, bufferBytes: 64, textureBytes: 0 } });
    return [name, { changed, timing: { paintsPerSample: 8, median: { zorza, pixi }, samples: Array.from({ length: 24 }, () => ({ zorza, pixi })) },
      picking: name === 'labels' ? null : { medianMicroseconds: { zorza: 3, pixi: 9 } },
      api: { zorza: counters(draws.zorza), pixi: counters(draws.pixi) } }] as const;
  }));
  check('renderers report no validation errors', { errors: '' });
  return { ok: true, error: null, gpuErrors: { count: 0 }, exceptions: [], chrome: { version: 'Chrome/158' },
    stats: { backend, first, checksDone: true, passed: checks.length, failed: 0, checks, cases } };
}

const loads = { before: [1, 1, 1], after: [1, 1, 1] };
const clock = { isolated: true, minimumStepMs: 0.005, increments: 73 };
const launches = (n: number, ratio: (i: number) => number): LaunchResult[] =>
  Array.from({ length: n }, (_, i) => summarizeShot(report(1, ratio(i), 'webgpu', i % 2 ? 'pixi' : 'zorza'), i + 1, 'webgpu', loads));

test('small CPU controls require all 72 matching observations and identical work', () => {
  const rows = Array.from({ length: 9 }, (_, i) => i + 1).flatMap(group => controlOrder(group).flatMap(role =>
    backendOrder(group, ['webgpu', 'webgl2']).map(backend => {
      const shot = report(1, role === 'A' ? 2 : 1, backend, group % 2 ? 'zorza' : 'pixi');
      for (const name of CASES) Object.assign(shot.stats.cases[name].timing, { paintsPerSample: 32 });
      const row = summarizeShot(shot, group, backend, loads, 32);
      return { ...row, role, receipt: '', chrome: { version: 'Chrome/158', flags: [] },
        adapter: { vendor: 'amd', fallback: false }, glRenderers: { zorza: 'AMD', pixi: 'AMD' } };
    })));
  rows.forEach((r, i) => { r.receipt = i.toString(16).padStart(64, '0'); });
  const result = summarizeControls(rows);
  assert.equal(result.length, 6);
  for (const r of result) assert.equal(r.verdict.decision.verdict, 'win');
  const isolated = structuredClone(rows);
  for (const row of isolated) {
    row.clock = { ...clock };
    for (const name of CASES) {
      const sample = row.cases[name]!;
      sample.medianWindowSteps = { zorza: sample.zorza * 32 / clock.minimumStepMs, pixi: sample.pixi * 32 / clock.minimumStepMs };
    }
  }
  assert.deepEqual(summarizeControls(isolated, true), result.map(r => ({ ...r, isolatedClock: true })));
  assert.throws(() => summarizeControls(isolated, false), /unexpected isolated clock/);
  isolated[71].cases.labels!.medianWindowSteps!.pixi++;
  assert.throws(() => summarizeControls(isolated, true), /labels invalid pixi median window/);
  delete isolated[71].clock;
  assert.throws(() => summarizeControls(isolated), /invalid isolated clock/);
  assert.throws(() => summarizeControls(rows.slice(1)));
  const edits: ((input: typeof rows) => void)[] = [
    r => r[3].role = 'A', r => r[4].receipt = r[6].receipt, r => r[5].chrome.version = 'other',
    r => r[1].glRenderers.pixi = 'SwiftShader', r => r[0].adapter.fallback = true,
    r => r[7].cases.labels!.api.pixi.update.bufferBytes++,
    r => r[8].cases.sprites16!.samples.pop(), r => r[9].cases.sprites17!.paintsPerSample = 8,
  ];
  for (const edit of edits) {
    const changed = structuredClone(rows);
    edit(changed);
    assert.throws(() => summarizeControls(changed));
  }
});

test('isolated clocks require a measured step and ten steps in each full median window', () => {
  const shot = report(0.05 / 32, 0.1 / 32);
  for (const name of CASES) Object.assign(shot.stats.cases[name].timing, { paintsPerSample: 32 });
  const read = (evidence: unknown) => summarizeShot({ ...shot, clock: evidence }, 1, 'webgpu', loads, 32, true);
  const row = read(clock);
  assert.equal(row.ok, true, row.error ?? '');
  assert.deepEqual(row.clock, clock);
  for (const name of CASES) assert.deepEqual(row.cases[name]?.medianWindowSteps, { zorza: 10, pixi: 20 });
  for (const bad of [undefined, null, {}, { ...clock, isolated: false }, { ...clock, isolated: 1 },
    ...[0, -1, 0.1, 0.09999999999999, NaN, Infinity, '0.005'].map(minimumStepMs => ({ ...clock, minimumStepMs })),
    ...[0, 0.5, 10001, '73'].map(increments => ({ ...clock, increments }))]) {
    assert.match(read(bad).error!, /invalid isolated clock/);
  }
  const ordinary = summarizeShot(shot, 1, 'webgpu', loads, 32);
  assert.equal(ordinary.ok, true);
  assert.ok(!('clock' in ordinary));
  assert.throws(() => judge([ordinary, row]), /mixed clock/);
  const labels = shot.stats.cases.labels.timing;
  Object.assign(labels.median, { pixi: 0.045 / 32 });
  for (const pair of labels.samples) pair.pixi = labels.median.pixi;
  assert.match(read(clock).error!, /labels invalid pixi median window/);
  assert.equal(summarizeShot(shot, 1, 'webgpu', loads, 32).ok, true);
});

test('resuming a diagnostic rechecks isolated clock evidence and refuses a change of mode', () => {
  const out = mkdtempSync(join(tmpdir(), 'pixi-clock-'));
  try {
    const machine = { paints: 8, isolatedClock: true };
    const file = join(out, 'launch-1-webgpu.json');
    const row = summarizeShot({ ...report(0.01, 0.02), clock }, 1, 'webgpu', loads, 8, true);
    writeFileSync(join(out, 'machine.json'), JSON.stringify(machine));
    writeFileSync(file, JSON.stringify(row));
    checkResume(out, machine);
    assert.throws(() => checkResume(out, { paints: 8 }), /other inputs/);
    row.cases.sprites17!.medianWindowSteps!.zorza++;
    writeFileSync(file, JSON.stringify(row));
    assert.throws(() => checkResume(out, machine), /sprites17 invalid zorza median window/);
    writeFileSync(file, JSON.stringify(launches(1, () => 1)[0]));
    assert.throws(() => checkResume(out, machine), /invalid isolated clock/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the page hash covers split modules and ignores the staging path', () => {
  const dirs = [mkdtempSync(join(tmpdir(), 'pixi-a-')), mkdtempSync(join(tmpdir(), 'pixi-b-'))];
  try {
    for (const dir of dirs) {
      writeFileSync(join(dir, 'index.html'), 'test');
      writeFileSync(join(dir, 'part.js'), 'one');
    }
    assert.equal(pageDigest(dirs[0]), pageDigest(dirs[1]));
    writeFileSync(join(dirs[1], 'part.js'), 'two');
    assert.notEqual(pageDigest(dirs[0]), pageDigest(dirs[1]));
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('launches alternate which backend runs first', () => {
  assert.deepEqual(backendOrder(1, ['webgpu', 'webgl2']), ['webgpu', 'webgl2']);
  assert.deepEqual(backendOrder(2, ['webgpu', 'webgl2']), ['webgl2', 'webgpu']);
});

test('both backends keep the measured pairs in order and average the two central times independently', () => {
  for (const backend of ['webgl2', 'webgpu']) {
    const shot = report(11.5, 23, backend, 'pixi');
    const samples = Array.from({ length: 24 }, (_, i) => ({ zorza: 23 - i, pixi: i * 2 }));
    shot.stats.cases.labels.timing.samples.splice(0, 24, ...samples);
    const kept = summarizeShot(shot, 2, backend, loads);
    assert.equal(kept.ok, true, kept.error ?? '');
    assert.deepEqual(kept.cases.labels?.samples, samples);
    assert.deepEqual(kept.cases.labels?.api, shot.stats.cases.labels.api);
    assert.equal(kept.cases.labels?.changed, 19);
    assert.deepEqual(kept.cases.sprites16?.picking, { zorza: 3, pixi: 9 });
    assert.deepEqual(kept.checks?.results, shot.stats.checks);
    assert.equal(summarizeShot(shot, 1, backend, loads).ok, false);
  }
});

test('missing, negative or nonfinite samples and inconsistent or unmeasurable medians fail the launch', () => {
  const rejected = (shot: ReturnType<typeof report>) => assert.equal(summarizeShot(shot, 1, 'webgpu', loads).ok, false);
  for (const bad of [0, -1, NaN, Infinity]) {
    rejected(report(bad, 1));
    rejected(report(1, bad));
  }
  for (const bad of [-1, NaN, Infinity, null]) {
    const shot = report(1, 2);
    Object.assign(shot.stats.cases.labels.timing.samples[23], { pixi: bad });
    rejected(shot);
  }
  for (const n of [0, 23, 25]) {
    const shot = report(1, 2);
    shot.stats.cases.sprites16.timing.samples.length = n;
    rejected(shot);
  }
  const wrong = report(1, 2);
  Object.assign(wrong.stats.cases.sprites17.timing.median, { zorza: 1.01 });
  rejected(wrong);
  const absent = report(1, 2);
  Object.assign(absent.stats.cases.labels, { timing: null });
  rejected(absent);
});

test('a successful shot flag and a passing count alone cannot certify pixel, pointer, draw or validation checks', () => {
  const reject = (change: (shot: ReturnType<typeof report>) => void) => {
    const shot = report(1, 2);
    change(shot);
    assert.equal(summarizeShot(shot, 1, 'webgpu', loads).ok, false);
  };
  reject(s => { s.stats.backend = 'webgl2'; });
  reject(s => { s.gpuErrors.count = 1; });
  reject(s => { Object.assign(s, { exceptions: [{}] }); });
  reject(s => { s.ok = false; });
  reject(s => { s.stats.checksDone = false; });
  reject(s => { s.stats.failed = 1; });
  reject(s => { s.stats.checks.pop(); });
  reject(s => { s.stats.checks[1] = s.stats.checks[0]; });
  for (let i = 0; i < 15; i++) {
    reject(s => { s.stats.checks[i].pass = false; });
    reject(s => { s.stats.checks[i].name = 'unexpected'; });
  }
  reject(s => { s.stats.checks[0].measured.opaque = false; });
  reject(s => { s.stats.checks[1].measured.pixels = 1; });
  reject(s => { s.stats.checks[2].measured.changed = 1; });
  reject(s => { s.stats.checks[3].measured.wrong = 1; });
  reject(s => { s.stats.checks[4].measured.pixi = 2; });
  reject(s => { s.stats.checks[14].measured.errors = 'device lost'; });
  reject(s => { Object.assign(s.stats.cases.labels, { changed: 0 }); });
  for (const engine of ['zorza', 'pixi'] as const) for (const phase of ['idle', 'update'] as const) {
    reject(s => { s.stats.cases.sprites17.api[engine][phase].draws = 0; });
  }
});

test('a longer sample requires the requested number of paints in every case', () => {
  const shot = report(0.2, 0.5);
  for (const name of CASES) Object.assign(shot.stats.cases[name].timing, { paintsPerSample: 32 });
  assert.equal(summarizeShot(shot, 1, 'webgpu', loads, 32).ok, true);
  shot.stats.cases.labels = { ...shot.stats.cases.labels, timing: { ...shot.stats.cases.labels.timing, paintsPerSample: 8 } };
  const mixed = summarizeShot(shot, 1, 'webgpu', loads, 32);
  assert.equal(mixed.ok, false);
  assert.match(mixed.error!, /32 paints/);
});

test('nine launches decide by the sign count beyond the spread between launches, fewer stay undecided', () => {
  const ahead = judge(launches(9, i => 2 + (i % 3) * 0.02)).find(v => v.case === 'sprites16')!;
  assert.equal(ahead.diagnosticOnly, false);
  assert.equal(ahead.verdict, 'ahead');
  assert.equal(ahead.favourZorza, 9);
  const behind = judge(launches(9, i => 0.5 + (i % 3) * 0.01))[0];
  assert.equal(behind.verdict, 'behind');
  // Ratios that swing from 0.8 to 1.6 between launches make a margin as wide as their median's lead.
  const noisy = judge(launches(9, i => [1.1, 0.8, 1.6, 1.2, 1.05, 1.3, 0.9, 1.15, 1.4][i]))[0];
  assert.equal(noisy.verdict, 'tie within the spread');
  assert.equal(judge(launches(8, () => 2))[0].verdict, 'undecided');
});

test('legacy summaries are diagnostic only and resume rechecks the original samples', () => {
  const out = mkdtempSync(join(tmpdir(), 'pixi-evidence-'));
  try {
    const machine = { revision: 'A', paints: 8 };
    const file = join(out, 'launch-1-webgpu.json');
    writeFileSync(join(out, 'machine.json'), JSON.stringify(machine));
    const [row] = launches(1, () => 2);
    const legacy = { ...row, format: undefined, first: undefined };
    writeFileSync(file, JSON.stringify(legacy));
    assert.throws(() => checkResume(out, machine), /old launch/);
    assert.equal(judge([legacy])[0].diagnosticOnly, true);
    assert.deepEqual(judge([legacy])[0].ratios, [2]);
    row.cases.labels!.samples.pop();
    writeFileSync(file, JSON.stringify(row));
    assert.throws(() => checkResume(out, machine), /24 pairs/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('only an explicit alternate version can change the PixiJS page identity', () => {
  const pin = '8.22.0', base = { name: 'pixi.js', version: pin }, next = { ...base, version: '8.23.0' };
  assert.equal(pixiQuery(pin, base), '');
  assert.equal(pixiQuery(pin, next, next.version), '&pixi-version=8.23.0');
  assert.throws(() => pixiQuery(pin, next), /pixi.js@8.22.0/);
  assert.throws(() => pixiQuery(pin, base, next.version), /pixi.js@8.23.0/);
  assert.throws(() => pixiQuery(pin, { ...next, name: 'other' }, next.version), /pixi.js@8.23.0/);
  assert.throws(() => pixiQuery(pin, { ...base, version: '8.24.0' }, '8.24.0'), /--pixi-version/);
  assert.throws(() => pixiQuery(next.version, next, next.version), /fixture/);
  assert.throws(() => pixiQuery(undefined, next, next.version), /fixture/);
});

test('successful PixiJS launches cannot be relabelled with another revision', () => {
  const out = mkdtempSync(join(tmpdir(), 'pixi-resume-'));
  try {
    const machine = { revision: 'A', pixi: '8.22.0' };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(machine));
    writeFileSync(join(out, 'launch-1-webgpu.json'), JSON.stringify(launches(1, () => 1)[0]));
    checkResume(out, machine);
    assert.throws(() => checkResume(out, { ...machine, pixi: '8.23.0' }), /other inputs/);
    assert.throws(() => checkResume(out, { ...machine, revision: 'B' }), /other inputs/);
    assert.throws(() => checkResume(out, { ...machine, production: true }), /other inputs/);
    assert.throws(() => checkResume(out, { ...machine, paints: 32 }), /other inputs/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

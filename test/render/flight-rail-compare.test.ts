import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { compareFlightRails } from './flight-rail-compare.ts';

const sizes = [[1920, 804], [3840, 1608]] as const;
const modes = [['native', 100], ['upscale75', 75], ['upscale50', 50]] as const;

function shot(backend: string, width: number, height: number, candidate: boolean) {
  const page = 'examples/flight-check/index.html';
  const baseContrast = (backend === 'webgpu' ? 42 : 55) + width / 1000;
  const checks = modes.flatMap(([mode, scale]) => [
    { name: `${mode} raster sizes`, pass: true,
      measured: { sourceWidth: width * scale / 100, sourceHeight: height * scale / 100, canvasWidth: width, canvasHeight: height } },
    { name: `${mode} targets and backend`, pass: true, measured: { errors: 0, late: 0 } },
    { name: `${mode} moving foreground`, pass: true, measured: {
      contrast: baseContrast + scale / 10 + (candidate ? 1 : 0),
      variance: 3 + (candidate && scale === 50 ? 2 : 0),
    } },
  ]);
  return { ok: true, page, url: `http://localhost/${page}?native=1&backend=${backend}&width=${width}`,
    mode: 'plain', dpr: 1, devicePixelRatio: 1, gpuErrors: { count: 0 },
    chrome: { version: 'Chrome/100.0.0.0', flags: ['--headless=new'] },
    stats: { checksDone: true, backend, passed: checks.length, failed: 0, checks,
      native: { width, height }, upscale75: { width, height }, upscale50: { width, height } } };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zorza-flight-rail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline'), candidate = join(root, 'candidate');
  for (const dir of [baseline, candidate]) {
    mkdirSync(dir);
    for (const backend of ['webgpu', 'webgl2']) {
      for (const [width, height] of sizes) {
        writeFileSync(join(dir, `native-${backend}-${width}.json`), JSON.stringify(shot(backend, width, height, dir === candidate)));
      }
    }
  }
  return { baseline, candidate };
}

test('flight rails compare all twelve cells using the measured baseline and include the exact variance allowance', t => {
  const { baseline, candidate } = fixture(t);
  const result = compareFlightRails(baseline, candidate);
  assert.equal(result.ok, true);
  assert.equal(result.passed, 12);
  for (const row of result.rows) {
    assert.equal(row.contrastDelta, 1);
    assert.equal(row.varianceDelta, row.scale === 50 ? 2 : 0);
  }
  assert.equal(result.rows.find(row => row.backend === 'webgl2' && row.width === 3840 && row.scale === 100)?.baseline.contrast, 68.84);
});

test('flight rails require all four reports for each revision', t => {
  const { baseline, candidate } = fixture(t);
  rmSync(join(baseline, 'native-webgl2-3840.json'));
  assert.throws(() => compareFlightRails(baseline, candidate), /baseline.*native-webgl2-3840\.json.*ENOENT/);
});

test('flight rails reject reports swapped between backends even when the expected files exist', t => {
  const { baseline, candidate } = fixture(t);
  const gpu = join(candidate, 'native-webgpu-3840.json'), gl = join(candidate, 'native-webgl2-3840.json');
  renameSync(gpu, gpu + '.tmp');
  renameSync(gl, gpu);
  renameSync(gpu + '.tmp', gl);
  assert.throws(() => compareFlightRails(baseline, candidate), /expected webgpu but found webgl2/);
});

test('flight rail checks reject a variance regression at 4K even when all page checks pass', t => {
  const { baseline, candidate } = fixture(t);
  const report = shot('webgpu', 3840, 1608, true);
  report.stats.checks.find(check => check.name === 'native moving foreground')!.measured.variance = 3.01;
  writeFileSync(join(candidate, 'native-webgpu-3840.json'), JSON.stringify(report));
  const result = compareFlightRails(baseline, candidate);
  assert.equal(result.ok, false);
  assert.equal(result.passed, 11);
  assert.deepEqual(result.rows.filter(row => !row.variancePass).map(row => [row.backend, row.width, row.height, row.scale]),
    [['webgpu', 3840, 1608, 100]]);
});

test('the hold rule passes unchanged figures and fails any loss of contrast or rise of variance, at 50% too', t => {
  const { baseline } = fixture(t);
  assert.equal(compareFlightRails(baseline, baseline, true).ok, true, 'unchanged figures hold');
  assert.equal(compareFlightRails(baseline, baseline).ok, false, 'the 0.7.2 rule needs contrast to rise');
  const { candidate } = fixture(t);
  const result = compareFlightRails(baseline, candidate, true);
  assert.deepEqual(result.rows.filter(row => !row.variancePass).map(row => row.scale), [50, 50, 50, 50], 'no 2 to spare at 50%');
});

test('a failed page check that the comparison does not read is reported, not a stop; one it reads is a stop', t => {
  const { baseline, candidate } = fixture(t);
  const report = shot('webgl2', 1920, 804, true) as ReturnType<typeof shot> & { error?: string };
  report.stats.checks.push({ name: 'unjittered portal under a temporal view', pass: false, measured: {} } as never);
  Object.assign(report, { ok: false, error: 'page reported __zorza.error: check failed: unjittered portal under a temporal view {}' });
  Object.assign(report.stats, { failed: 1 });
  writeFileSync(join(candidate, 'native-webgl2-1920.json'), JSON.stringify(report));
  const result = compareFlightRails(baseline, candidate);
  assert.deepEqual(result.rows.find(row => row.backend === 'webgl2' && row.width === 1920)!.failedChecks.candidate,
    ['unjittered portal under a temporal view']);
  report.stats.checks.find(check => check.name === 'native moving foreground')!.pass = false;
  Object.assign(report.stats, { passed: report.stats.passed - 1, failed: 2 });
  writeFileSync(join(candidate, 'native-webgl2-1920.json'), JSON.stringify(report));
  assert.throws(() => compareFlightRails(baseline, candidate), /expected one passing "native moving foreground"/);
  Object.assign(report, { error: 'timed out after 60 s' });
  writeFileSync(join(candidate, 'native-webgl2-1920.json'), JSON.stringify(report));
  assert.throws(() => compareFlightRails(baseline, candidate), /failed checks only/);
});

test('flight rail contrast must improve even if variance decreases', t => {
  const { baseline, candidate } = fixture(t);
  const before = shot('webgl2', 1920, 804, false);
  const after = shot('webgl2', 1920, 804, true);
  const contrast = before.stats.checks.find(check => check.name === 'upscale75 moving foreground')!.measured.contrast;
  assert(typeof contrast === 'number');
  after.stats.checks.find(check => check.name === 'upscale75 moving foreground')!.measured = { contrast, variance: 2 };
  writeFileSync(join(candidate, 'native-webgl2-1920.json'), JSON.stringify(after));
  const result = compareFlightRails(baseline, candidate);
  assert.equal(result.ok, false);
  assert.deepEqual(result.rows.filter(row => !row.contrastPass).map(row => [row.backend, row.width, row.scale]), [['webgl2', 1920, 75]]);
});

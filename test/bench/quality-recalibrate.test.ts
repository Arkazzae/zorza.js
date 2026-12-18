import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { TOLERANCE_RUN } from '../../tools/qualify-072.ts';
import { MODELS } from '../../bench/quality/models.ts';
import { comparePictures, TILE } from '../../bench/quality/metrics.ts';
import { pairKey, type ModelResult } from '../../bench/quality/report.ts';
import { QUALITY_ENGINES, qualityInput, ZORZA_BACKENDS } from '../../bench/quality/suite.ts';
import { deriveTolerance, judge, summarise } from '../../bench/quality/verdict.ts';
import { recalibrate } from '../../bench/quality/recalibrate.ts';

const id = '123456789abc', commit = 'a'.repeat(40), hash = 'b'.repeat(64);
const [z, three, babylon] = QUALITY_ENGINES;
const size = { width: 1280, height: 960 };
const original = deriveTolerance(MODELS.filter(m => m.calibration).map(m => ({ model: m.name, mean: 2, local: 2 })), TOLERANCE_RUN)!;
const write = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

// Repeat one uniform measured tile to make a qualification-sized picture without rendering.
function uniform(delta: number) {
  const tile = (value: number) => ({ width: TILE, height: TILE, rgb: new Uint8Array(TILE * TILE * 3).fill(value) });
  const d = comparePictures(tile(64), tile(64 + delta));
  const columns = size.width / TILE, rows = size.height / TILE;
  const repeated = (a: number[]) => Array<number>(columns * rows).fill(a[0]);
  return { ...d, image: 'diff.png', tiles: { ...size, columns, rows, sum: repeated(d.tiles.sum),
    coveredSum: repeated(d.tiles.coveredSum), covered: repeated(d.tiles.covered) } };
}

function model(spec: typeof MODELS[number], gap: number, error: number): ModelResult {
  const engines = Object.fromEntries(QUALITY_ENGINES.map(engine => [engine, { ok: true, hash, notes: [], attempts: 1, warnings: [] }]));
  const m: ModelResult = {
    name: spec.name, feature: spec.feature, reason: spec.reason, calibration: !!spec.calibration,
    licences: [], pack: { ok: true, warnings: [] }, scene: null, engines,
    comparisons: { [pairKey(z, three)]: uniform(error), [pairKey(z, babylon)]: uniform(Math.abs(error - gap)),
      [pairKey(three, babylon)]: uniform(gap) },
    verdict: { overall: 'not judged', perReference: {}, note: '' },
  };
  m.verdict = judge(qualityInput(m, QUALITY_ENGINES), original);
  return m;
}

function fixture(dir: string) {
  const calibration = MODELS.filter(m => m.calibration), others = MODELS.filter(m => !m.calibration);
  const chunks = [calibration.slice(0, 6), [...calibration.slice(6), ...others]];
  const steps: { name: string; code: number }[] = [];
  const quality: Record<string, unknown> = {};
  write(join(dir, 'results', TOLERANCE_RUN + '-quality.json'), { meta: { size }, tolerance: original });
  for (const backend of ZORZA_BACKENDS) {
    const gap = backend === 'webgpu' ? 1 : 3;
    const models: Record<string, unknown> = {};
    for (const [k, chunk] of chunks.entries()) {
      const run = `q072-${id}-${backend}-${k}`;
      const path = join(dir, '.runs', run, 'quality');
      steps.push({ name: `reference suite ${run}, ${chunk.length} models`, code: 0 });
      const raw = chunk.map(m => m.calibration ? model(m, k === 0 ? 0 : gap, 1) : model(m, 0, 2));
      for (const m of raw) models[m.name] = { hash, pack: true, verdict: m.verdict.overall };
      write(join(path, 'raw', 'models.json'), raw);
      const slim = raw.map(m => ({ ...m, comparisons: Object.fromEntries(Object.entries(m.comparisons)
        .map(([key, { tiles: _, ...rest }]) => [key, rest])) }));
      write(join(path, 'report.json'), {
        meta: { name: run, zorzaBackend: backend, engineHash: commit, size, engines: QUALITY_ENGINES },
        tolerance: original, models: slim, summary: summarise(raw.map(m => ({ name: m.name, feature: m.feature, ...m.verdict }))),
      });
    }
    quality[backend] = { engineHash: commit, digest: hash, complete: true, expected: 51, pictures: 51, models,
      tolerance: { used: { mean: 2, local: 2, source: TOLERANCE_RUN }, derived: { mean: gap, local: gap, models: 12 } } };
  }
  write(join(dir, 'steps.json'), { id, version: 1, inputs: { commit, models: chunks.map(c => c.map(m => m.name)) }, steps });
  write(join(dir, 'summary.json'), { commit, dirty: null, quality, result: { stages: [{ name: 'quality', selected: true, status: 'complete' }] } });
}

test('replays 51 historical verdicts per backend and derives a separate tolerance across chunks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  fixture(dir);
  const { backends: { webgpu, webgl2 } } = recalibrate(dir, dir);
  assert.equal(webgpu.models.length, 51);
  assert.equal(webgl2.models.length, 51);
  assert.equal(webgpu.fresh.sample.length, 12);
  assert.equal(webgpu.fresh.mean, 1);
  assert.equal(webgl2.fresh.mean, 3);
  assert.equal(webgpu.counts.original.agrees, 51);
  assert.equal(webgpu.counts.fresh.differs, 39);
  assert.equal(webgl2.counts.fresh.agrees, 51);
  assert.deepEqual(webgpu.changes, MODELS.filter(m => !m.calibration).map(m => ({ name: m.name, from: 'agrees', to: 'differs' })));
  assert.ok(webgl2.changes.length > 0 && webgl2.changes.every(c => c.from === 'reference disagreement' && c.to === 'agrees'));

  const path = join(dir, '.runs', 'q072-' + id + '-webgpu-0', 'quality');
  const rawFile = join(path, 'raw', 'models.json'), reportFile = join(path, 'report.json');
  const raw: ModelResult[] = JSON.parse(readFileSync(rawFile, 'utf8'));
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  const comparison = raw[0].comparisons[pairKey(z, three)];
  comparison.tiles!.sum[0]--;
  comparison.tiles!.coveredSum[0]--;
  write(rawFile, raw);
  assert.throws(() => recalibrate(dir, dir), /tile totals/);
  comparison.tiles!.sum[0]++;
  comparison.tiles!.coveredSum[0]++;
  raw[0].verdict.note = 'changed';
  write(rawFile, raw);
  assert.throws(() => recalibrate(dir, dir), /raw records/);
  report.models[0].verdict.note = 'changed';
  write(reportFile, report);
  assert.throws(() => recalibrate(dir, dir), /historical verdict/);
  report.tolerance.mean++;
  write(reportFile, report);
  assert.throws(() => recalibrate(dir, dir), /metadata/);
  write(join(dir, 'steps.json'), { version: 1, id: 'bad' });
  assert.throws(() => recalibrate(dir, dir), /checkpoint/);
});

test('the replay uses all launches and preserves warnings and loader support', () => {
  const m = model(MODELS[0], 0, 1);
  m.pack.warnings.push('warning');
  m.extensionsUsed = ['KHR_xmp', 'KHR_materials_clearcoat'];
  m.engines[three].info = { extensions: ['KHR_materials_clearcoat'] };
  m.engines[three].more = [{ shot: 'second.png', hash, attempts: 1, meanLuma: 64, litFraction: 1 }];
  const again = three + '#2';
  m.comparisons[pairKey(z, again)] = uniform(3);
  m.comparisons[pairKey(again, babylon)] = uniform(2);
  const input = qualityInput(m, QUALITY_ENGINES);
  assert.equal(input.leftOut, 1);
  assert.deepEqual(input.extensions, ['KHR_materials_clearcoat']);
  assert.deepEqual(input.handles[three], input.extensions);
  assert.equal(input.references?.length, 2);
  assert.equal(judge(input, original).overall, 'differs');
  delete m.comparisons[pairKey(z, again)].tiles;
  assert.equal(qualityInput(m, QUALITY_ENGINES).against[three], null);
});

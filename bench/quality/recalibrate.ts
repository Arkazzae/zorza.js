// node bench/quality/recalibrate.ts <qualify-072 output directory> > recalculated.json
// Read-only replay. Keep the historical judgement even where local calibration changes it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { runDirectory } from '../../tools/bench/paths.ts';
import { TOLERANCE_RUN } from '../../tools/qualify-072.ts';
import { regionDistance, TILE } from './metrics.ts';
import { MODELS, UNSTEADY_LAUNCHES } from './models.ts';
import type { Comparison, ModelResult, QualityResult } from './report.ts';
import { QUALITY_ENGINES, qualityInput, qualityTolerance, ZORZA_BACKENDS, type ZorzaBackend } from './suite.ts';
import { deriveTolerance, distanceOf, judge, summarise, VERDICTS, type Tolerance } from './verdict.ts';

interface Checkpoint {
  version: number;
  id: string;
  inputs: { commit: string; models: string[][] };
  steps: { name: string; code: number | null }[];
}
interface Summary {
  commit: string;
  dirty: string | null;
  chrome: string;
  finished: string;
  result: { stages: { name: string; selected: boolean; status: string }[] };
  quality: Record<ZorzaBackend, {
    complete: boolean; pictures: number; expected: number; digest: string; engineHash: string;
    models: Record<string, { hash: string; pack: boolean; verdict: string }>;
    tolerance: { used: Omit<Tolerance, 'sample'>; derived: { mean: number; local: number; models: number } };
  }>;
}

function requireRecord(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error('Invalid quality evidence for ' + label);
}
const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'));
const specs = new Map(MODELS.map(m => [m.name, m]));
const size = { width: 1280, height: 960 };
const hash = /^[a-f0-9]{64}$/;

// report.json omits the tile sums. Check them against the full-frame measures before judging.
function checkTiles(d: Comparison, name: string): void {
  const t = d.tiles;
  requireRecord(t && t.width === size.width && t.height === size.height &&
    t.columns === Math.ceil(t.width / TILE) && t.rows === Math.ceil(t.height / TILE) &&
    [t.sum, t.coveredSum, t.covered].every(a => a.length === t.columns * t.rows && a.every(x => Number.isSafeInteger(x) && x >= 0)), name + ' tile grid');
  const area = TILE * TILE;
  requireRecord(t.covered.every((n, i) => n <= area && t.coveredSum[i] <= n * 3 * 255 &&
    t.coveredSum[i] <= t.sum[i] && t.sum[i] - t.coveredSum[i] <= (area - n) * 3 * 255), name + ' tile values');
  const all = regionDistance({ tiles: t }, () => true);
  requireRecord(all.mean === d.coveredMad && all.local === d.worstTile && all.covered / (t.width * t.height) === d.covered, name + ' tile totals');
}

function replay(bench: string, backend: ZorzaBackend, cp: Checkpoint, summary: Summary, original: Tolerance) {
  const q = summary.quality[backend];
  const { mean, local, source } = original;
  requireRecord(q.complete && q.pictures === 51 && q.expected === 51 && Object.keys(q.models).length === 51 &&
    q.engineHash && hash.test(q.digest) && same(q.tolerance.used, { mean, local, source }), backend + ' summary');
  const rows = new Map<string, ModelResult>();
  for (const [k, names] of cp.inputs.models.entries()) {
    const run = `q072-${cp.id}-${backend}-${k}`;
    const step = cp.steps.findLast(s => s.name === `reference suite ${run}, ${names.length} models`);
    requireRecord(step?.code === 0, run + ' checkpoint');
    const dir = runDirectory(bench, run, 'quality');
    const report = read<QualityResult>(join(dir, 'report.json'));
    const raw = read<ModelResult[]>(join(dir, 'raw', 'models.json'));
    const meta = report.meta;
    requireRecord(meta.name === run && meta.zorzaBackend === backend && meta.engineHash === q.engineHash &&
      same(meta.engines, QUALITY_ENGINES) && same(meta.size, size) && same(report.tolerance, original), run + ' metadata');
    const slim = JSON.parse(JSON.stringify(raw, (key, v) => key === 'tiles' && v && !Array.isArray(v) ? undefined : v));
    requireRecord(same(slim, report.models) && same(raw.map(m => m.name).sort(), [...names].sort()), run + ' raw records');
    const counts = summarise(raw.map(m => ({ name: m.name, feature: m.feature, ...m.verdict })));
    requireRecord(same(counts, report.summary), run + ' feature counts');
    for (const m of raw) {
      const spec = specs.get(m.name), saved = q.models[m.name];
      requireRecord(spec && !rows.has(m.name) && m.calibration === (spec.calibration === true) && m.pack.ok &&
        saved?.pack && saved.hash === m.engines.zorza.hash && saved.verdict === m.verdict.overall, run + ' ' + m.name);
      for (const engine of QUALITY_ENGINES) {
        const e = m.engines[engine];
        const expected = spec.unsteady?.some(u => u.engine === engine) ? UNSTEADY_LAUNCHES : 1;
        const launches = [e, ...(e.more ?? [])];
        requireRecord(e.ok && launches.length === expected && launches.every(l => hash.test(l.hash ?? '')), m.name + ' ' + engine);
      }
      rows.set(m.name, m);
    }
  }

  const raw = [...rows.values()];
  const fresh = qualityTolerance(raw, QUALITY_ENGINES);
  requireRecord(rows.size === 51 && fresh && fresh.sample.length === 12 &&
    same(q.tolerance.derived, { mean: fresh.mean, local: fresh.local, models: 12 }), backend + ' calibration');
  const models = raw.map(m => {
    const input = qualityInput(m, QUALITY_ENGINES);
    const pairs = input.references;
    requireRecord(pairs?.length, m.name + ' reference pairs');
    requireRecord(Object.values(input.against).every(list => list?.length), m.name + ' picture pairs');
    for (const d of Object.values(m.comparisons)) checkTiles(d, m.name);
    const a = judge(input, original), b = judge(input, fresh);
    // Compare the exact JSON form, including warning marks, groups and the reference chosen for each.
    requireRecord(same(JSON.parse(JSON.stringify(a)), m.verdict), backend + ' ' + m.name + ' historical verdict');
    return { name: m.name, hash: m.engines.zorza.hash, calibration: m.calibration,
      references: distanceOf(pairs[0]), original: a, fresh: b };
  });
  const counts = (key: 'original' | 'fresh') => Object.fromEntries(VERDICTS.map(v => [v, models.filter(m => m[key].overall === v).length]));
  const changes = models.filter(m => m.original.overall !== m.fresh.overall)
    .map(m => ({ name: m.name, from: m.original.overall, to: m.fresh.overall }));
  const detailsChanged = models.filter(m => !same(m.original, m.fresh)).map(m => m.name);
  return { digest: q.digest, engineHash: q.engineHash, fresh, counts: { original: counts('original'), fresh: counts('fresh') },
    changes, detailsChanged, models };
}

export function recalibrate(dir: string, bench = join(import.meta.dirname, '..')) {
  const s = read<Summary>(join(dir, 'summary.json')), cp = read<Checkpoint>(join(dir, 'steps.json'));
  requireRecord(cp.version === 1 && /^[a-f0-9]{12}$/.test(cp.id) && /^[a-f0-9]{40}$/.test(s.commit) &&
    s.commit === cp.inputs.commit && s.dirty === null && cp.inputs.models.flat().length === 51 && specs.size === 51, 'checkpoint');
  requireRecord(s.result.stages.some(x => x.name === 'quality' && x.selected && x.status === 'complete'), 'quality stage');
  requireRecord(s.quality.webgpu.engineHash === s.quality.webgl2.engineHash, 'engine hashes');
  const archive = read<QualityResult>(join(bench, 'results', TOLERANCE_RUN + '-quality.json'));
  const original = archive.tolerance && { ...archive.tolerance, source: TOLERANCE_RUN };
  requireRecord(same(archive.meta.size, size) && original && original.sample.length === 12 && same(deriveTolerance(original.sample, TOLERANCE_RUN), original), 'archive');
  const backends = Object.fromEntries(ZORZA_BACKENDS.map(b => [b, replay(bench, b, cp, s, original)] as const));
  return { commit: s.commit, id: cp.id, chrome: s.chrome, finished: s.finished, original, backends, consistent: true };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node bench/quality/recalibrate.ts <qualification-directory>');
    process.stdout.write(JSON.stringify(recalibrate(process.argv[2]), null, 2) + '\n');
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}

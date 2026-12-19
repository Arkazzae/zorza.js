// Untimed diagnostics for section 8 of the 0.8.0 plan. Only --check applies its accuracy targets.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createAdapter } from './adapters/engine.ts';
import { measureOverlaps, solidOf } from './overlap.ts';
import { classifyBodyLoss } from './retention.ts';
import { analyzeScene, type PhysicsAdapter } from './runner.ts';
import { buildPhysicsScene, type PScene } from './scenes.ts';

const seeds = [1, 2, 3, 4, 5, 6];
// Historical thresholds from 1af31a27. Angles are the final excess in radians.
const limits = { gapMm: 2.275, endMm: 0.0499, sampledMm: 0.1054, swing: 0.000177, twist: 0.000171, floor: 0 };

interface Row {
  revision: string; node: string; seed: number; complete: boolean; hash: string;
  steps: number; dynamicBodies: number; samples: number; awake: number; floor: number;
  gapMm: number; endMm: number; sampledMm: number;
  swing: number; twist: number; peakSwing: number; peakTwist: number;
}

/** Observe every fixed step. A part that passes through the floor counts once, even if it returns. */
export function ragdollSampler(scene: PScene, adapter: Pick<PhysicsAdapter, 'pose'>) {
  assert.ok(scene.container);
  const floor = scene.container;
  const dynamic = scene.bodies.map(b => b.dynamic), n = dynamic.length;
  const pair = (a: number, b: number) => Math.min(a, b) * n + Math.max(a, b);
  const linked = new Set(scene.joints.filter(j => j.noContact).map(j => pair(j.a, j.b)));
  const lost = new Set<number>(), pose = new Float64Array(7);
  const stats = { steps: 0, samples: 0, endMm: 0, sampledMm: 0, floor: 0 };
  function observe(): void {
    const step = ++stats.steps;
    const sample = step > scene.steps - 300 && step % 10 === 0;
    const solids = scene.bodies.map((body, i) => {
      if (!body.dynamic) return sample ? solidOf(body.shape, [...body.p, ...body.q]) : null;
      adapter.pose(i, pose);
      // The centre lies inside every part. Only centres below the plane can clear it entirely.
      if (!sample && pose[1] >= floor.floorTop) return null;
      const solid = solidOf(body.shape, pose);
      if (classifyBodyLoss(solid, floor, NaN) === 'throughFloor') lost.add(i);
      return solid;
    });
    stats.floor = lost.size;
    if (!sample) return;
    stats.endMm = 1000 * measureOverlaps(solids, dynamic, (a, b) => linked.has(pair(a, b))).maxDepth;
    stats.sampledMm = Math.max(stats.sampledMm, stats.endMm);
    stats.samples++;
  }
  return { observe, stats };
}

async function measure(seed: number, revision: string): Promise<Row> {
  const adapter = createAdapter();
  await adapter.init();
  const scene = buildPhysicsScene('ragdolls', seed);
  const { observe, stats } = ragdollSampler(scene, adapter);
  const advance = adapter.step.bind(adapter);
  adapter.step = () => { advance(); observe(); };
  const result = analyzeScene(adapter, 'ragdolls', {}, seed);
  assert.ok(result.complete && result.supported && result.steps === stats.steps);
  assert.equal(stats.endMm, 1000 * result.overlapsAtEnd.maxDepth);
  assert.ok(stats.floor >= result.lost.throughFloor);
  assert.ok(result.peakJointGapMm !== null);
  const c = result.checks;
  const row: Row = {
    revision, node: process.version, seed, complete: result.complete, dynamicBodies: result.dynamicBodies,
    ...stats, gapMm: result.peakJointGapMm, swing: Number(c.swingError), twist: Number(c.twistError),
    peakSwing: Number(c.peakSwingError), peakTwist: Number(c.peakTwistError), awake: result.awakeAtEnd, hash: result.hash,
  };
  validate(row);
  return row;
}

function validate(row: Row): void {
  assert.ok(row.complete === true && row.steps === 900 && row.dynamicBodies === 440 && row.samples === 30, 'incomplete ragdoll run');
  assert.ok(seeds.includes(row.seed) && typeof row.hash === 'string' && /^[0-9a-f]{8}$/.test(row.hash));
  assert.ok(typeof row.revision === 'string' && /^[0-9a-f]{40}$/.test(row.revision) && typeof row.node === 'string');
  for (const key of ['gapMm', 'endMm', 'sampledMm', 'swing', 'twist', 'peakSwing', 'peakTwist', 'floor', 'awake'] as const) {
    assert.ok(Number.isFinite(row[key]) && row[key] >= 0, `invalid ${key}`);
  }
  assert.ok(row.sampledMm >= row.endMm && row.peakSwing >= row.swing && row.peakTwist >= row.twist);
  for (const n of [row.floor, row.awake]) assert.ok(Number.isInteger(n) && n <= row.dynamicBodies);
}

export function ragdollReport(input: Row[], check = false) {
  const rows = [...input].sort((a, b) => a.seed - b.seed);
  assert.deepEqual(rows.map(row => row.seed), seeds, 'expected one run for each seed from 1 to 6');
  for (const row of rows) {
    validate(row);
    assert.ok(row.revision === rows[0].revision && row.node === rows[0].node, 'mixed revisions or Node versions');
  }
  const metrics = (Object.keys(limits) as (keyof typeof limits)[]).map(key => {
    const values = rows.map(row => row[key]).sort((a, b) => a - b);
    const median = (values[2] + values[3]) / 2, worst = values[5];
    const metric: { key: string; median: number; worst: number; limit?: number; pass?: boolean } = { key, median, worst };
    if (check) {
      metric.limit = limits[key];
      metric.pass = (key === 'floor' ? worst : median) <= metric.limit;
    }
    return metric;
  });
  return { complete: true, rows, metrics, ...(check ? { pass: metrics.every(m => m.pass) } : {}) };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { seed: { type: 'string' }, check: { type: 'boolean' } },
  });
  const revision = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
  if (values.seed !== undefined) {
    if (values.check || positionals.length || !/^[1-6]$/.test(values.seed)) {
      throw new Error('use --seed with one number from 1 to 6 and no other arguments');
    }
    console.log(JSON.stringify(await measure(Number(values.seed), revision())));
  } else {
    const rows: Row[] = positionals.map(path => JSON.parse(readFileSync(path, 'utf8')));
    if (!rows.length) {
      const head = revision();
      for (const seed of seeds) rows.push(await measure(seed, head));
    }
    const report = ragdollReport(rows, values.check);
    console.log(JSON.stringify(report));
    if (report.pass === false) process.exitCode = 1;
  }
}

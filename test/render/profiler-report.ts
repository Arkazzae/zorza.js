// Independent replay of tools/shot.ts reports. Reconstruct intervals from callback timestamps.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Observation } from '../../examples/profiler-check/profiler.ts';

assert.ok(process.argv.length > 2, 'supply a profiler-check report');
for (const path of process.argv.slice(2)) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(report.ok, report.error ?? path);
  const rows: Observation[] = report.stats.trace;
  assert.equal(rows.length, 40);
  const arrivals = rows.flatMap(r => r.arrivedOn === null ? [] : [r.arrivedOn]).sort((a, b) => a - b);
  assert.deepEqual(arrivals, rows.filter(r => r.readback === 'fresh').map(r => r.frame));
  for (const key of ['intervalMs', 'wallMs', 'cpuMs', 'updateMs', 'renderMs', 'gpuMs'] as const) {
    const values = key === 'intervalMs' ? rows.slice(1).map((r, i) => r.now - rows[i].now)
      : rows.map(row => row[key]).filter((n): n is number => n !== null);
    values.sort((a, b) => a - b);
    const rank = (p: number) => values[Math.trunc(p * values.length / 100)] ?? null;
    assert.deepEqual(report.stats.percentiles[key], { count: values.length, p50: rank(50), p95: rank(95), p99: rank(99) }, key);
  }
  console.log(path, rows.length, 'frames,', arrivals.length, 'GPU results, all 18 percentiles reproduced');
}

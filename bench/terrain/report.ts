// Read the JSON saved by tools/shot.ts. Compare image hashes only within the same backend.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? '.shots';
const rows = [];
for (const backend of ['webgpu', 'webgl2']) {
  let reference: string[] | undefined;
  for (const run of ['raw', 'height', 'pack', 'stream', 'stream-retry']) {
    const file = join(root, 'terrain-' + backend + '-' + run + '.json');
    const report = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(report.ok, true, report.error ?? file);
    const s = report.stats;
    const exercise = run === 'stream-retry';
    assert.equal(s.backend, backend);
    assert.equal(s.mode, exercise ? 'stream' : run);
    assert.equal(s.exercise, exercise);
    assert.equal(s.stream.loadsCancelled, Number(exercise));
    assert.equal(s.stream.failures, Number(exercise));
    assert.equal(s.hierarchy, exercise ? 63 : null);
    assert.equal(s.lateCompiles, 0);
    assert.equal(report.gpuErrors.count, 0);
    assert.equal(s.cacheHits, 1);
    assert.equal(s.records[2].transfers.length, 0);
    assert.deepEqual(s.checkpoints.map((c: { level: number }) => c.level), [0, 1, 0]);
    const images = s.checkpoints.map((c: { image: string }) => c.image);
    assert.equal(images[0], images[2]);
    assert.notEqual(images[0], images[1]);
    reference ??= images;
    assert.deepEqual(images, reference, 'different image in ' + file);
    if (exercise) continue;
    const c = s.records[0];
    const round = (x: number | null) => x === null ? '—' : x.toFixed(2);
    rows.push({ backend, run, bytes: c.transfers.reduce((n: number, t: { bytes: number }) => n + t.bytes, 0),
      ready: round(c.totalMs), geometryOrPack: round(c.geometryMs ?? c.packedMs), image: round(c.imageMs),
      submitted: round(s.submittedMs), readback: round(s.readbackMs), gpu: round(s.firstGpuMs), peak: s.peak.total });
  }
}
console.table(rows);

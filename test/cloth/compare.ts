// Run with node test/cloth/compare.ts <checkout of 93fb925ec> on an idle machine. Same small sheets, wind and elapsed time. The order of
// the two solvers reverses each round. Report step cost alone, with no mesh upload, renderer or test-runner load.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fabrics } from '../../src/cloth/fabric.ts';
import { createClothWorld as adaptive } from '../../src/cloth/simulation.ts';
assert.ok(process.argv[2], 'pass the path to the checkout with the original cloth solver');
const { createClothWorld: current }: typeof import('../../src/cloth/index.ts') = await import(
  pathToFileURL(resolve(process.argv[2], 'src/cloth/index.ts')).href,
);

const wind = [1, 0, 2], dt = 1 / 60, rounds = 8, frames = 120;
const before = current({ wind }), after = adaptive({ wind });
for (let i = 0; i < 20; i++) {
  const shape = { columns: 12, rows: 16, width: 2, height: 2.6, position: [i * 3, 2.8, 0] };
  before.add(shape);
  after.add({ ...shape, fabric: fabrics.cotton });
}
const pair = [
  { solver: 'original', step: () => before.step(dt), samples: new Float64Array(rounds * frames) },
  { solver: 'adaptive', step: () => after.step(dt), samples: new Float64Array(rounds * frames) },
];
for (const { step } of pair) for (let i = 0; i < frames; i++) step();
for (let round = 0; round < rounds; round++) {
  for (const { step, samples } of pair) {
    for (let i = 0; i < frames; i++) {
      const t = performance.now();
      step();
      samples[round * frames + i] = performance.now() - t;
    }
  }
  pair.reverse();
}
for (const points of [...before.cloths.map(c => c.positions), ...after.cloths.map(c => c.shown)]) {
  assert.ok(points.every(Number.isFinite));
  assert.ok(Math.abs(points.at(-1)!) > 0.0001, 'wind must move the hem');
}
for (const { solver, samples } of pair) {
  samples.sort();
  const ms = (q: number) => samples[Math.ceil(samples.length * q) - 1].toFixed(3);
  console.log(`${solver} (${samples.length} steps): median ${ms(0.5)} ms, p95 ${ms(0.95)} ms`);
}

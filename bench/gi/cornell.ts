// The Cornell gate at high sample counts (test/gi/cornell-reference.test.ts runs it at low ones): the producer's field
// at each of its three fixes against a path trace of the room on the same tracing core, the reference's own error,
// and what the remaining error is made of. See bench/gi/README.md for a run.
//
//   node bench/gi/cornell.ts [--samples 16384] [--out <scratch folder>]
//
// --samples sets the reference's first directions per lobe and seed (a square). With --out it also writes cornell.json
// there; it writes nothing else.
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';
import {
  activeProbes, average, cornellRoom, difference, MAX_BOUNCES, pathTrace, probeOrigins, STEPS, stepOptions, upToLength,
  type Difference, type Reference,
} from './cornell-reference.ts';

const { values } = parseArgs({ options: { samples: { type: 'string', default: '16384' }, out: { type: 'string' } } });
const samples = Number(values.samples);
const report: Record<string, unknown> = {};
const percent = (x: number) => `${(x * 100).toFixed(2)}%`.padStart(8);
const load = () => loadavg().map(v => v.toFixed(1)).join(' ');
const started = performance.now();
const timed = <T>(label: string, run: () => T): T => {
  const t = performance.now(), value = run();
  console.log(`  (${label}: ${((performance.now() - t) / 1000).toFixed(1)} s, load ${load()})`);
  return value;
};
const bake = (options: DiffuseGiOptions) => createDiffuseGi(options).bake();
/** The error with the reference's own error taken out: E|s − r̄|² = e² + Var r̄, and Var r̄ = E|A − B|²/4. */
const corrected = (d: Difference, own: number) => Math.sqrt(Math.max(0, d.rms * d.rms - own * own));
const row = (name: string, d: Difference, own?: number) =>
  `${name.padEnd(26)}${percent(d.rms)}${percent(d.max)}${percent(d.bias)}${own === undefined ? '' : percent(corrected(d, own))}`;
const header = (first: string, last = true) => `${first.padEnd(26)}${'RMS'.padStart(8)}${'max'.padStart(8)}${'bias'.padStart(8)}${last ? 'RMS−ref'.padStart(8) : ''}`;

console.log(`Cornell gate, ${new Date().toISOString()}, Node ${process.version}, ${cpus().length} cores, load ${load()}`);
const room = cornellRoom();
console.log(`Room: 5 × 5 × 5 probes ${room.bounds.min.join(', ')} to ${room.bounds.max.join(', ')}, ${room.raysPerProbe} rays per probe; `
  + `reference ${samples} first directions per lobe and seed, seeds 1 and 2.`);

// The producer at each step. Probe offsets and the active set depend on the geometry alone, so they must agree.
const grids = STEPS.map(step => bake(stepOptions(room, step)));
const active = activeProbes(grids[3]);
for (const grid of grids) {
  if (activeProbes(grid).some((v, p) => v !== active[p]) || grid.offsets!.some((v, i) => v !== grids[3].offsets![i])) {
    throw new Error('the steps disagree on probe offsets or the active set');
  }
}
const moved = grids[3].offsets!.filter(v => v !== 0).length;
console.log(`Active probes ${active.reduce((s, v) => s + v, 0)} of 125, moved offset components ${moved}.`);

// The reference: two seeds, compared with each other, then averaged.
console.log('\nReference');
const [a, b] = timed('two seeds', () => [pathTrace(room, grids[3], { samples, seed: 1 }), pathTrace(room, grids[3], { samples, seed: 2 })]);
const reference = average(a.irradiance, b.irradiance);
const mean = difference(reference, reference, active).mean;
const seeds = difference(a.irradiance, b.irradiance, active, mean);
// The averaged reference's own error: (A − B)/2 has the variance of (A + B)/2.
const own = { rms: seeds.rms / 2, max: seeds.max / 2 };
/** The share of the field, over active probes, in paths of more than `from` vertices. */
const share = (from: number) => {
  let tail = 0, total = 0;
  for (const r of [a, b]) {
    const head = upToLength(r, from);
    for (let p = 0; p < 125; p++) if (active[p]) for (let i = p * 18; i < p * 18 + 18; i++) { tail += r.irradiance[i] - head[i]; total += r.irradiance[i]; }
  }
  return tail / total;
};
console.log(`Mean lobe E/π ${mean.toFixed(4)}; paths ${a.paths + b.paths}, rays ${a.rays + b.rays}, back-face ends ${a.backfaces + b.backfaces}.`);
console.log(`Seed 1 against seed 2: RMS ${percent(seeds.rms)}, max ${percent(seeds.max)} of the mean.`);
console.log(`Error of their average: RMS ${percent(own.rms)}, max ${percent(own.max)}.`);
console.log(`Share of the field in paths longer than 9 vertices (beyond 8 bounces): ${percent(share(9))}; longer than 32: ${percent(share(32))}.`);
report.reference = { samples, mean, seeds, own, paths: a.paths + b.paths, rays: a.rays + b.rays, backfaces: a.backfaces + b.backfaces,
  beyond9: share(9), beyond32: share(32) };

// The direct solve against the reference's first vertex: the same integral by two quadratures.
const first = average(upToLength(a, 1), upToLength(b, 1));
const firstNoise = difference(upToLength(a, 1), upToLength(b, 1), active, mean);
const direct = difference(bake({ ...room, bounces: 0 }).irradiance, first, active, mean);
console.log(`\nDirect solve (bounces 0, every fix) against the reference's paths of one vertex:`);
console.log(header('', false));
console.log(row('direct solve', direct));
console.log(`its reference's own error: RMS ${percent(firstNoise.rms / 2)}, max ${percent(firstNoise.max / 2)}`);
report.direct = { direct, own: { rms: firstNoise.rms / 2, max: firstNoise.max / 2 } };

console.log(`\nThe gate: each step against the full reference (bounces ${MAX_BOUNCES} where on).`);
console.log(header('configuration'));
report.steps = STEPS.map((step, i) => {
  const d = difference(grids[i].irradiance, reference, active, mean);
  console.log(row(step.name, d, own.rms));
  return { step: step.name, ...d, corrected: corrected(d, own.rms) };
});
console.log(`reference's own error     ${percent(own.rms)}${percent(own.max)}`);

console.log('\nBounces, every fix on: against the full reference, and against its paths of at most bounces + 1 vertices.');
console.log(`${header('bounces')}${'≤B+1 RMS'.padStart(10)}${'bias'.padStart(8)}`);
report.bounces = timed('bounce sweep', () => Array.from({ length: MAX_BOUNCES + 1 }, (_, bounces) => {
  const grid = bake({ ...room, bounces }), d = difference(grid.irradiance, reference, active, mean);
  const exact = difference(grid.irradiance, average(upToLength(a, bounces + 1), upToLength(b, bounces + 1)), active, mean);
  console.log(`${row(String(bounces), d, own.rms)}${percent(exact.rms).padStart(10)}${percent(exact.bias)}`);
  return { bounces, ...d, corrected: corrected(d, own.rms), exact };
}));

console.log('\nRays per probe, every fix on:');
console.log(header('rays'));
report.rays = timed('ray sweep', () => [64, 128, 256, 512, 1024].map(rays => {
  const d = difference(bake({ ...room, raysPerProbe: rays }).irradiance, reference, active, mean);
  console.log(row(String(rays), d, own.rms));
  return { rays, ...d, corrected: corrected(d, own.rms) };
}));

// A 9 × 9 × 9 grid over the same bounds holds the 5 × 5 × 5 lattice at its even indices, bit for bit.
console.log('\nProbe spacing, every fix on, at the 125 shared lattice points:');
console.log(header('grid'));
report.spacing = timed('spacing', () => {
  const fine = bake({ ...room, size: [9, 9, 9] }), shared = new Float64Array(125 * 18), fineActive = activeProbes(fine);
  for (let p = 0; p < 125; p++) {
    const q = (p % 5) * 2 + 9 * ((Math.floor(p / 5) % 5) * 2) + 81 * (Math.floor(p / 25) * 2);
    shared.set(fine.irradiance.subarray(q * 18, q * 18 + 18), p * 18);
  }
  const coarse = difference(grids[3].irradiance, reference, active, mean), d = difference(shared, reference, active, mean);
  console.log(row('5 × 5 × 5', coarse, own.rms));
  console.log(row('9 × 9 × 9', d, own.rms));
  const fineMoved = new Set<number>();
  for (let i = 0; i < fine.offsets!.length; i++) if (fine.offsets![i] !== 0) fineMoved.add(Math.floor(i / 3));
  console.log(`9 × 9 × 9: ${fineActive.reduce((s, v) => s + v, 0)} of 729 probes active, ${fineMoved.size} moved out of a block.`);
  return { coarse, fine: { ...d, corrected: corrected(d, own.rms) } };
});

// The sun through albedo/π instead of the engine's diffuse lobe. Both traced along the same paths (seed 3), so their
// difference has little noise; added to the averaged reference, it gives a Lambert reference.
const pairedSamples = Math.max(1, Math.round(Math.sqrt(samples / 16))) ** 2;
console.log(`\nSurface model: the sun through albedo/π (Lambert) instead of the engine's dielectric diffuse lobe (${pairedSamples} per lobe).`);
report.lambert = timed('Lambert and engine along the same paths', () => {
  const engine = pathTrace(room, grids[3], { samples: pairedSamples, seed: 3 });
  const lambert = pathTrace(room, grids[3], { samples: pairedSamples, seed: 3, lambert: true });
  const shift = difference(lambert.irradiance, engine.irradiance, active, mean);
  const estimate = reference.map((v, i) => v + lambert.irradiance[i] - engine.irradiance[i]);
  const d = difference(grids[3].irradiance, estimate, active, mean);
  console.log(`Lambert against the engine's lobe, same paths: RMS ${percent(shift.rms)}, max ${percent(shift.max)}, bias ${percent(shift.bias)}.`);
  console.log(header(''));
  console.log(row('producer vs Lambert', d, own.rms));
  return { samples: pairedSamples, shift, producer: d };
});

// Inset 0: the producer's own convention, the walls on the grid's bounds. 32 boundary probes lie on two faces.
const edgeSamples = Math.max(1, Math.round(Math.sqrt(samples / 4))) ** 2;
console.log(`\nInset 0, the walls on the grid's bounds (reference ${edgeSamples} per lobe and seed):`);
report.inset0 = timed('inset 0', () => {
  const flat = cornellRoom(0), steps = STEPS.map(step => bake(stepOptions(flat, step)));
  const flatActive = activeProbes(steps[3]), origins = probeOrigins(flat, steps[3]);
  const [c, d] = [1, 2].map(seed => pathTrace(flat, steps[3], { samples: edgeSamples, seed }));
  const flatReference = average(c.irradiance, d.irradiance), flatMean = difference(flatReference, flatReference, flatActive).mean;
  const faces = (p: number) => {
    const x = origins[p * 3], y = origins[p * 3 + 1], z = origins[p * 3 + 2];
    return +(x === -1) + +(x === 1) + +(y === 0) + +(y === 2) + +(z === -1);
  };
  const classes: [string, Uint8Array][] = [
    ['all', flatActive], ['off edges', flatActive.map((v, p) => (v && faces(p) < 2 ? 1 : 0))], ['on an edge', flatActive.map((v, p) => (v && faces(p) >= 2 ? 1 : 0))],
  ];
  const flatDirect = bake({ ...flat, bounces: 0 }).irradiance, flatFirst = average(upToLength(c, 1), upToLength(d, 1));
  return classes.map(([name, mask]) => {
    const noise = difference(c.irradiance, d.irradiance, mask, flatMean).rms / 2;
    console.log(`${header(`${name}, ${mask.reduce((s, v) => s + v, 0)} probes`)}`);
    const rows = STEPS.map((step, i) => {
      const e = difference(steps[i].irradiance, flatReference, mask, flatMean);
      console.log(row(step.name, e, noise));
      return { step: step.name, ...e };
    });
    const check = difference(flatDirect, flatFirst, mask, flatMean);
    console.log(row('direct solve vs 1 vertex', check));
    console.log(`reference's own error     ${percent(noise)}`);
    return { name, probes: mask.reduce((s, v) => s + v, 0), noise, rows, direct: check };
  });
});

console.log(`\nTotal ${((performance.now() - started) / 1000).toFixed(0)} s, load ${load()}.`);
if (values.out) {
  mkdirSync(values.out, { recursive: true });
  writeFileSync(join(values.out, 'cornell.json'), `${JSON.stringify({ node: process.version, load: loadavg(), ...report }, null, 2)}\n`);
}

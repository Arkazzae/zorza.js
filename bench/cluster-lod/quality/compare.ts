// Simplifier quality at equal triangle counts, the measurement behind decision C2.
//
//   sh bench/fetch-vendors.sh        # once: installs the pinned meshoptimizer under bench/.vendor
//   node bench/cluster-lod/quality/compare.ts [--runs 5] [--spacing 128] [--fixtures ridge,tube]
//     [--ratios 0.5,0.25,0.1,0.05] [--check-spacing] [--json results.json]
//
// Every simplifier in registry.ts reduces every fixture to each ratio of its triangles. When one stops above
// the requested count, all are asked for the count it reached. Each output is measured once against the
// source (measure.ts; deterministic), then each call is timed separately. The gate table divides every
// entry's maximum and RMS distance by those of the entry marked 'gate'; C2 asks for at most 1.15. Beside it,
// the gate entry run on positions scaled by 10 shows how far its own figures move when only the rounding of
// its input changes, and --check-spacing repeats every measurement at half the sample spacing.
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { BASELINE_OPTIONS, loadMeshopt } from './baseline.ts';
import { matchCounts } from './counts.ts';
import { qualityFixtures, type QualityFixture } from './fixtures.ts';
import { boundingSphere, compareSurfaces, DEFAULT_SEED, prepareSurface, type Surface, type SurfaceQuality } from './measure.ts';
import { simplifiers, type SimplifiedMesh, type Simplifier } from './registry.ts';

const GATE = 1.15;
const NONE: ReadonlySet<number> = new Set();

interface Row {
  fixture: string;
  ratio: number;
  simplifier: string;
  requested: number;
  asked: number;
  triangles: number;
  quality: SurfaceQuality;
  half: SurfaceQuality | null;
  milliseconds: number[];
  median: number;
  deterministic: boolean;
}

interface Spread {
  fixture: string;
  ratio: number;
  max: number;
  rms: number;
}

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '5' },
    spacing: { type: 'string', default: '128' },
    fixtures: { type: 'string' },
    ratios: { type: 'string', default: '0.5,0.25,0.1,0.05' },
    'check-spacing': { type: 'boolean', default: false },
    json: { type: 'string' },
  },
});
const runs = Number(values.runs), divisor = Number(values.spacing), ratios = values.ratios!.split(',').map(Number);
if (!(Number.isInteger(runs) && runs >= 1)) throw new RangeError('--runs must be a positive integer');
if (!(divisor > 0)) throw new RangeError('--spacing is the radius divided by the sample spacing and must be positive');
if (!ratios.every(r => r > 0 && r <= 1)) throw new RangeError('--ratios must lie in (0, 1]');

const median = (list: number[]) => {
  const s = list.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const same = (a: Uint32Array, b: Uint32Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const bytes = (a: Float32Array | Uint32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const sameBytes = (a: Float32Array | Uint32Array, b: Float32Array | Uint32Array) => {
  const x = bytes(a), y = bytes(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
const fmt = (v: number) => v === 0 ? '0' : Math.abs(v) >= 1e-3 && Math.abs(v) < 1e4 ? v.toPrecision(4) : v.toExponential(2);
const pct = (v: number, radius: number) => `${(100 * v / radius).toPrecision(3)}%`;
const ratioText = (value: number, denominator: number) => denominator > 0 ? (value / denominator).toFixed(3) : 'n/a';

function surfaceOf(fixture: QualityFixture, out: SimplifiedMesh) {
  const m = fixture.mesh;
  return { positions: out.positions ?? m.positions, normals: out.normals ?? m.normals, uvs: out.uvs ?? m.uvs, indices: out.indices };
}

async function main(): Promise<void> {
  const entries: { name: string; role?: string; simplify: Simplifier }[] = [];
  for (const entry of simplifiers) entries.push({ name: entry.name, role: entry.role, simplify: await entry.load() });
  const gate = entries.findIndex(e => e.role === 'gate');
  if (gate < 0 || entries.filter(e => e.role === 'gate').length !== 1) throw new Error('registry.ts must mark exactly one entry as the gate');
  const { version } = await loadMeshopt();
  const wanted = values.fixtures?.split(',');
  const fixtures = qualityFixtures().filter(f => !wanted || wanted.includes(f.name));
  if (fixtures.length === 0) throw new Error(`No fixture named ${values.fixtures}`);

  const cpu = os.cpus()[0]?.model ?? 'unknown CPU';
  const started = os.loadavg()[0];
  console.log('# Simplifier quality at equal triangle counts\n');
  console.log(`${new Date().toISOString()}, Node ${process.version}, ${cpu} × ${os.cpus().length}, ${os.platform()} ${os.release()}.`);
  console.log(`Time: median of ${runs} calls of each simplifier at its final count, each through its adapter, so input checks and copies inside the adapter are included. Other processes share this machine (1-minute load average ${started.toFixed(2)} at start), so times are indicative.`);
  console.log(`Distance: two-sided, samples every R/${divisor} (R = source bounding-sphere radius) plus every vertex, seed 0x${DEFAULT_SEED.toString(16)}; max over both sides, RMS and mean pooled over both areas. Normal: shading-normal angle at simplified samples against the nearest source point. UV: distance modulo one repeat at the same points.`);
  console.log(`Baseline: meshoptimizer ${version} from bench/.vendor, simplifyWithAttributes, weights ${JSON.stringify(BASELINE_OPTIONS.attributeWeights)} (normal xyz, uv), flags ${JSON.stringify(BASELINE_OPTIONS.flags)}, error limit ${BASELINE_OPTIONS.targetError}. meshopt-pos is the same call with positions only.\n`);

  const rows: Row[] = [], spreads: Spread[] = [];
  for (const fixture of fixtures) {
    const { mesh, hasUvs } = fixture, n = mesh.indices.length / 3;
    const before = [mesh.positions.slice(), mesh.normals.slice(), mesh.uvs.slice(), mesh.indices.slice()];
    const { radius } = boundingSphere(mesh.positions, mesh.indices);
    const spacing = radius / divisor;
    const source = prepareSurface(mesh, spacing), sourceHalf = values['check-spacing'] ? prepareSurface(mesh, spacing / 2) : null;
    const measure = (out: SimplifiedMesh, at: Surface, s: number) =>
      compareSurfaces(at, prepareSurface(surfaceOf(fixture, out), s), { radius, uvs: hasUvs });
    const notes: string[] = [];
    console.log(`## ${fixture.name}: ${fixture.description}\n`);
    console.log(`${n.toLocaleString('en')} triangles, R = ${fmt(radius)}, sample spacing ${fmt(spacing)}, ${source.areaSamples.toLocaleString('en')} source samples.\n`);
    console.log('| ratio | simplifier | asked | reached | max | max / R | RMS | RMS / R | mean | mean / R | normal mean / max (°) | UV mean / max | ms |');
    console.log('| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const ratio of ratios) {
      const requested = Math.max(1, Math.round(n * ratio));
      const matched = matchCounts(entries.length, requested, (e, target) => {
        const out = entries[e].simplify(mesh.positions, mesh.normals, mesh.uvs, mesh.indices, NONE, target);
        return { triangles: out.indices.length / 3, result: out };
      });
      if (matched.target !== requested) {
        const stalled = entries.filter((_, e) => matched.runs[e].target === requested && matched.runs[e].triangles > requested).map(e => e.name);
        notes.push(`At ${ratio}: ${stalled.join(', ')} stopped at ${matched.target} above the requested ${requested}; every other entry was asked for ${matched.target}.`);
      }
      for (let e = 0; e < entries.length; e++) {
        const { result: out, target, triangles } = matched.runs[e];
        const quality = measure(out, source, spacing);
        const half = sourceHalf ? measure(out, sourceHalf, spacing / 2) : null;
        const milliseconds: number[] = [];
        let deterministic = true;
        for (let r = 0; r < runs; r++) {
          const t0 = performance.now();
          const again = entries[e].simplify(mesh.positions, mesh.normals, mesh.uvs, mesh.indices, NONE, target);
          milliseconds.push(performance.now() - t0);
          if (!same(again.indices, out.indices)) deterministic = false;
        }
        const row: Row = {
          fixture: fixture.name, ratio, simplifier: entries[e].name, requested, asked: target, triangles, quality, half,
          milliseconds, median: median(milliseconds), deterministic,
        };
        rows.push(row);
        if (!deterministic) notes.push(`${entries[e].name} at ${ratio} returned different indices on repeated calls.`);
        const q = quality;
        console.log(`| ${ratio} | ${entries[e].name} | ${target === requested ? requested : `${requested} → ${target}*`} | ${triangles} | ${fmt(q.max)} | ${pct(q.max, radius)} | ${fmt(q.rms)} | ${pct(q.rms, radius)} | ${fmt(q.mean)} | ${pct(q.mean, radius)} | ${q.normal!.mean.toFixed(2)} / ${q.normal!.max.toFixed(1)} | ${q.uv ? `${fmt(q.uv.mean)} / ${fmt(q.uv.max)}` : '-'} | ${row.median.toFixed(1)} |`);
      }
      // The gate entry on positions scaled by 10: the same mesh up to float32 rounding of the input.
      const scaled = mesh.positions.map(v => v * 10);
      const wobble = entries[gate].simplify(scaled, mesh.normals, mesh.uvs, mesh.indices, NONE, matched.runs[gate].target);
      if (wobble.positions === undefined) {
        const q = measure(wobble, source, spacing), base = rows[rows.length - entries.length + gate].quality;
        spreads.push({ fixture: fixture.name, ratio, max: q.max / base.max, rms: q.rms / base.rms });
      }
    }
    const after = [mesh.positions, mesh.normals, mesh.uvs, mesh.indices];
    if (!before.every((b, i) => sameBytes(b, after[i]))) notes.push('A simplifier modified its input arrays.');
    console.log(notes.length ? `\n${notes.map(note => `\\* ${note}`).join('\n')}\n` : '\nEvery entry was compared at the count requested.\n');
  }

  console.log(`## C2 gate: distance divided by ${entries[gate].name}'s at the same count (at most ${GATE})\n`);
  const references = entries.filter(e => e.role === 'reference').map(e => e.name);
  console.log(`"${entries[gate].name} ×10" is ${entries[gate].name} itself run on positions scaled by 10, which changes only the rounding of its input: how far the denominator moves on its own.${references.length ? ` The "vs" columns divide by the reference entries instead, for comparison only.` : ''}${values['check-spacing'] ? ' The h/2 columns repeat the measurement at half the sample spacing.' : ''}\n`);
  const halfHeader = values['check-spacing'] ? ' max ratio at h/2 | RMS ratio at h/2 |' : '';
  const referenceHeader = references.map(name => ` vs ${name} max / RMS |`).join('');
  console.log(`| fixture | ratio | triangles | simplifier | max ratio | RMS ratio | within ${GATE} |${halfHeader}${referenceHeader} ${entries[gate].name} ×10 max / RMS |`);
  console.log(`| --- | ---: | ---: | --- | ---: | ---: | --- |${values['check-spacing'] ? ' ---: | ---: |' : ''}${references.map(() => ' ---: |').join('')} ---: |`);
  for (const fixture of fixtures) {
    for (const ratio of ratios) {
      const group = rows.filter(r => r.fixture === fixture.name && r.ratio === ratio);
      const base = group.find(r => r.simplifier === entries[gate].name)!;
      const spread = spreads.find(s => s.fixture === fixture.name && s.ratio === ratio);
      for (const row of group) {
        if (row === base) continue;
        const maxRatio = row.quality.max / base.quality.max, rmsRatio = row.quality.rms / base.quality.rms;
        const half = row.half && base.half ? ` ${ratioText(row.half.max, base.half.max)} | ${ratioText(row.half.rms, base.half.rms)} |` : '';
        const versus = references.map(name => {
          const other = group.find(r => r.simplifier === name)!;
          return other === row ? ' - |' : ` ${ratioText(row.quality.max, other.quality.max)} / ${ratioText(row.quality.rms, other.quality.rms)} |`;
        }).join('');
        console.log(`| ${fixture.name} | ${ratio} | ${row.triangles} / ${base.triangles} | ${row.simplifier} | ${ratioText(row.quality.max, base.quality.max)} | ${ratioText(row.quality.rms, base.quality.rms)} | ${maxRatio <= GATE && rmsRatio <= GATE ? 'yes' : 'no'} |${half}${versus} ${spread ? `${spread.max.toFixed(3)} / ${spread.rms.toFixed(3)}` : '-'} |`);
      }
    }
  }
  console.log(`\n1-minute load average ${os.loadavg()[0].toFixed(2)} at the end.`);
  if (values.json) {
    writeFileSync(values.json, JSON.stringify({ node: process.version, cpu, version, divisor, runs, rows, spreads }, null, 2) + '\n');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

import { readFile } from 'node:fs/promises';
import { readTimingHealth, timingHealthReasons } from '../../tools/bench/browser-gate-health.ts';
import { type LaunchMachine } from '../../tools/bench/machine.ts';

interface Outcome { name: string; error: number; rgb: number[][]; }
interface ProbeReport {
  ok: boolean;
  size: { width: number; height: number };
  devicePixelRatio: number;
  chrome?: { version: string; flags: string[] };
  adapter?: { vendor: string; architecture: string; fallback: boolean };
  machine?: LaunchMachine;
  stats?: { gi: {
    backend?: string; engine?: string; three?: string; rays?: number; raysPerProbe?: number;
    size: number[]; updateBudget: number; direct: (Outcome | number[][])[]; outcomes: Outcome[];
  } };
}

const [candidateFile, comparatorFile] = process.argv.slice(2);
if (!candidateFile || !comparatorFile) throw new Error('Provide the candidate and pinned DDGI browser reports');
const [candidate, comparator] = await Promise.all([candidateFile, comparatorFile].map(async file =>
  JSON.parse(await readFile(file, 'utf8')) as ProbeReport));
const a = candidate.stats?.gi, b = comparator.stats?.gi;
if (!candidate.ok || !comparator.ok || a?.backend !== 'webgpu' || b?.engine !== 'pmndrs/gi' || b.three !== '187') {
  throw new Error('Expected successful WebGPU candidate and pinned DDGI reports');
}
if (JSON.stringify(a.size) !== JSON.stringify(b.size) || a.rays !== b.raysPerProbe || a.updateBudget !== b.updateBudget ||
    candidate.size.width !== comparator.size.width || candidate.size.height !== comparator.size.height ||
    candidate.devicePixelRatio !== comparator.devicePixelRatio || a.outcomes.length !== 6 || b.outcomes.length !== 6 ||
    !candidate.chrome || candidate.chrome.version !== comparator.chrome?.version ||
    JSON.stringify(candidate.chrome.flags) !== JSON.stringify(comparator.chrome.flags) ||
    !candidate.adapter || candidate.adapter.fallback || comparator.adapter?.fallback ||
    candidate.adapter.vendor !== comparator.adapter?.vendor || candidate.adapter.architecture !== comparator.adapter.architecture) {
  throw new Error('Scene settings differ between browser reports');
}
const nearBlack = (channels: number[]) => channels.length === 3 && channels.every(channel => channel >= 0 && channel <= 3);
const issues: string[] = [];
for (const report of [a, b]) {
  if (report.direct.length !== 6 || report.direct.some(outcome => !(Array.isArray(outcome) ? outcome : outcome.rgb).every(nearBlack))) issues.push('direct light reaches a receiver patch');
  if (!nearBlack(report.outcomes[1].rgb[1]) || !report.outcomes[2].rgb.every(nearBlack) ||
      !nearBlack(report.outcomes[3].rgb[0])) issues.push('sealed partitions transmit bounce');
}
const errors = a.outcomes.map((outcome, i) => {
  const other = b.outcomes[i];
  if (outcome.name !== other.name || !Number.isFinite(outcome.error) || !Number.isFinite(other.error)) throw new Error('Invalid paired scene outcomes');
  const difference = Math.abs(outcome.error - other.error);
  if (difference > 0.005) issues.push(`${outcome.name} RMS error differs by more than 0.005 linear RGB`);
  return { name: outcome.name, candidate: outcome.error, comparator: other.error, difference };
});
const telemetry = {
  candidate: timingHealthReasons(readTimingHealth(candidate.machine, null)),
  comparator: timingHealthReasons(readTimingHealth(comparator.machine, null)),
};
const eligible = issues.length === 0 && !telemetry.candidate.length && !telemetry.comparator.length;
console.log(JSON.stringify({ eligible, quality: issues, telemetry, errors }, null, 2));
process.exitCode = eligible ? 0 : 1;

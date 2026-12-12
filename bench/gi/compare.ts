import { readFile } from 'node:fs/promises';
import { inspectGi, pairedQuality, type ProbeReport } from './eligibility.ts';

const [candidateFile, comparatorFile] = process.argv.slice(2);
if (!candidateFile || !comparatorFile) throw new Error('Provide the candidate and pinned DDGI browser reports');
const [candidate, comparator] = await Promise.all([candidateFile, comparatorFile].map(async file =>
  JSON.parse(await readFile(file, 'utf8')) as ProbeReport));
const a = inspectGi(candidate, 'zorza'), b = inspectGi(comparator, 'ddgi');
const pair = pairedQuality(a, b);
const telemetry = { candidate: a.telemetry, comparator: b.telemetry };
const eligible = !pair.quality.length && !a.telemetry.length && !b.telemetry.length;
console.log(JSON.stringify({ eligible, ...pair, telemetry }, null, 2));
process.exitCode = eligible ? 0 : 1;

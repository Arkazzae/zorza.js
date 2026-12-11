import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateFeature, type FeatureReport } from './feature-decisions.ts';
import { featureCases, type Backend } from './feature-requirements.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  queue: { type: 'string' }, out: { type: 'string' }, revision: { type: 'string' },
} });
if (!values.queue && !positionals.length) {
  throw new Error('Provide --queue <qualification directory> or the paths of one or more feature JSON reports');
}
if (values.revision !== undefined && !/^[a-f0-9]{40}$/.test(values.revision)) throw new Error('--revision expects the full candidate commit ID');

const backends: Backend[] = ['webgpu', 'webgl2'];
const cells = backends.flatMap(backend => featureCases.map(name => ({
  key: `2d-${backend}-${name}`, name, backend,
})));
const files = [
  ...(values.queue ? cells.map(({ key }) => join(values.queue!, key + '.json')).filter(existsSync) : []),
  ...positionals,
];
const inputs = new Map<string, { report: FeatureReport; path: string; sha256: string }>();
for (const path of new Set(files.map(path => resolve(path)))) {
  const raw = await readFile(path, 'utf8');
  const report = JSON.parse(raw) as FeatureReport | null;
  const cell = cells.find(row => row.backend === report?.backend && row.name === report.case);
  if (!cell) throw new Error(`Invalid stock feature row in ${path}`);
  const earlier = inputs.get(cell.key);
  if (earlier) throw new Error(`Two inputs for ${cell.key}: ${earlier.path} and ${path}. Choose which run to evaluate.`);
  inputs.set(cell.key, { report: report!, path: relative(process.cwd(), path), sha256: createHash('sha256').update(raw).digest('hex') });
}

const rows = cells.map(({ key, name, backend }) => {
  const source = inputs.get(key);
  return { id: key, source: source && { path: source.path, sha256: source.sha256 },
    ...evaluateFeature(name, backend, source?.report, values.revision) };
});
const counts = Object.fromEntries(['pass', 'fail', 'hold', 'incomplete', 'review'].map(status => [
  status, rows.filter(row => row.status === status).length,
]));
const printed = JSON.stringify({ schema: 1, expectedRevision: values.revision, counts, rows }, null, 2) + '\n';
if (values.out) {
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(values.out, printed);
} else {
  process.stdout.write(printed);
}

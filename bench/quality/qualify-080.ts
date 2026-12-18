// node bench/quality/qualify-080.ts <v0.7.2 summary.json> <candidate summary.json> <candidate HEAD>
// Each checkout runs qualify-072.ts with the quality step selected. It checks all three engines' PNGs
// against the reports. Compare the decoded Zorza RGB hashes by name, independently of its Apple archive.
import { readFileSync } from 'node:fs';
import { MODELS } from './models.ts';

const RELEASE = '14809a5fd86088447235cdb59d1fa03f807007c0';
const names = MODELS.map(model => model.name);
type Picture = { hash: string; pack: boolean; verdict: string };
interface Summary {
  commit: string;
  dirty: string | null;
  chrome: string;
  cpu: string;
  result: { stages: { name: string; selected: boolean; status: string }[] };
  quality: Record<string, { complete: boolean; expected: number; pictures: number; models: Record<string, Picture> }>;
}

function validate(run: Summary, revision: string): void {
  if (run.commit !== revision || run.dirty !== null) throw new Error(`Expected clean revision ${revision}`);
  const stage = run.result.stages.find(s => s.name === 'quality');
  if (stage?.selected !== true || stage.status !== 'complete') throw new Error(`Incomplete quality stage at ${revision}`);
  for (const backend of ['webgpu', 'webgl2']) {
    const row = run.quality[backend];
    if (row?.complete !== true || row.expected !== 51 || row.pictures !== 51 || Object.keys(row.models).length !== 51) {
      throw new Error(`Expected 51 pictures on ${backend} at ${revision}`);
    }
    for (const name of names) {
      const model = row.models[name];
      if (model?.pack !== true || typeof model.hash !== 'string' || !/^[0-9a-f]{64}$/.test(model.hash)) {
        throw new Error(`Missing or invalid picture for ${name} on ${backend} at ${revision}`);
      }
    }
  }
}

export function comparePictures(control: Summary, candidate: Summary, head: string) {
  if (new Set(names).size !== 51 || names.length !== 51) throw new Error('Expected 51 distinct reference models');
  if (!/^[0-9a-f]{40}$/.test(head) || head === RELEASE) throw new Error('Expected a distinct candidate commit');
  validate(control, RELEASE);
  validate(candidate, head);
  if (!control.chrome || control.chrome === '?' || control.chrome !== candidate.chrome || !control.cpu || control.cpu !== candidate.cpu) {
    throw new Error('Expected matching Chrome and CPU records');
  }
  const backends = ['webgpu', 'webgl2'].map(backend => {
    const before = control.quality[backend].models, after = candidate.quality[backend].models;
    const changed = names.filter(name => before[name].hash !== after[name].hash)
      .map(name => ({ name, control: before[name].hash, candidate: after[name].hash }));
    const verdictChanges = names.filter(name => before[name].verdict !== after[name].verdict)
      .map(name => ({ name, control: before[name].verdict, candidate: after[name].verdict }));
    return { backend, matched: names.length - changed.length, changed, verdictChanges };
  });
  return { control: RELEASE, candidate: head, chrome: control.chrome, cpu: control.cpu, backends,
    identicalPictures: backends.every(row => row.changed.length === 0) };
}

if (import.meta.main) {
  try {
    const [control, candidate, head] = process.argv.slice(2);
    const read = (file: string): Summary => JSON.parse(readFileSync(file, 'utf8'));
    const result = comparePictures(read(control), read(candidate), head);
    console.log(JSON.stringify(result, null, 2));
    if (!result.identicalPictures) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 2;
  }
}

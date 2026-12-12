import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { QUIET_LIMITS } from '../../tools/bench/machine.ts';
import { completeFrameMetrics, hashServedTree, openRenderCheckpoint, type CheckpointGroup, type RenderCell, type RenderReference } from '../../tools/bench/render-checkpoint.ts';

const clean: RenderReference = {
  cpu: 3, gpu: 5, chrome: { version: 'Chrome/158', flags: ['--test'] },
  machine: { platform: 'darwin', foreignCpu: { cores: 0.1, top: [] }, idleGpuPercent: 0, limits: null },
  adapter: { vendor: 'apple', architecture: 'metal-3', description: '', fallback: false },
};
const limits = { cpu: 0.10, gpu: 0.15, ...QUIET_LIMITS };
const engines = ['a', 'b', 'c', 'd'];
const schedule: CheckpointGroup[] = [
  ...[0, 1, 2].map(rep => ({ phase: 'frame' as const, rep, cells: [1080, 1664].flatMap(height =>
    (['capped', 'uncapped'] as const).flatMap(mode => engines.map((_, i): RenderCell =>
      ({ engine: engines[(i + rep) % engines.length], mode, rep, width: 1920, height, scene: 'static10k' })))) })),
  ...[0, 1].map(rep => ({ phase: 'cold' as const, rep, cells: [1080, 1664].flatMap(height =>
    engines.map((_, i): RenderCell =>
      ({ engine: engines[(i + rep) % engines.length], rep, width: 1920, height, scene: 'load' }))) })),
];
const validate = (run: Record<string, unknown>) => run.required === true;
const groupRuns = (group: CheckpointGroup, reference = clean) => group.cells.map(cell => ({
  ...cell, ok: true, dirty: [], strictReference: { cpu: reference.cpu, gpu: reference.gpu }, required: true,
}));

test('interrupted render and cold captures reuse only complete counterbalanced repetitions', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-checkpoint-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'session.json');
  const begin = async (fresh = clean) => (await openRenderCheckpoint(path, { revision: 'candidate' }, schedule)).begin(fresh, validate, limits);
  const started = await begin();
  assert.equal(await started.commit(0, groupRuns(schedule[0]).slice(0, 11)), false);
  assert.equal((await begin()).groups.length, 0);
  const first = await begin();
  const firstRuns = groupRuns(schedule[0]);
  const dirty = { ...firstRuns[0], superseded: true, dirty: ['foreign CPU'] };
  assert.equal(await first.commit(0, [{ ...dirty, required: false }, ...firstRuns]), false);
  assert.equal(await first.commit(0, [dirty, ...firstRuns]), true);
  assert.equal(await first.commit(1, groupRuns(schedule[1]).slice(0, 8)), false);

  const resumed = await begin({ ...clean, cpu: 3.12 });
  assert.equal(resumed.anchor.cpu, clean.cpu);
  assert.equal(resumed.groups.length, 1);
  assert.equal(resumed.groups[0][0].superseded, true);
  assert.equal(schedule[resumed.groups.length].cells[0].engine, 'b');
  assert.equal(await resumed.commit(1, groupRuns(schedule[1], { ...clean, cpu: 3.12 })), false);
  assert.equal(await resumed.commit(1, groupRuns(schedule[1])), true);
  assert.equal(await resumed.commit(2, groupRuns(schedule[2])), true);
  assert.equal(await resumed.commit(3, groupRuns(schedule[3]).slice(0, 6)), false);
  assert.equal(await resumed.commit(4, groupRuns(schedule[4])), false);

  const coldResume = await begin();
  assert.equal(coldResume.groups.length, 3);
  assert.equal(await coldResume.commit(3, groupRuns(schedule[3])), true);
  assert.equal(await coldResume.commit(4, groupRuns(schedule[4])), true);
  const merged = (await begin()).groups.flat().filter(run => !run.superseded);
  assert.deepEqual(merged, schedule.flatMap(group => groupRuns(group)));
});

test('an empty checkpoint can recalibrate and a newly dirty suffix is discarded', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-checkpoint-frontier-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'session.json');
  const begin = async (ref: RenderReference) => (await openRenderCheckpoint(path, { revision: 'candidate' }, schedule)).begin(ref, validate, limits);
  await begin(clean);
  const fresh = { ...clean, cpu: 4 };
  const writer = await begin(fresh);
  assert.equal(writer.anchor.cpu, fresh.cpu);
  assert.equal(await writer.commit(0, groupRuns(schedule[0], fresh)), true);
  assert.equal(await writer.commit(1, groupRuns(schedule[1], fresh)), true);
  await writer.truncate(1);
  assert.equal((await begin(fresh)).groups.length, 1);
  await assert.rejects(begin(clean), /incompatible/);
});

test('wrong pins, order, metrics, duplicate clean cells and corrupt digests are declined', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-checkpoint-reject-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'session.json');
  const pins = { revision: 'candidate', bundle: 'same' };
  const writer = (await openRenderCheckpoint(path, pins, schedule));
  const run = await writer.begin(clean, validate, limits);
  const rows = groupRuns(schedule[0]);
  assert.equal(await run.commit(0, [{ ...rows[0], ok: false }, ...rows.slice(1)]), false);
  assert.equal(await run.commit(0, [{ ...rows[0], required: false }, ...rows.slice(1)]), false);
  assert.equal(await run.commit(0, [rows[1], rows[0], ...rows.slice(2)]), false);
  assert.equal(await run.commit(0, [rows[0], ...rows]), false);
  assert.equal(await run.commit(0, rows), true);

  for (const changed of [{ ...pins, revision: 'changed' }, { ...pins, bundle: 'changed' }]) {
    await assert.rejects(openRenderCheckpoint(path, changed, schedule), /inputs or schedule changed/);
  }
  await assert.rejects(openRenderCheckpoint(path, pins, schedule.slice(1)), /inputs or schedule changed/);
  const load = await openRenderCheckpoint(path, pins, schedule);
  for (const cpu of [2.4, 3.6]) await assert.rejects(load.begin({ ...clean, cpu }, validate, limits), /incompatible/);
  await assert.rejects(load.begin({ ...clean, machine: { ...clean.machine, idleGpuPercent: null } }, validate, limits), /unclean/);
  await assert.rejects(load.begin({ ...clean, chrome: { ...clean.chrome, version: 'Chrome/159' } }, validate, limits), /Chrome or GPU changed/);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  saved.groups[0].raw += ' ';
  await writeFile(path, JSON.stringify(saved));
  await assert.rejects((await openRenderCheckpoint(path, pins, schedule)).begin(clean, validate, limits), /raw digest changed/);
});

test('built payload pin ignores only volatile build metadata, including the tagged tree, and copied documentation', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-checkpoint-build-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, '.engine-trees', 'zorza-060', 'bench', 'bundles', 'zorza.js');
  const meta = join(temp, '.engine-trees', 'zorza-060', 'build-info.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, 'export const a = 1;');
  await writeFile(meta, '{"builtAt":1}');
  const before = await hashServedTree(temp);
  await writeFile(meta, '{"builtAt":2}');
  assert.equal(await hashServedTree(temp), before);
  await writeFile(join(dirname(file), 'README.md'), 'Documentation copied by the build');
  assert.equal(await hashServedTree(temp), before);
  await writeFile(file, 'export const a = 2;');
  assert.notEqual(await hashServedTree(temp), before);
});

test('timed measurement checks distinguish required windows from optional WebGL GPU telemetry', () => {
  const run = {
    cpu: { engine: { mean: 1, p99: 1 }, update: { mean: 1 } },
    intervals: { msPerFrame: 16.7, p99: 16.8, dropped: 0 },
    shot: { thumb: Array<number>(64 * 36).fill(1) },
  };
  assert.equal(completeFrameMetrics(run, false, false, false), true);
  assert.equal(completeFrameMetrics(run, true, false, false), false);
  assert.equal(completeFrameMetrics(run, false, true, false), false);
  const withGpu = { ...run, gpu: { busy: { p50: 1 }, samples: 24 } };
  assert.equal(completeFrameMetrics(withGpu, true, false, false), true);
  assert.equal(completeFrameMetrics(withGpu, true, false, true), false);
});

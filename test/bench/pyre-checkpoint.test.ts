import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { observedName, order, pairFile, reportName, schedule, sha256, writeRecord, type Observation } from '../../bench/pyre/checkpoint.ts';
import { siteDigest } from '../../bench/pyre/pins.ts';
import type { Shot } from '../../bench/pyre/sample.ts';

const formal = fileURLToPath(new URL('../../bench/pyre/formal.ts', import.meta.url));
const sha = '1'.repeat(64);
const sample = (lane: 'cpu' | 'pilot'): Shot => ({
  ok: true, page: 'pilot070-timing.html', mode: 'plain', size: { width: 448, height: 252 }, dpr: 1, frames: 1,
  url: `http://localhost:8000/pilot070-timing.html?backend=webgpu&lane=${lane}`,
  chrome: { version: 'Chrome/test', flags: ['--test'] }, adapter: { vendor: 'test GPU', fallback: false }, gpuErrors: { count: 0 },
  stats: { pyre: {
    lane, backend: 'webgpu', glRenderer: null, points: [[0, 1937280654], [144, 1], [144, 1], [144, 1]],
    thumbnailHash: sha, pngHash: sha, firstLateCompiles: 0, lateCompiles: 0,
    windows: { draw: Array(120).fill(1), pixels: Array(120).fill(1), submit: Array(120).fill(1),
      minimap: Array(20).fill(1), frame: Array(120).fill(1), capture: Array(12).fill(1), endPng: Array(12).fill(1) },
    metrics: { paint: 1, pixels: 1, submit: 1, minimap: 1, capture: 1, png: 1, firstFrame: 1, frameP99: 1 },
  } },
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zorza-test-pyre-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const work = join(root, 'work'), out = join(root, 'result'), site = join(work, 'site'), archive = join(work, 'zorzajs-test.tgz');
  mkdirSync(site, { recursive: true });
  mkdirSync(join(root, 'tools'));
  writeFileSync(join(site, 'pilot070-timing.html'), '<title>stock fixture</title>');
  writeFileSync(archive, Buffer.from('archive'));
  const manifest = join(work, 'prepared.json');
  function prepare(revision = sha) {
    writeFileSync(manifest, JSON.stringify({
      revision, pyre: '5a78c3ae770a831eb35e968fb5a93581744ab22e',
      siteSha256: siteDigest(site), archiveSha256: sha256(readFileSync(archive)),
    }));
  }
  prepare();
  writeFileSync(join(root, 'tools/shot.ts'), `
    import { appendFileSync } from 'node:fs';
    const params = new URLSearchParams(process.argv[process.argv.indexOf('--url-params') + 1]);
    const lane = params.get('lane');
    appendFileSync('calls', lane + '\\n');
    if (process.env.PYRE_TEST_STOP === lane || process.env.PYRE_TEST_STOP === 'all') process.exit(1);
    const samples = ${JSON.stringify({ cpu: sample('cpu'), pilot: sample('pilot') })};
    const output = samples[lane];
    if (process.env.PYRE_TEST_GPU) output.adapter.vendor = process.env.PYRE_TEST_GPU;
    if (process.env.PYRE_TEST_BAD === lane) output.stats.pyre.pngHash = '2'.repeat(64);
    if (process.env.PYRE_TEST_GPU_ERROR === lane) {
      output.ok = false;
      output.error = '1 GPU validation error(s)';
      output.gpuErrors.count = 1;
      process.exitCode = 1;
    }
    console.log(JSON.stringify(output));
  `);
  const run = (env: Record<string, string> = {}) => spawnSync(process.execPath,
    [formal, '--work', work, '--out', out, '--backend', 'webgpu', '--smoke'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
  const calls = () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : [];
  const report = () => JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  const collection = () => JSON.parse(readFileSync(join(out, 'collection.json'), 'utf8'));
  return { root, out, site, archive, manifest, prepare, run, calls, report, collection };
}

test('Pyre keeps the original strict schedule and counterbalance', () => {
  const groups = schedule(true);
  assert.equal(groups.length, 23);
  assert.deepEqual(groups.slice(0, 7).map(group => group.phase), ['compare', 'calibrate', 'calibrate', 'calibrate', 'calibrate', 'calibrate', 'validate']);
  assert.deepEqual(groups.slice(7).map(group => group.phase), Array.from({ length: 8 }, () => ['validate', 'compare']).flat());
  for (const [phase, count] of [['calibrate', 5], ['validate', 9], ['compare', 9]] as const) {
    assert.deepEqual(groups.filter(group => group.phase === phase).map(group => group.index), Array.from({ length: count }, (_, i) => i));
  }
  assert.deepEqual(order({ phase: 'compare', index: 1 }), [1, 0]);
});

test('Pyre replays a complete pair and recovers a full observed pair interrupted before sealing', async t => {
  for (const sealed of [true, false]) await t.test(sealed ? 'sealed' : 'observed', t => {
    const { out, run, calls, report, collection } = fixture(t);
    assert.equal(run({ PYRE_TEST_STOP: 'all' }).status, 1);
    const group = schedule(false)[0], batch = randomUUID();
    const observations: Observation[] = ([0, 1] as const).map(slot => {
      const report = reportName(group, batch, slot, 1), raw = Buffer.from(JSON.stringify(sample(slot === 0 ? 'cpu' : 'pilot')));
      writeFileSync(join(out, report), raw, { flag: 'wx' });
      return { position: slot, slot, report, sha256: sha256(raw), power: null };
    });
    if (sealed) writeRecord(join(out, pairFile(0)), { group, batch, observations });
    else for (const observation of observations) writeRecord(join(out, observedName(group, batch, observation.slot)), observation);
    const resumed = run({ PYRE_TEST_STOP: 'all' });
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.deepEqual(calls(), ['cpu']);
    assert.deepEqual(report().runs[0].reports, observations.map(item => item.report));
    assert.equal(collection().uncommittedReports.length, 1);
    assert.deepEqual(Object.keys(report()), ['strict', 'backend', 'cpu', 'host', 'os', 'prepared', 'signature', 'runs', 'failure', 'decision']);
    assert.ok(existsSync(join(out, pairFile(0))));
  });
});

test('Pyre repeats both slots of a partial pair and retains abandoned reports', t => {
  const { out, run, calls, report, collection } = fixture(t);
  const stopped = run({ PYRE_TEST_STOP: 'pilot' });
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /interrupted; see/);
  assert.ok(!existsSync(join(out, pairFile(0))));
  const left = readdirSync(out).find(name => /-slot-0-attempt-1\.json$/.test(name))!;
  const original = readFileSync(join(out, left));
  const resumed = run();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(calls(), ['cpu', 'pilot', 'cpu', 'pilot']);
  assert.ok(!report().runs[0].reports.includes(left));
  assert.equal(collection().uncommittedReports.length, 2);
  assert.deepEqual(readFileSync(join(out, left)), original);
});

test('Pyre refuses changed site bytes, archive bytes and repinned revisions on resume', t => {
  const { site, archive, prepare, run, calls } = fixture(t);
  assert.equal(run({ PYRE_TEST_STOP: 'all' }).status, 1);
  writeFileSync(archive, 'changed');
  assert.match(run().stderr, /package archive changed/);
  writeFileSync(archive, 'archive');
  writeFileSync(join(site, 'pilot070-timing.html'), 'changed');
  assert.match(run().stderr, /site changed/);
  prepare('2'.repeat(64));
  assert.match(run().stderr, /Saved Pyre inputs differ/);
  assert.deepEqual(calls(), ['cpu']);
});

test('Pyre rejects symbolic links for the site, manifest and package archive', t => {
  const { root, site, archive, manifest, run, calls } = fixture(t);
  const linked = join(site, 'extra.js');
  symlinkSync(manifest, linked);
  assert.match(run().stderr, /regular files and directories only/);
  rmSync(linked);
  for (const input of [archive, manifest]) {
    const target = join(root, 'saved');
    renameSync(input, target);
    symlinkSync(target, input);
    assert.match(run().stderr, /Expected a regular file/);
    rmSync(input);
    renameSync(target, input);
  }
  assert.deepEqual(calls(), []);
});

test('Pyre checks hardware on the first new slot and preserves a terminal rejection', t => {
  const { out, run, calls, report } = fixture(t);
  assert.equal(run({ PYRE_TEST_STOP: 'pilot' }).status, 1);
  const resumed = run({ PYRE_TEST_GPU: 'different GPU' });
  assert.equal(resumed.status, 1);
  assert.match(resumed.stderr, /Browser or hardware changed/);
  assert.equal(report().runs.length, 0);
  assert.ok(existsSync(join(out, 'rejected.json')));
  const terminal = readFileSync(join(out, 'report.json'));
  assert.match(run().stderr, /results are terminal/);
  assert.deepEqual(calls(), ['cpu', 'pilot', 'cpu']);
  assert.deepEqual(readFileSync(join(out, 'report.json')), terminal);
});

test('Pyre preserves a failed image comparison even if the terminal report was interrupted', t => {
  const { out, run, calls, report } = fixture(t);
  const rejected = run({ PYRE_TEST_BAD: 'pilot' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /State, minimap or PNG mismatch/);
  // Model the gap between the atomically published rejection and its final report.
  rmSync(join(out, 'report.json'));
  assert.equal(run().status, 1);
  assert.match(report().failure, /State, minimap or PNG mismatch/);
  assert.deepEqual(calls(), ['cpu', 'pilot']);
});

test('Pyre preserves a GPU validation rejection from nonzero Chrome stdout', t => {
  const { out, run, calls, report } = fixture(t);
  const rejected = run({ PYRE_TEST_GPU_ERROR: 'cpu' });
  assert.equal(rejected.status, 1);
  assert.match(report().failure, /GPU validation error/);
  assert.ok(existsSync(join(out, 'rejected.json')));
  assert.deepEqual(calls(), ['cpu']);
  // Model the process dying after Chrome wrote its report and before Pyre published the rejection.
  for (const name of ['report.json', 'collection.json', 'rejected.json']) rmSync(join(out, name));
  assert.equal(run().status, 1);
  assert.match(report().failure, /Saved browser rejection/);
  assert.deepEqual(calls(), ['cpu']);
});

test('Pyre preserves a stale lock and can resume after the owner archives it', t => {
  const { out, run, calls } = fixture(t);
  assert.equal(run({ PYRE_TEST_STOP: 'all' }).status, 1);
  const lock = join(out, 'active.lock'), stale = join(out, 'active.lock.stale-test');
  const owner = JSON.stringify({ host: 'test', pid: -1 });
  writeFileSync(lock, owner, { flag: 'wx' });
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /checkpoint is locked/);
  assert.deepEqual(calls(), ['cpu']);
  renameSync(lock, stale);
  const resumed = run();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFileSync(stale, 'utf8'), owner);
});

test('Pyre refuses noncontiguous seals and report SHA changes', async t => {
  for (const corrupted of ['gap', 'digest', 'order'] as const) await t.test(corrupted, t => {
    const { out, run, calls } = fixture(t);
    assert.equal(run({ PYRE_TEST_STOP: 'all' }).status, 1);
    const group = schedule(false)[0], batch = randomUUID();
    const observations: Observation[] = ([0, 1] as const).map(slot => {
      const report = reportName(group, batch, slot, 1), raw = Buffer.from(JSON.stringify(sample(slot === 0 ? 'cpu' : 'pilot')));
      writeFileSync(join(out, report), raw);
      return { position: slot, slot, report, sha256: sha256(raw), power: null };
    });
    if (corrupted === 'digest') writeFileSync(join(out, observations[0].report), 'changed');
    if (corrupted === 'order') observations.reverse();
    writeRecord(join(out, pairFile(corrupted === 'gap' ? 1 : 0)), { group, batch, observations });
    const attempted = run();
    assert.equal(attempted.status, 1);
    assert.match(attempted.stderr, /continuous schedule prefix|Saved report changed|Invalid observation/);
    assert.deepEqual(calls(), ['cpu']);
  });
});

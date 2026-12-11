import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parseQuietWait } from '../../tools/bench/browser-gate-health.ts';
import { changedTrees, measuredInputs } from '../../tools/bench/measured-inputs.ts';
import { qualificationLaunchArgs, qualificationRows, type QualificationRow } from '../../tools/bench/release-070-plan.ts';
import { pinChanges, qualificationDisposition, runQualification } from '../../tools/qualify-070.ts';

const pinsFor = (engine = 'engine-1', harness = 'harness-1') => ({ inputs: { engine, harness }, chromeVersion: 'Chrome 158' });
const ENGINE_TREE = 'engine tree (src, shaders, package.json, package-lock.json)';
const HARNESS_TREE = 'harness tree (bench without results, tools, the browser gate scripts and the examples the pages load)';

test('M5 qualification includes independent calibration before release rows and no diagnostic launches', () => {
  const rows = qualificationRows('/source', 'test', '/baseline');
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.ok(rows.findIndex(row => row.id === 'r1') < rows.findIndex(row => row.id.startsWith('f2-')));
  assert.ok(rows[0].args.includes('zorza,zorza-aa1,zorza-aa2,zorza-aa3'));
  assert.ok(rows.filter(row => row.id.startsWith('r2-')).every(row => row.args.includes('zorza-060=/baseline')));
  assert.ok(rows.filter(row => row.id.startsWith('f2-')).every(row => !row.args.includes('zorza-060=/baseline')));
  assert.ok(rows.some(row => row.id === 'volume-webgl2-shadows-ultra'));
  assert.ok(rows.some(row => row.id === '2d-webgpu-targets'));
  const stock = rows.filter(row => row.kind === 'stock');
  assert.equal(stock.length, 10);
  assert.ok(stock.every(row => row.id.startsWith('stock-paired-') && row.args[row.args.indexOf('--baseline-root') + 1] === '/baseline'));
  assert.ok(rows.every(row => !row.args.some(arg => ['--smoke', '--diagnostic', '--allow-busy'].includes(arg))));
});

test('quiet wait is validated and forwarded to each timed row in the published plan', () => {
  assert.equal(parseQuietWait(), 300);
  assert.equal(parseQuietWait('0'), 0);
  assert.equal(parseQuietWait('1500.5'), 1500.5);
  for (const invalid of ['', ' ', '-1', 'Infinity', 'NaN', '1e308', 'five']) {
    assert.throws(() => parseQuietWait(invalid), /quiet-wait/);
  }
  const plan = spawnSync(process.execPath, ['tools/qualify-070.ts', '--plan', '--quiet-wait', '1500.5'], { encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  const rows = JSON.parse(plan.stdout) as QualificationRow[];
  assert.equal(rows.length, 125);
  assert.deepEqual(rows.filter(row => !row.args.includes('--quiet-wait')).map(row => row.id),
    ['r1-bundle', 'r1', 'r2-bundle', 'r2', 'f2-bundle', 'f2']);
  for (const row of rows.filter(row => row.args.includes('--quiet-wait'))) assert.deepEqual(row.args.slice(-2), ['--quiet-wait', '1500.5']);
  assert.deepEqual(qualificationLaunchArgs(qualificationRows('/source', 'test', '/baseline')[0]).slice(-2), ['--quiet-wait', '300']);
  const invalid = spawnSync(process.execPath, ['tools/qualify-070.ts', '--plan', '--quiet-wait=-1'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /quiet-wait/);
  for (const script of ['bench/volume/run.ts', 'test/tools/gate-safe-area.ts', 'test/tools/gate-stepper.ts']) {
    const child = spawnSync(process.execPath, [script, '--quiet-wait=-1'], { encoding: 'utf8' });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /--quiet-wait expects a nonnegative finite number of seconds/);
  }
});

test('serial queue preserves partial outputs and resumes without repeating accepted rows', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-test-'));
  try {
    const rows: QualificationRow[] = ['a', 'b'].map(id => ({
      id, args: ['bench/render2d/run.ts', id], report: join(temp, `${id}.json`), kind: 'capture',
    }));
    const launched: string[][] = [];
    let interrupt = true;
    const run = (pins = pinsFor(), wait = 300) => runQualification(rows, temp, pins, Infinity, () => {}, async args => {
      const [, id] = args;
      launched.push(args.slice(1));
      await writeFile(join(temp, `${id}.json`), '{}');
      return id === 'b' && interrupt ? 1 : 0;
    }, join(temp, 'lock'), wait);
    await assert.rejects(run, /b stopped/);
    interrupt = false;
    await run(undefined, 1800);
    assert.deepEqual(launched, [['a', '--quiet-wait', '300'], ['b', '--quiet-wait', '300'], ['b', '--quiet-wait', '1800']]);
    await assert.rejects(() => run(pinsFor('engine-2')), /inputs changed since this run started: the engine tree/);
    await writeFile(rows[0].report, '{"different":true}');
    await assert.rejects(run, /evidence changed/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('progress follows the measured trees and records the HEAD of each row for information', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-pins-'));
  try {
    const rows: QualificationRow[] = ['a', 'b', 'c'].map(id => ({
      id, args: ['bench/render2d/run.ts', id], report: join(temp, `${id}.json`), kind: 'capture',
    }));
    let head = 'rev-1';
    const launched: string[] = [];
    const run = (pins: Record<string, unknown> = pinsFor(), limit = Infinity) => runQualification(rows, temp, pins, limit, () => head, async args => {
      launched.push(args[1]);
      await writeFile(join(temp, `${args[1]}.json`), '{}');
      return 0;
    }, join(temp, 'lock'));
    await run(undefined, 1);
    head = 'rev-2'; // A documentation commit: a new HEAD over the same measured trees.
    await run();
    assert.deepEqual(launched, ['a', 'b', 'c']);
    const progress = JSON.parse(await readFile(join(temp, 'progress.json'), 'utf8'));
    assert.equal(progress.pins.revision, undefined);
    assert.deepEqual(progress.revisions, ['rev-1', 'rev-2']);
    assert.deepEqual(['a', 'b', 'c'].map(id => progress.completed[id].revision), ['rev-1', 'rev-2', 'rev-2']);
    await assert.rejects(() => run(pinsFor('engine-1', 'harness-2')), new RegExp(`the ${HARNESS_TREE.replace(/[()]/g, '\\$&')} changed`));
    await assert.rejects(() => run(pinsFor('engine-2', 'harness-2')), /the engine tree .* changed; the harness tree/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('pin changes name the changed tree, other pins and progress pinned to HEAD by an earlier queue', () => {
  assert.deepEqual(pinChanges(pinsFor(), pinsFor()), []);
  assert.deepEqual(pinChanges(pinsFor(), pinsFor('engine-2')), [`the ${ENGINE_TREE} changed`]);
  assert.deepEqual(pinChanges(pinsFor(), { ...pinsFor(), chromeVersion: 'Chrome 159' }), ['chromeVersion']);
  assert.deepEqual(pinChanges({ revision: 'a'.repeat(40), chromeVersion: 'Chrome 158' }, pinsFor()),
    ['this progress pins a checkout revision from an earlier queue version', 'inputs']);
});

test('measured trees skip documentation, results and unrelated tests but not engine or harness content', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-trees-'));
  const git = (...args: string[]): void => {
    const result = spawnSync('git', ['-c', 'user.name=Queue Test', '-c', 'user.email=queue@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', ...args], { cwd: temp, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const put = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(join(temp, path)), { recursive: true });
    await writeFile(join(temp, path), text);
  };
  try {
    git('init', '-q');
    for (const path of ['src/engine.ts', 'shaders/frame.wgsl', 'package.json', 'bench/render2d/run.ts', 'bench/README.md', 'bench/results/old.md',
      'tools/bench.ts', 'examples/2d-check/main.ts', 'examples/platformer-room/room.ts', 'test/tools/gate-stepper.ts', 'test/render/unit.test.ts',
      'docs/plan.md']) await put(path, path);
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = measuredInputs(temp);
    for (const path of ['bench/README.md', 'bench/results/new.json', 'examples/platformer-room/room.ts', 'test/render/unit.test.ts', 'docs/plan.md']) {
      await put(path, 'edited');
    }
    assert.deepEqual(measuredInputs(temp), base);
    git('add', '.');
    git('commit', '-qm', 'docs');
    assert.deepEqual(measuredInputs(temp), base);
    await put('src/engine.ts', 'edited');
    assert.throws(() => measuredInputs(temp), /requires committed engine and harness inputs/);
    git('commit', '-qam', 'engine');
    const engine = measuredInputs(temp);
    assert.deepEqual(changedTrees(base, engine), [ENGINE_TREE]);
    await put('src/new.ts', 'untracked');
    assert.throws(() => measuredInputs(temp), /requires committed/);
    await rm(join(temp, 'src/new.ts'));
    for (const path of ['examples/2d-check/main.ts', 'test/tools/gate-stepper.ts', 'tools/bench.ts']) {
      const before = measuredInputs(temp);
      await put(path, 'edited');
      git('commit', '-qam', path);
      assert.deepEqual(changedTrees(before, measuredInputs(temp)), [HARNESS_TREE]);
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('a feature row resumes its partial samples only at the HEAD that collected them', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-feature-resume-'));
  try {
    const row: QualificationRow = { id: '2d-webgpu-hooks', kind: 'feature', report: join(temp, 'hooks.json'),
      args: ['bench/render2d/features.ts', '--backend', 'webgpu', '--case', 'hooks'] };
    let head = 'rev-1';
    const resumed: boolean[] = [];
    const run = () => runQualification([row], temp, pinsFor(), Infinity, () => head, async args => {
      resumed.push(args.includes('--resume'));
      await writeFile(row.report, JSON.stringify({ aaProtocol: 'independent-cd', revision: head, harnessRevision: head,
        stopped: 'Timing launch stayed dirty: hooks/webgpu/a: foreign CPU 0.7 cores' }));
      return 1;
    }, join(temp, 'lock'));
    await assert.rejects(run, /stopped before a complete result/);
    await assert.rejects(run, /stopped before a complete result/);
    head = 'rev-2';
    await assert.rejects(run, /stopped before a complete result/);
    assert.deepEqual(resumed, [false, true, false]);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('qualification verifies fresh and coherently stale vendor trees against the tracked requirements', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-vendor-'));
  try {
    const { dependencies } = JSON.parse(await readFile(new URL('../../bench/vendor-package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    async function install(versionOverride: Record<string, string> = {}) {
      const versions = { ...dependencies, ...versionOverride };
      const packages = { '': { dependencies: versions }, ...Object.fromEntries(Object.entries(versions).map(([name, version]) =>
        [`node_modules/${name}`, { version }])) };
      await writeFile(join(temp, 'versions.json'), JSON.stringify(versions));
      await writeFile(join(temp, 'package-lock.json'), JSON.stringify({ packages }));
      for (const [name, version] of Object.entries(versions)) {
        const dir = join(temp, 'node_modules', name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'package.json'), JSON.stringify({ version }));
      }
    }
    const { verifyReleaseVendors } = await import('../../tools/bench/release-070-vendors.ts');
    await install();
    verifyReleaseVendors(temp);
    await writeFile(join(temp, 'node_modules/three/package.json'), '{"version":"0.186.0"}');
    assert.throws(() => verifyReleaseVendors(temp), /vendor three differs from its tracked pin/);
    await install({ three: '0.186.0' });
    assert.throws(() => verifyReleaseVendors(temp), /vendor three differs from its tracked pin/);
    await install();
    const recorded = { ...dependencies };
    delete recorded['pixi-filters'];
    await writeFile(join(temp, 'versions.json'), JSON.stringify(recorded));
    assert.throws(() => verifyReleaseVendors(temp), /vendor pixi-filters differs from its tracked pin/);
    await install();
    verifyReleaseVendors(temp);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('same-case volume launches cannot change browser or adapter', async () => {
  const { requireMatchingBrowser } = await import('../../tools/bench/browser-gate-health.ts');
  const match = requireMatchingBrowser();
  const chrome = { version: 'Chrome/158', flags: ['--test'] };
  const adapter = { vendor: 'apple', architecture: 'metal-3', fallback: false };
  match(chrome, adapter);
  match(chrome, { fallback: false, architecture: 'metal-3', vendor: 'apple' });
  assert.throws(() => match({ ...chrome, version: 'Chrome/159' }, adapter), /Browser or hardware changed/);
  assert.throws(() => match(chrome, { ...adapter, architecture: 'rdna-4' }), /Browser or hardware changed/);
});

test('shadows need matched Three.js quality for a release verdict and WebGL reports cost only', () => {
  const row = qualificationRows('/source', 'test', '/baseline').find(row => row.id === 'volume-webgpu-shadows-medium')!;
  const report = { strict: true, releaseMachine: true, shots: { a: Array(9).fill(null) }, qualified: true, releaseGate: true };
  assert.deepEqual(qualificationDisposition(row, 0, { ...report, qualificationScope: 'gate' }),
    { collection: 'complete', eligibility: 'eligible', verdict: 'pass' });
  assert.deepEqual(qualificationDisposition(row, 0, { ...report, qualificationScope: 'quality-blocked' }),
    { collection: 'quality-blocked', eligibility: 'not-validated', verdict: 'hold' });
  assert.deepEqual(qualificationDisposition(row, 0, { ...report, qualificationScope: 'cost-only' }),
    { collection: 'complete', eligibility: 'not-applicable', verdict: 'review' });
  assert.deepEqual(qualificationDisposition(row, 0, { ...report, qualificationScope: 'gate', qualified: false }),
    { collection: 'complete', eligibility: 'not-validated', verdict: 'hold' });
  assert.equal(qualificationDisposition(row, 0, report), null);
});

test('3D row checkpoint survives archived partial rows and a later failed preflight', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-render-checkpoint-'));
  try {
    const directory = join(temp, 'progress');
    const render = join(temp, 'render');
    const raw = join(render, 'raw', 'runs.json');
    const shots = join(render, 'shots');
    const row: QualificationRow = { id: 'r1-static10k', args: ['tools/bench.ts', '--strict', '--macos-release', '--scenes', 'static10k'],
      report: join(render, 'report.json'), kind: 'capture' };
    const stable = join(directory, 'r1-static10k.checkpoint.json');
    let attempts = 0;
    let queuePin: string | undefined;
    const run = () => {
      const stop = join(temp, `stop-${attempts + 1}`);
      return runQualification([row], directory, pinsFor(), Infinity, () => {}, async (argv) => {
        attempts++;
        assert.equal(argv[argv.indexOf('--stop-file') + 1], stop);
        assert.equal(argv[argv.indexOf('--checkpoint') + 1], stable);
        const pin = argv[argv.indexOf('--checkpoint-queue-pin') + 1];
        queuePin ??= pin;
        assert.equal(pin, queuePin);
        if (attempts === 1) {
          await mkdir(join(render, 'raw'), { recursive: true });
          await mkdir(shots, { recursive: true });
          await writeFile(raw, '[]');
          await writeFile(join(shots, 'rep-0.png'), 'shot bytes');
          await writeFile(stable, 'durable complete prefix');
          return 2;
        }
        assert.equal(await readFile(stable, 'utf8'), 'durable complete prefix');
        assert.equal(await readFile(join(shots, 'rep-0.png'), 'utf8'), 'shot bytes');
        await assert.rejects(readFile(raw, 'utf8'), /ENOENT/);
        if (attempts === 2) return 2;
        await mkdir(join(render, 'raw'), { recursive: true });
        await writeFile(raw, '[]');
        await writeFile(row.report, '{}');
        return 0;
      }, join(directory, 'active.lock'), 300, stop);
    };
    await assert.rejects(run, /stopped before a complete result/);
    await assert.rejects(run, /stopped before a complete result/);
    await run();
    const recorded = JSON.parse(await readFile(join(directory, 'progress.json'), 'utf8'));
    assert.equal(typeof recorded.completed[row.id].files[stable], 'string');
  } finally { await rm(temp, { recursive: true, force: true }); }
});

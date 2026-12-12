import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parseQuietWait } from '../../tools/bench/browser-gate-health.ts';
import { changedTrees, measuredInputs } from '../../tools/bench/measured-inputs.ts';
import {
  estimateLaunches, FEATURE_COMPARATORS, KIND_GROUPS, parseRowSelection, qualificationLaunchArgs, qualificationPrerequisites, qualificationRows,
  selectQualificationRows, SHIP_SET, type QualificationRow,
} from '../../tools/bench/release-070-plan.ts';
import { pinChanges, qualificationBlock, qualificationDisposition, runQualification, terminalMessage } from '../../tools/qualify-070.ts';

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

test('the explicit h3 plan defaults to the 41 ship-set rows without probing this host', () => {
  const plan = spawnSync(process.execPath, ['tools/qualify-070.ts', '--profile', 'h3', '--plan'], { encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  const rows = JSON.parse(plan.stdout) as QualificationRow[];
  assert.deepEqual(rows.map(row => row.id), SHIP_SET);
  assert.ok(rows.every(row => row.report.includes('/h3-070/qualification/')));
});

test('Xvfb wrapper forwards the version probe without starting a display server', () => {
  const result = spawnSync('sh', ['tools/chrome-xvfb.sh', '--version'], { encoding: 'utf8',
    env: { ...process.env, CHROME_BIN: process.execPath } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), process.version);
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
  const rows = JSON.parse(plan.stdout) as (QualificationRow & { launches: number })[];
  assert.equal(rows.length, 125);
  assert.deepEqual(Object.fromEntries(Object.entries(KIND_GROUPS).map(([group, kinds]) =>
    [group, rows.filter(row => kinds.includes(row.kind)).length])), { '3d': 63, stock: 10, feature: 28, volume: 21, gate: 3 });
  assert.ok(rows.every(row => Number.isSafeInteger(row.launches) && row.launches >= 0));
  assert.match(plan.stderr, new RegExp(`^125 rows \\(every row\\), about ${rows.reduce((sum, row) => sum + row.launches, 0)} Chrome launches`));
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

test('launch estimates follow each runner\'s schedule and add up to the reviewed queue size', () => {
  const rows = qualificationRows('/source', 'test', '/baseline');
  const launches = (id: string): number => estimateLaunches(rows.find(row => row.id === id)!);
  // An R1 frame repetition is 16 launches: four Zorza builds, two resolutions, capped and uncapped. The adapter probe
  // and the quiet reference precede them.
  assert.equal(launches('r1-static10k'), 2 + 5 * 16);
  assert.equal(launches('r1-load'), 2 + 9 * 4 * 2);
  assert.equal(launches('f2-static10k'), 2 + 9 * 11 * 4);
  assert.equal(launches('r1-bundle'), 0);
  assert.equal(launches('r1'), 0);
  assert.equal(launches('stock-paired-webgpu-patch896'), 9 * 8 + 3);
  assert.equal(launches('stock-paired-webgl2-surface448'), 9 * 7 + 4);
  assert.equal(launches('2d-webgpu-data448'), 9 * 7);
  assert.equal(launches('volume-webgpu-cloud1080'), 9 * 6 + 2);
  assert.equal(launches('volume-webgpu-shadows-high'), 9 * 6 + 5);
  assert.equal(launches('volume-webgl2-shadows-high'), 9 * 5);
  assert.equal(launches('safe-area-webgl2'), 9 * 5);
  const total = rows.reduce((sum, row) => sum + estimateLaunches(row), 0);
  assert.ok(total > 15_000 && total < 15_600, `${total} launches`);
});

test('feature comparator counts match the feature runner\'s fixtures', async () => {
  const source = await readFile(new URL('../../bench/render2d/features.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const fixtures');
  const table = source.slice(start, source.indexOf('};', start));
  const counts = [...table.matchAll(/^\s*'?([\w-]+)'?: \{[^}]*?alternatives: \[([^\]]*)\]/gm)]
    .map(([, key, list]) => [key, list.split(',').filter(item => item.trim()).length]);
  assert.deepEqual(Object.fromEntries(counts), FEATURE_COMPARATORS);
});

test('row filters select by id and kind in queue order and keep merges with their captures', () => {
  const all = qualificationRows('/source', 'test', '/baseline');
  const select = (options: Parameters<typeof parseRowSelection>[1]): string[] =>
    selectQualificationRows(all, parseRowSelection(all, options)).map(row => row.id);
  assert.equal(select({ kinds: '3d' }).length, 63);
  assert.deepEqual(select({ kinds: 'gate' }), ['safe-area-webgpu', 'safe-area-webgl2', 'stepper']);
  assert.deepEqual(parseRowSelection(all, { kinds: 'stock,feature,stock' }), parseRowSelection(all, { kinds: ' feature , stock' }));
  assert.deepEqual(select({ rows: 'stepper,2d-webgl2-hooks', kinds: 'feature' }), ['2d-webgl2-hooks']);
  assert.deepEqual(select({ rows: 'stepper,r1-static10k' }), ['r1-static10k', 'stepper']);
  assert.throws(() => select({ rows: 'r1-static10k,nope' }), /Unknown qualification rows: nope/);
  assert.throws(() => select({ kinds: '2d' }), /--kinds takes 3d, stock, feature, volume, gate, not 2d/);
  assert.throws(() => select({ kinds: ' , ' }), /comma-separated/);
  assert.throws(() => select({ rows: 'f2' }), /f2 merges rows outside the selection: f2-static10k, .*, r1\./);
  assert.throws(() => select({ shipSet: true, kinds: 'volume' }), /No qualification row matches --ship-set --kinds volume/);
  assert.equal(qualificationPrerequisites({ id: 'r1' }).length, 20);
  assert.deepEqual(qualificationPrerequisites({ id: 'f2' }).slice(-1), ['r1']);
  assert.deepEqual(qualificationPrerequisites({ id: 'r1-static10k' }), []);
  const limited = spawnSync(process.execPath, ['tools/qualify-070.ts', '--plan', '--kinds', 'gate', '--rows', 'stepper,r1-load'], { encoding: 'utf8' });
  assert.equal(limited.status, 0, limited.stderr);
  assert.deepEqual((JSON.parse(limited.stdout) as QualificationRow[]).map(row => row.id), ['stepper']);
});

test('the ship set holds the feature, browser gate and stock rows, cheapest first', () => {
  const all = qualificationRows('/source', 'test', '/baseline');
  const expected = all.filter(row => ['feature', 'safe-area', 'stepper', 'stock'].includes(row.kind))
    .map((row, order) => ({ id: row.id, launches: estimateLaunches(row), order }))
    .sort((a, b) => a.launches - b.launches || a.order - b.order).map(row => row.id);
  assert.deepEqual(SHIP_SET, expected);
  assert.deepEqual(selectQualificationRows(all, parseRowSelection(all, { shipSet: true })).map(row => row.id), SHIP_SET);
  const plan = spawnSync(process.execPath, ['tools/qualify-070.ts', '--plan', '--ship-set'], { encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  const rows = JSON.parse(plan.stdout) as (QualificationRow & { launches: number })[];
  assert.deepEqual(rows.map(row => row.id), SHIP_SET);
  assert.match(plan.stderr, new RegExp(`^41 rows \\(--ship-set\\), about ${rows.reduce((sum, row) => sum + row.launches, 0)} Chrome launches`));
});

test('a resumed queue keeps the row selection it started with', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-selection-'));
  try {
    const all = qualificationRows(temp, 'test', '/baseline');
    const run = (options: Parameters<typeof parseRowSelection>[1]) => {
      const selection = parseRowSelection(all, options), rows = selectQualificationRows(all, selection);
      return runQualification(rows, temp, { ...pinsFor(), selection, rows }, 0, () => {}, async () => 1, join(temp, 'lock'));
    };
    await run({ shipSet: true });
    await run({ shipSet: true });
    await assert.rejects(() => run({ kinds: 'gate' }), /the row selection \(started with --ship-set, now --kinds gate\)\. Restore/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('a stopped row counts as blocked only when the machine stayed busy', () => {
  const dirty3d = [
    'bench: DIRTY: other processes used 0.7 CPU cores (WindowServer 0.4)',
    'bench: --strict: zorza static10k 1920x1080 capped rep 0 stayed dirty in 3 launches: other processes used 0.66 CPU cores ' +
      '(WindowServer 0.31, Code Helper (Renderer) 0.2, mds_stores 0.05); power: on battery',
  ].join('\n');
  assert.deepEqual(qualificationBlock(dirty3d), {
    reason: '--strict: zorza static10k 1920x1080 capped rep 0 stayed dirty in 3 launches: other processes used 0.66 CPU cores ' +
      '(WindowServer 0.31, Code Helper (Renderer) 0.2, mds_stores 0.05); power: on battery',
    top: [{ command: 'WindowServer', cores: 0.31 }, { command: 'Code Helper (Renderer)', cores: 0.2 }, { command: 'mds_stores', cores: 0.05 }],
  });
  assert.match(qualificationBlock('bench: --strict: the machine did not become quiet within 300 s: other processes use 0.6 CPU cores ' +
    '(WindowServer 0.35, Slack Helper 0.2)')!.reason, /^--strict: the machine did not become quiet/);
  assert.deepEqual(qualificationBlock('bench: --strict: quiet reference was dirty: GPU 14 % busy before the launch')?.top, []);
  // An uncaught runner error prints the throwing source line before the message.
  const gate = [
    'Retrying dirty launch webgpu/safe-area: foreign CPU 0.7 cores (WindowServer 0.5)',
    'file:///checkout/tools/bench/browser-gate-health.ts:78',
    '    if (retry >= 2) throw new Error(`Timing launch stayed dirty: ${message}`);',
    '                    ^',
    '',
    'Error: Timing launch stayed dirty: webgpu/safe-area: foreign CPU 0.66 cores (WindowServer 0.4, Code Helper 0.2)',
    '    at cleanTimingLaunchWhenQuiet (file:///checkout/tools/bench/browser-gate-health.ts:78:31)',
    '',
    'Node.js v26.13.0',
  ].join('\n');
  assert.deepEqual(qualificationBlock(gate)?.top, [{ command: 'WindowServer', cores: 0.4 }, { command: 'Code Helper', cores: 0.2 }]);
  // The feature and volume runners keep the message in their partial report, and print it.
  assert.equal(qualificationBlock('', { stopped: 'The machine did not become quiet within 300 s: hooks/webgpu/a: other processes use 0.9 CPU cores (Xcode 0.9)' })
    ?.top[0].command, 'Xcode');
  assert.ok(qualificationBlock('Stopped hooks/webgpu: Timing launch stayed dirty: hooks/webgpu/pixi: idle GPU 30% busy'));
  assert.ok(qualificationBlock('The machine did not become quiet within 300 s: cloud1080/webgpu/a: the GPU is 40 % busy'));
  for (const log of [
    'Error: surface448/webgpu/zorza-a screenshot differs from the reference.',
    'bench: Stopped at a benchmark repetition boundary',
    'bench: Stopped while waiting to retry a dirty launch',
    'Error: Stock comparison checkouts changed during collection.',
    '    if (retry >= 2) throw new Error(`Timing launch stayed dirty: ${reason}`);',
  ]) assert.equal(qualificationBlock(log), null, log);
  assert.equal(qualificationBlock('', { stopped: 'Matched-output fixture differs in pixi' }), null);
  // Only the terminal message counts: the 3D runner retries after a dirty quiet reference.
  assert.equal(qualificationBlock([
    'bench: --strict: quiet reference was dirty: GPU 14 % busy before the launch. Discarded before the first measured launch.',
    'bench: quiet reference: CPU 2.53 ms, GPU 1.009 ms',
    'bench: Benchmark checkpoint group 2 is incomplete or ineligible; the preceding groups were retained',
  ].join('\n')), null);
  assert.equal(qualificationBlock('Retrying dirty launch webgpu/a: foreign CPU 0.7 cores\nError: Benchmark checkpoint inputs or schedule changed\n' +
    '    at openRenderCheckpoint (file:///checkout/tools/bench/render-checkpoint.ts:126:13)\n\nNode.js v26.13.0\n'), null);
});

test('--keep-going records a busy-machine row as blocked, moves on and retries it on the next run', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-keep-going-'));
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => { lines.push(line); });
  try {
    const rows: QualificationRow[] = ['busy', 'clean', 'broken'].map(id => ({
      id, args: ['bench/render2d/run.ts', id], report: join(temp, `${id}.json`), kind: 'capture',
    }));
    let busy = true, broken = true;
    const launched: string[] = [];
    const run = (keepGoing: boolean) => runQualification(rows, temp, pinsFor(), Infinity, () => 'rev-1', async (args, log) => {
      const id = args[1];
      launched.push(id);
      if (id === 'busy' && busy) {
        await writeFile(log, 'Error: Timing launch stayed dirty: busy: foreign CPU 0.66 cores (WindowServer 0.4, Code Helper (Renderer) 0.2)\n');
        return 1;
      }
      if (id === 'broken' && broken) {
        await writeFile(log, 'Error: broken screenshot differs from the reference.\n');
        return 1;
      }
      await writeFile(join(temp, `${id}.json`), '{}');
      return 0;
    }, join(temp, 'lock'), 300, undefined, { keepGoing });
    await assert.rejects(() => run(false), /busy stopped before a complete result/);
    assert.deepEqual(await run(true), { errored: ['broken'], blocked: ['busy'] });
    let progress = JSON.parse(await readFile(join(temp, 'progress.json'), 'utf8'));
    assert.deepEqual(Object.keys(progress.completed), ['clean']);
    assert.match(progress.blocked.busy.reason, /^Timing launch stayed dirty: busy: foreign CPU 0.66 cores/);
    assert.deepEqual(progress.blocked.busy.top, [{ command: 'WindowServer', cores: 0.4 }, { command: 'Code Helper (Renderer)', cores: 0.2 }]);
    assert.equal(progress.blocked.busy.revision, 'rev-1');
    // A failed check is recorded as errored, with its exit code, log lines and HEAD, and is never evidence.
    const { at, log, ...errored } = progress.errored.broken;
    assert.deepEqual(errored, { code: 1, message: 'Error: broken screenshot differs from the reference.',
      tail: ['Error: broken screenshot differs from the reference.'], revision: 'rev-1' });
    assert.match(log, /broken-.*\.log$/);
    assert.ok(!Number.isNaN(Date.parse(at)));
    assert.deepEqual(lines.slice(-3), [
      '1/3 rows recorded, 0 passed, 0 held, 1 for review, 1 blocked, 1 errored',
      `errored broken: exit 1, Error: broken screenshot differs from the reference. · ${log}`,
      'blocked busy: Timing launch stayed dirty: busy: foreign CPU 0.66 cores (WindowServer 0.4, Code Helper (Renderer) 0.2)',
    ]);
    broken = false;
    assert.deepEqual(await run(true), { errored: [], blocked: ['busy'] });
    progress = JSON.parse(await readFile(join(temp, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.errored, {});
    assert.equal(lines.at(-2), '2/3 rows recorded, 0 passed, 0 held, 2 for review, 1 blocked, 0 errored');
    busy = false;
    assert.deepEqual(await run(true), { errored: [], blocked: [] });
    progress = JSON.parse(await readFile(join(temp, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.blocked, {});
    assert.equal(lines.at(-1), '3/3 rows recorded, 0 passed, 0 held, 3 for review, 0 blocked, 0 errored');
    assert.deepEqual(launched, ['busy', 'busy', 'clean', 'broken', 'busy', 'broken', 'busy']);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('--keep-going passes over a merge whose captures are blocked, and a pause still stops the queue', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-keep-going-merge-'));
  t.mock.method(console, 'log', () => {});
  try {
    const capture: QualificationRow = { id: 'r1-static10k', kind: 'capture', args: ['tools/bench.ts', '--scenes', 'static10k'],
      report: join(temp, 'r1-static10k', 'report.json') };
    const merge: QualificationRow = { id: 'r1', kind: 'calibration', args: ['tools/bench.ts', '--merge', 'r1-static10k'],
      report: join(temp, 'r1', 'report.json') };
    const stop = join(temp, 'stop');
    const launched: string[] = [];
    const run = (directory: string, pause = false) => runQualification([capture, merge], directory, pinsFor(), Infinity, () => {}, async (args, log) => {
      launched.push(args.includes('--merge') ? 'r1' : 'r1-static10k');
      await writeFile(log, 'bench: --strict: the machine did not become quiet within 300 s: other processes use 0.8 CPU cores (WindowServer 0.5, Slack 0.3)\n');
      if (pause) await writeFile(stop, '');
      return 2;
    }, join(directory, 'lock'), 300, stop, { keepGoing: true });
    await run(join(temp, 'queue'));
    const progress = JSON.parse(await readFile(join(temp, 'queue', 'progress.json'), 'utf8'));
    assert.deepEqual(launched, ['r1-static10k']);
    assert.deepEqual(progress.blocked['r1-static10k'].top, [{ command: 'WindowServer', cores: 0.5 }, { command: 'Slack', cores: 0.3 }]);
    assert.deepEqual(progress.blocked.r1, { reason: 'The 3D calibration requires every R1 part.', top: [], at: progress.blocked.r1.at });
    await assert.rejects(() => run(join(temp, 'paused'), true), /r1-static10k stopped before a complete result/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('--keep-going records a crash, an unreadable report and a failed launch as errored, and a pause records nothing', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-errored-'));
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => { lines.push(line); });
  try {
    const feature: QualificationRow = { id: '2d-webgpu-hooks', kind: 'feature', report: join(temp, 'hooks.json'),
      args: ['bench/render2d/features.ts', '--backend', 'webgpu', '--case', 'hooks'] };
    const rows: QualificationRow[] = [
      ...['crash', 'missing'].map(id => ({ id, args: ['bench/render2d/run.ts', id], report: join(temp, `${id}.json`), kind: 'capture' as const })),
      feature,
    ];
    const stop = join(temp, 'stop');
    let attempt = 0;
    const launched: string[][] = [];
    const run = () => runQualification(rows, join(temp, 'queue'), pinsFor(), Infinity, () => 'rev-1', async (args, log) => {
      launched.push(args);
      const id = args[0] === 'bench/render2d/features.ts' ? 'hooks' : args[1];
      if (id === 'missing') throw new Error('spawn node ENOENT');
      if (id === 'crash') {
        // A runner prints its report before it fails: the message is the line before the JSON, not a brace.
        await writeFile(log, '{"executable":"node","args":[]}\nTypeError: Cannot read properties of undefined\n' +
          '    at main (file:///checkout/bench/render2d/run.ts:1:1)\n{\n  "scenes": []\n}\n\nNode.js v26.13.0\n');
        return 1;
      }
      // A crash cut the feature report short, so neither this run nor the retry can resume it.
      await writeFile(feature.report, attempt++ ? '{"aaProtocol":"independent-cd","stop' : '{"aaProtocol":');
      return 7;
    }, join(temp, 'lock'), 300, stop, { keepGoing: true });
    assert.deepEqual(await run(), { errored: ['crash', 'missing', '2d-webgpu-hooks'], blocked: [] });
    let progress = JSON.parse(await readFile(join(temp, 'queue', 'progress.json'), 'utf8'));
    assert.deepEqual(progress.completed, {});
    assert.equal(progress.errored.crash.code, 1);
    assert.equal(progress.errored.crash.message, 'TypeError: Cannot read properties of undefined');
    assert.deepEqual(progress.errored.crash.tail.slice(-2), ['}', 'Node.js v26.13.0']);
    assert.equal(progress.errored.missing.code, null);
    assert.equal(progress.errored.missing.message, 'could not launch the runner: spawn node ENOENT');
    assert.equal(progress.errored['2d-webgpu-hooks'].code, 7);
    assert.match(progress.errored['2d-webgpu-hooks'].message, /^unreadable report .*hooks\.json: /);
    assert.equal(lines.at(-4), '0/3 rows recorded, 0 passed, 0 held, 0 for review, 0 blocked, 3 errored');
    assert.match(lines.at(-2)!, /^errored missing: not launched, could not launch the runner: spawn node ENOENT · /);
    // The next run retries every errored row; the truncated feature report is archived, not resumed.
    assert.deepEqual(await run(), { errored: ['crash', 'missing', '2d-webgpu-hooks'], blocked: [] });
    assert.equal(launched.length, 6);
    assert.ok(launched.every(args => !args.includes('--resume')));
    // A pause stops at once: the row that failed under it is neither recorded nor passed over.
    await writeFile(join(temp, 'queue', 'progress.json'), JSON.stringify({ ...progress, errored: {} }));
    let pause = true;
    const paused = runQualification(rows, join(temp, 'queue'), pinsFor(), Infinity, () => 'rev-1', async (_args, log) => {
      await writeFile(log, 'Error: crashed\n');
      if (pause) await writeFile(stop, '');
      return 1;
    }, join(temp, 'lock'), 300, stop, { keepGoing: true });
    await assert.rejects(paused, /crash stopped before a complete result/);
    progress = JSON.parse(await readFile(join(temp, 'queue', 'progress.json'), 'utf8'));
    assert.deepEqual(progress.errored, {});
    pause = false;
    await assert.rejects(run, /Queue paused by .*stop\. Remove it to resume\./);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('the terminal message skips stack frames, printed JSON and the Node footer', () => {
  assert.equal(terminalMessage('{"executable":"node"}\nError: broke\n    at x (file:///a.ts:1:1)\n{\n  "ok": false\n}\n\nNode.js v26.13.0\n'), 'Error: broke');
  assert.equal(terminalMessage('anything', { stopped: 'Matched-output fixture differs in pixi' }), 'Matched-output fixture differs in pixi');
  assert.equal(terminalMessage('{"executable":"node"}\n'), undefined);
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
    await assert.rejects(() => run(pinsFor('engine-1', 'harness-2')),
      (error: Error) => error.message.includes(`the ${HARNESS_TREE} changed`));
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
      'tools/bench.ts', 'tools/bench/browser-pair-gate.ts', 'tools/bench/verdict-070.ts', 'examples/2d-check/main.ts', 'examples/platformer-room/room.ts', 'test/tools/gate-stepper.ts', 'test/render/unit.test.ts',
      'docs/plan.md']) await put(path, path);
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = measuredInputs(temp);
    for (const path of ['bench/README.md', 'bench/results/new.json', 'examples/platformer-room/room.ts', 'test/render/unit.test.ts', 'docs/plan.md', 'tools/bench/verdict-070.ts']) {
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
    for (const path of ['examples/2d-check/main.ts', 'test/tools/gate-stepper.ts', 'tools/bench.ts', 'tools/bench/browser-pair-gate.ts']) {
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

test('feature rows cannot switch clock protocol within a pinned queue', () => {
  const row: QualificationRow = { id: '2d-webgpu-blend-alpha1000', kind: 'feature', args: [], report: '' };
  const report = { strict: true, aaProtocol: 'independent-cd', case: 'blend-alpha1000', backend: 'webgpu' };
  const pins = { clockProtocol: 'isolated-v1' };
  assert.equal(qualificationDisposition(row, 0, report, pins), null);
  assert.equal(qualificationDisposition(row, 0, { ...report, ...pins }, {}), null);
});

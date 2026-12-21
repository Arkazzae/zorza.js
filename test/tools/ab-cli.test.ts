// The command lines of `zorzajs bench` and `zorzajs perf` (tools/bench/ab-cli.ts), budget files and their schema, and
// the message of a package that carries no benchmark.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { planRequest } from '../../tools/bench/ab-cli.ts';
import { LIMIT_NAMES, parseBudget, RELATIVE_NAMES } from '../../tools/bench/budget.ts';

const root = resolve(import.meta.dirname, '../..');
const SCENES = ['static10k', 'instances100k'];
const PROFILE = {
  scene: 'static10k', backend: 'webgpu', resolution: [1920, 1080], quality: 'high',
  limits: { frameIntervalP95Ms: 16.67, cpuP95Ms: 5, gpuSpanP95Ms: 12, peakTrackedGpuMiB: 512, drawCallsMax: 1000, lateCompiles: 0, gpuErrors: 0 },
  relative: { metric: 'gpuSpanP95Ms', maxIncrease: 0.03 },
};

test('bench changes exactly one variable', () => {
  const compare = planRequest('bench', ['--compare', 'main', '--scene', 'static10k'], SCENES).plans[0];
  assert.deepEqual(compare.sources, [{ tree: 'base', from: 'main' }, { tree: 'candidate', from: undefined }]);
  assert.equal(compare.variants.base!.params, compare.variants.candidate.params);
  assert.equal(compare.noise, 'run');
  assert.equal(compare.settings.pairs, 5);

  const knob = planRequest('bench', ['--knob', 'tier=high,low', '--scene', 'static10k'], SCENES).plans[0];
  assert.deepEqual(knob.sources, [{ tree: 'candidate', from: undefined }]);
  assert.deepEqual([knob.variants.base!.params, knob.variants.candidate.params], ['backend=webgpu&tier=high', 'backend=webgpu&tier=low']);
  assert.equal(knob.variants.base!.tree, knob.variants.candidate.tree);

  const refused: [string[], RegExp][] = [
    [['--scene', 'static10k'], /one variable/],
    [['--compare', 'main', '--knob', 'merge=1,0', '--scene', 'static10k'], /one variable/],
    [['--knob', 'merge=1,0', '--knob', 'fk=0,1', '--scene', 'static10k'], /one --knob/],
    [['--knob', 'mrege=1,0', '--scene', 'static10k'], /unknown knob 'mrege'.*merge/],
    [['--knob', 'merge=1,1', '--scene', 'static10k'], /same value/],
    [['--knob', 'merge=1,0', '--scene', 'static10k:merge=0'], /already sets/],
    [['--knob', 'tier=high,low', '--quality', 'low', '--scene', 'static10k'], /drop --quality/],
    [['--compare', 'main', '--scene', 'city100k'], /unknown bench scene 'city100k'; scenes: static10k/],
    [['--compare', 'main'], /--scene/],
    [['--compare', 'main', '--scene', 'static10k', '--res', 'big'], /--res/],
    [['--compare', 'main', '--scene', 'static10k', '--pairs', '0'], /--pairs/],
    [['--compare', 'main', '--scene', 'static10k', '--budget', 'x.json'], /zorzajs perf/],
    [['--compare', 'main', '--scene', 'static10k', '--aa', '--noise', 'r.json'], /give one/],
  ];
  for (const [args, message] of refused) assert.throws(() => planRequest('bench', args, SCENES), message, args.join(' '));
});

test('perf takes its settings from the budget and pins the baseline', () => {
  const text = JSON.stringify([PROFILE, { ...PROFILE, backend: 'webgl2', relative: { metric: 'cpuP95Ms', maxIncrease: 0.1, baseline: 'v0.8.2' } }]);
  const [unpinned, pinned] = planRequest('perf', ['--budget', 'b.json'], SCENES, text).plans;
  // No revision to compare with: the candidate alone, and the relative rule will report that it has no baseline.
  assert.deepEqual([unpinned.sources.length, unpinned.variants.base, unpinned.noise], [1, null, null]);
  assert.deepEqual(pinned.sources[0], { tree: 'base', from: 'v0.8.2' });
  assert.equal(pinned.settings.backend, 'webgl2');
  assert.notEqual(unpinned.folder, pinned.folder);
  assert.deepEqual(planRequest('perf', ['--budget', 'b.json', '--compare', 'main'], SCENES, text).plans.map(p => p.sources[0].from), ['main', 'main']);
  assert.throws(() => planRequest('perf', ['--budget', 'b.json', '--res', '1x1'], SCENES, text), /zorzajs bench/);
  assert.throws(() => planRequest('perf', ['--budget', 'b.json', '--scene', 'instances100k'], SCENES, text), /no profile/);
  assert.throws(() => planRequest('perf', [], SCENES), /--budget/);
});

test('a budget file is validated, with the key named', async () => {
  assert.deepEqual(parseBudget(JSON.stringify(PROFILE)), [PROFILE]);
  const bad: [object | string, RegExp][] = [
    ['{', /not JSON/],
    [[], /no profile/],
    [{ ...PROFILE, limit: {} }, /budget has an unknown key 'limit'/],
    [{ ...PROFILE, limits: { gpuP95Ms: 1 } }, /budget\.limits has an unknown key 'gpuP95Ms'/],
    [{ ...PROFILE, limits: { cpuP95Ms: '5' } }, /budget\.limits\.cpuP95Ms/],
    [{ ...PROFILE, resolution: [1920] }, /resolution/],
    [{ ...PROFILE, quality: 'max' }, /quality must be one of/],
    [{ ...PROFILE, relative: { metric: 'gpuErrors', maxIncrease: 0 } }, /relative\.metric/],
    [{ ...PROFILE, limits: {}, relative: undefined }, /checks nothing/],
    [[PROFILE, { ...PROFILE, scene: 1 }], /budget\[1\]\.scene/],
  ];
  for (const [value, message] of bad) assert.throws(() => parseBudget(typeof value === 'string' ? value : JSON.stringify(value)), message);
  const schema = JSON.parse(await readFile(join(root, 'docs/reference/performance-budget.schema.json'), 'utf8'));
  const profile = schema.$defs.profile.properties;
  assert.deepEqual(Object.keys(profile.limits.properties), [...LIMIT_NAMES]);
  assert.deepEqual(profile.relative.properties.metric.enum, [...RELATIVE_NAMES]);
});

test('without the repository benchmark, bench and perf say where to run them', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'zorza-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The package's shape: tools/ with no bench/ beside it. The CLI's static import is the pack tool.
  await mkdir(join(dir, 'tools'));
  for (const file of ['cli.ts', 'pack.ts']) await copyFile(join(root, 'tools', file), join(dir, 'tools', file));
  const { symlink } = await import('node:fs/promises');
  await symlink(join(root, 'src'), join(dir, 'src'));
  await symlink(join(root, 'tools', 'pack'), join(dir, 'tools', 'pack'));
  for (const command of ['bench', 'perf']) {
    const run = spawnSync(process.execPath, ['--preserve-symlinks', join(dir, 'tools/cli.ts'), command, '--help'], { encoding: 'utf8' });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, new RegExp(`'${command}' needs the repository's benchmark.*not carry`, 's'));
  }
  const help = spawnSync(process.execPath, [join(root, 'tools/cli.ts'), 'bench', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--compare <rev> --scene <id>[\s\S]*Scenes: static10k/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frameSummary, gpuPlan, gpuVerdicts, readGpuShot } from '../../tools/bench/pixi-gpu.ts';

const request = { backend: 'webgpu', case: 'sprites16', engine: 'zorza' };

function report(input = request, time = 0.125) {
  const order = input.engine === 'zorza' ? ['zorza', 'pixi'] : ['pixi', 'zorza'];
  const api = {
    zorza: { draws: 1, bufferBytes: 8640, textureBytes: 0 },
    pixi: { draws: 1, bufferBytes: 34560, textureBytes: 0 },
  };
  const checks: { name: string; pass: boolean; measured: Record<string, number | boolean | string> }[] = [];
  function check(name: string, measured: typeof checks[number]['measured']) {
    checks.push({ name, pass: true, measured });
  }
  const exact = { pixels: 0, maxDiff: 0, at: '', opaque: true };
  check('phase 0', { ...exact });
  check('phase 1', { ...exact });
  check('motion', { changed: 100 });
  for (const name of order) check(name + ' replay', { ...exact });
  for (const name of order) check(name + ' draws', { ...api[name as keyof typeof api] });
  check('no validation errors', { errors: '' });

  const ms = Array.from({ length: 48 }, (_, i) => i % 2 ? time : time * 2);
  const webgpu = input.backend === 'webgpu';
  const gpu = { name: input.engine, metric: webgpu ? 'passBusyMs' : 'elapsedMs', ms,
    ...webgpu && { spans: ms.slice(), sums: ms.slice(), counts: Array(48).fill(1), first: { frame: 0, passes: [{ kind: 'render' }] } } };
  return { ok: true, gpuErrors: { count: 0 }, exceptions: [], chrome: { version: 'Chrome/158', flags: [] },
    size: { width: 1024, height: 288 }, devicePixelRatio: 1, adapter: { vendor: 'amd', fallback: false },
    stats: { ...input, pixi: '8.23.0', width: 512, height: 288, warmup: 16, samples: 48, paints: 1,
      changed: 100, checksDone: true, passed: 8, failed: 0, checks, errors: [], renderers: ['AMD', 'AMD'], api, gpu } };
}

test('each small scene requires a separate GPU window per engine on both backends', () => {
  for (const backend of ['webgpu', 'webgl2']) {
    for (const scene of ['sprites16', 'sprites17', 'labels']) {
      const z = { backend, case: scene, engine: 'zorza' }, p = { ...z, engine: 'pixi' };
      const left = report(z, 0.125), right = report(p, 0.5);
      assert.equal(readGpuShot(left, z).ms, 0.1875);
      assert.equal(readGpuShot(right, p).ms, 0.75);
      assert.throws(() => readGpuShot(left, p));
      assert.throws(() => readGpuShot(right, z));
      for (const [shot, input] of [[left, z], [right, p]] as const) {
        shot.stats.gpu.ms.pop();
        assert.throws(() => readGpuShot(shot, input));
      }
    }
  }
});

test('small GPU shots reject mismatched identities, missing work and inconsistent timings', () => {
  const edits: ((r: ReturnType<typeof report>) => void)[] = [
    r => r.stats.backend = 'webgl2',
    r => r.stats.case = 'labels',
    r => r.stats.engine = 'pixi',
    r => r.stats.pixi = '8.22.0',
    r => r.stats.gpu.name = 'pixi',
    r => r.stats.gpu.metric = 'elapsedMs',
    r => r.stats.gpu.counts![47]++,
    r => r.stats.gpu.first!.passes[0].kind = 'compute',
    r => r.stats.gpu.spans![0] /= 2,
    r => r.stats.gpu.sums!.pop(),
    r => r.stats.gpu.ms[1] = NaN,
    r => r.stats.gpu.ms.fill(0),
    r => Reflect.deleteProperty(r.stats.api.zorza, 'bufferBytes'),
    r => Reflect.deleteProperty(r.stats.api.pixi, 'textureBytes'),
    r => r.stats.api.pixi.bufferBytes++,
    r => r.stats.api.zorza.draws++,
    r => r.stats.renderers[1] = 'other',
    r => r.adapter.fallback = true,
    r => r.gpuErrors.count++,
  ];
  for (const edit of edits) {
    const shot = report();
    edit(shot);
    assert.throws(() => readGpuShot(shot, request), String(edit));
  }
});

test('passing flags cannot hide incorrect pixels, transparency, replay errors or a static scene', () => {
  for (const name of ['phase 0', 'phase 1', 'zorza replay', 'pixi replay']) {
    for (const change of [{ pixels: 1 }, { maxDiff: 1 }, { opaque: false }]) {
      const shot = report();
      Object.assign(shot.stats.checks.find(c => c.name === name)!.measured, change);
      assert.throws(() => readGpuShot(shot, request), name + ' ' + JSON.stringify(change));
    }
  }
  const shot = report();
  const motion = shot.stats.checks.find(c => c.name === 'motion')!.measured;
  motion.changed = 0;
  assert.throws(() => readGpuShot(shot, request));
  shot.stats.changed = 0;
  assert.throws(() => readGpuShot(shot, request));
});

test('only observed WebGL batch shifts can move without buffer uploads', () => {
  const gl = { ...request, backend: 'webgl2' };
  function shifted(input = gl) {
    const r = report(input), s = r.stats;
    const record = (phase: number, moving: boolean) => ({
      phase, instances: 270, draws: 1, bufferBytes: 0, textureBytes: 0, pixels: 0, maxDiff: 0, rgba: true, opaque: true,
      currentX: phase, currentY: 0, writtenX: moving ? phase : '', writtenY: moving ? 0 : '',
      changed: moving ? 9936 : 0, writes: Number(moving), uniformBytes: moving ? 8 : 0, uniformMatches: moving,
    });
    const moved = s.checks.find(c => c.name === 'motion')!.measured;
    moved.changed = s.changed = 9936;
    s.checks.find(c => c.name === 'zorza draws')!.measured.bufferBytes = s.api.zorza.bufferBytes = 0;
    const replay = [record(0, true), record(1, true), record(1, false)];
    return { ...r, stats: { ...s, shiftReplay: replay } };
  }
  for (const scene of ['sprites16', 'sprites17']) for (const engine of ['zorza', 'pixi']) {
    const input = { ...gl, case: scene, engine };
    const r = shifted(input);
    assert.deepEqual(readGpuShot(r, input).shiftReplay, r.stats.shiftReplay);
  }
  for (const input of [request, { ...gl, case: 'labels' }]) {
    const r = shifted(input);
    assert.throws(() => readGpuShot(r, input));
    Reflect.deleteProperty(r.stats, 'shiftReplay');
    assert.throws(() => readGpuShot(r, input));
  }
  for (const name of ['zorza', 'pixi'] as const) {
    const r = report(gl);
    r.stats.checks.find(c => c.name === name + ' draws')!.measured.bufferBytes = r.stats.api[name].bufferBytes = 0;
    assert.throws(() => readGpuShot(r, gl));
  }
  const edits: ((s: ReturnType<typeof shifted>['stats']) => void)[] = [
    s => Reflect.deleteProperty(s, 'shiftReplay'), s => s.shiftReplay.pop(), s => s.shiftReplay.reverse(),
    s => s.changed = s.checks.find(c => c.name === 'motion')!.measured.changed = 1,
    s => s.api.zorza.bufferBytes = s.checks.find(c => c.name === 'zorza draws')!.measured.bufferBytes = 8,
    s => s.api.pixi.bufferBytes = s.checks.find(c => c.name === 'pixi draws')!.measured.bufferBytes = 0,
    s => s.api.zorza.draws = s.checks.find(c => c.name === 'zorza draws')!.measured.draws = 2,
    s => s.shiftReplay[2].changed = 9936, s => s.shiftReplay[2].uniformBytes = 8,
    s => s.shiftReplay[2].writes++, s => s.shiftReplay[2].currentX = 0,
  ];
  for (const i of [0, 1]) {
    for (const field of Object.keys(shifted().stats.shiftReplay[i])) {
      edits.push(s => Reflect.deleteProperty(s.shiftReplay[i], field));
    }
    for (const change of [{ bufferBytes: 8 }, { textureBytes: 4 }, { draws: 2 }, { instances: 269 },
      { currentX: 1 - i }, { currentY: 1 }, { writes: 0 }, { writes: 2 }, { writtenX: 1 - i },
      { writtenY: 1 }, { uniformBytes: 0 }, { uniformBytes: 16 }, { uniformMatches: false },
      { changed: 0 }, { changed: 9935 }, { rgba: false }, { opaque: false }, { pixels: 1 }, { maxDiff: 1 }]) {
      edits.push(s => Object.assign(s.shiftReplay[i], change));
    }
  }
  for (const edit of edits) {
    const r = shifted();
    edit(r.stats);
    assert.throws(() => readGpuShot(r, gl), String(edit));
  }
});

test('ordinary GPU launches still alternate all twelve shots without roles', () => {
  const cases = ['webgpu', 'webgl2'].flatMap(backend => ['sprites16', 'sprites17', 'labels'].flatMap(scene =>
    ['zorza', 'pixi'].map(engine => ({ request: { backend, case: scene, engine } }))));
  assert.deepEqual(gpuPlan(3), [cases, [...cases].reverse(), cases]);
  assert.throws(() => gpuPlan(0));
  assert.throws(() => gpuPlan(1, false, 'labels'));
  assert.throws(() => gpuPlan(9, true));
  assert.throws(() => gpuPlan(8, true, 'labels'));
  assert.throws(() => gpuPlan(9, true, 'sprites16,sprites17'));
});

function controls(scene: string) {
  let index = 0;
  return gpuPlan(9, true, scene).flatMap((group, i) => group.map(({ role, request: input }) => {
    const time = (i + 1) * (role === 'P' ? 2 : role === 'C' || role === 'D' ? 3 : 1);
    return { launch: i + 1, role, sha256: (++index).toString(16).padStart(64, '0'),
      ...readGpuShot(report(input, time), input) };
  }));
}

test('small GPU controls use independent A/A validation and alternate adjacent A/P pairs', () => {
  for (const scene of ['sprites16', 'sprites17', 'labels']) {
    const rows = controls(scene);
    assert.equal(rows.length, 90);
    for (let group = 1; group <= 9; group++) {
      const current = rows.filter(r => r.launch === group);
      assert.equal(current[0].backend, group % 2 ? 'webgpu' : 'webgl2');
      for (const backend of ['webgpu', 'webgl2']) {
        const shots = current.filter(r => r.backend === backend);
        const roles = shots.map(r => r.role);
        assert.equal(roles.length, 5);
        assert.equal(roles.indexOf('P') - roles.indexOf('A'), group % 2 ? 1 : -1);
        for (const row of shots) {
          assert.equal(row.case, scene);
          assert.equal(row.engine, row.role === 'P' ? 'pixi' : 'zorza');
        }
      }
    }
    const summary = gpuVerdicts(rows, scene);
    assert.deepEqual(summary.map(r => r.backend), ['webgpu', 'webgl2']);
    for (const result of summary) {
      assert.equal(result.case, scene);
      assert.equal(result.metric, result.backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs');
      assert.deepEqual(result.medianMs, { zorza: 7.5, pixi: 15 });
      assert.deepEqual(result.verdict.comparison, Array(9).fill(2));
      assert.equal(result.verdict.decision.verdict, 'win');
    }
    for (const row of rows) if (row.backend === 'webgl2' && row.role === 'D') row.ms *= 2;
    assert.deepEqual(gpuVerdicts(rows, scene).map(r => r.verdict.decision.verdict), ['win', 'incomplete']);
  }
});

test('small GPU controls reject missing, reused and inconsistent reports including P', () => {
  const rows = controls('labels');
  assert.throws(() => gpuVerdicts(rows.slice(1), 'labels'));
  assert.throws(() => gpuVerdicts(rows, 'sprites16'));
  const changes: ((r: typeof rows[number]) => void)[] = [
    r => r.sha256 = rows[0].sha256, r => r.sha256 = '', r => r.role = 'A', r => r.launch++,
    r => r.engine = 'zorza', r => r.backend = 'webgl2', r => r.case = 'sprites17', r => r.changed++,
    r => r.ms = 0, r => r.ms = NaN, r => r.metric = 'elapsedMs', r => r.chrome.version = 'other',
    r => r.renderer = 'other', r => r.adapter.vendor = 'other', r => r.api.pixi.draws++,
  ];
  for (const change of changes) {
    const copy = structuredClone(rows);
    change(copy.find(r => r.launch === 9 && r.role === 'P' && r.backend === 'webgpu')!);
    assert.throws(() => gpuVerdicts(copy, 'labels'), String(change));
  }
});

test('frame runs isolate one scene and check each draw against the independent work counters', () => {
  assert.throws(() => gpuPlan(1, false, undefined, true));
  assert.throws(() => gpuPlan(9, true, 'labels', true));
  assert.throws(() => gpuPlan(1, false, 'unknown', true));
  for (const scene of ['sprites16', 'sprites17', 'labels']) {
    const plan = gpuPlan(2, false, scene, true);
    assert.equal(plan[0].length, 4);
    assert.deepEqual(plan[1], [...plan[0]].reverse());
    const rows = plan.flat().map(({ request: input }, i) => {
      const shot = report(input), webgpu = input.backend === 'webgpu', local = input.engine === 'zorza';
      const intervals = Array(120).fill(16);
      intervals[0] = 100;
      intervals[1] = 20;
      const frame = { name: input.engine, firstImage: true, warmup: 16, draws: Array(137).fill(1), intervals,
        firstUseMs: 8, firstDrawMs: 2, gpuErrors: 0, lateCompiles: 0, attachments: Number(local),
        passes: webgpu ? 137 + Number(local) : 0, peakTargetBytes: local ? webgpu ? 4 : 512 * 288 * 4 : 0 };
      Object.assign(shot.stats, { samples: 120, frames: frame });
      assert.throws(() => readGpuShot(shot, input, true));
      Reflect.deleteProperty(shot.stats, 'gpu');
      const result = readGpuShot(shot, input, true);
      frame.draws[102] = 0;
      assert.throws(() => readGpuShot(shot, input, true));
      frame.draws[102] = 1;
      frame.attachments++;
      assert.throws(() => readGpuShot(shot, input, true));
      frame.attachments--;
      frame.peakTargetBytes++;
      assert.throws(() => readGpuShot(shot, input, true));
      return { ...result, launch: i < 4 ? 1 : 2, sha256: String(i).repeat(64) };
    });
    const summary = frameSummary(rows, scene, 2);
    assert.equal(summary.length, 4);
    assert(summary.every(r => r.frameP99Ms === 20 && r.firstUseMs === 8 && r.firstDrawMs === 2 && r.draws === 1));
    rows[1].sha256 = rows[0].sha256;
    assert.throws(() => frameSummary(rows, scene, 2));
  }
});

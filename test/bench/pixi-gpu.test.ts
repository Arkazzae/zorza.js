import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGpuShot } from '../../tools/bench/pixi-gpu.ts';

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

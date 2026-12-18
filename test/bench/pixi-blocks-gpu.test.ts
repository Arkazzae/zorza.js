import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gpuPlan, gpuVerdicts } from '../../tools/bench/pixi-blocks-gpu.ts';
import { controlOrder } from '../../tools/bench/pixi-controls.ts';

const pixi = '8.23.0';

test('GPU controls keep a single adjacent alternating PixiJS measurement for each backend and group', () => {
  assert.throws(() => gpuPlan('8.22.0', 'unique'));
  assert.throws(() => gpuPlan(pixi, 'mixed'));
  for (const angles of ['repeat', 'unique']) {
    const plan = gpuPlan(pixi, angles);
    assert.equal(plan.length, 90);
    for (let group = 1; group <= 9; group++) {
      const pair = plan.filter(s => s.group === group);
      assert.equal(pair[0].request.backend, group % 2 ? 'webgpu' : 'webgl2');
      for (const backend of ['webgl2', 'webgpu']) {
        const shots = pair.filter(s => s.request.backend === backend);
        const roles = shots.map(s => s.role);
        assert.equal(roles.length, 5);
        assert.deepEqual(roles.filter(r => r !== 'P'), controlOrder(group));
        assert.equal(roles.indexOf('P') - roles.indexOf('A'), group % 2 ? 1 : -1);
        for (const { role, request } of shots) {
          assert.deepEqual(request, { backend, pixi, angles, order: role === 'P' ? 3 : 2 });
        }
      }
    }
  }
});

function reports(sprites = false) {
  return gpuPlan(pixi, 'unique', sprites).map(({ group, role, request }, i) => {
    const ms: Record<string, number> = role === 'P' ? { [sprites ? 'Sprite' : 'ParticleContainer']: 2 * group }
      : { [sprites ? 'addSprite' : 'addMany2D']: role === 'A' || role === 'B' ? group : group * 3 };
    return { ...request, launch: group, role, ms, chrome: { version: 'test', flags: [] }, renderer: request.backend,
      adapter: { vendor: 'amd' }, api: { draws: 2 }, sha256: (i + 1).toString(16).padStart(64, '0') };
  });
}

test('only A and its PixiJS neighbour decide GPU performance after an independent replay', () => {
  const rows = reports();
  for (const result of gpuVerdicts(rows, 'unique')) {
    assert.equal(result.metric, result.backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs');
    assert.deepEqual(result.medianMs, { addMany2D: 5, ParticleContainer: 10 });
    assert.deepEqual(result.verdict.comparison, Array(9).fill(2));
    assert.equal(result.verdict.decision.verdict, 'win');
  }
  for (const row of rows) if (row.role === 'D' && row.backend === 'webgl2') row.ms.addMany2D *= 2;
  assert.deepEqual(gpuVerdicts(rows, 'unique').map(r => r.verdict.decision.verdict), ['win', 'incomplete']);
});

test('GPU controls reject incomplete, reused or inconsistent launches including the separate PixiJS shot', () => {
  const rows = reports();
  assert.throws(() => gpuVerdicts(rows.slice(1), 'unique'));
  assert.throws(() => gpuVerdicts(rows, 'repeat'));
  const changes: ((r: typeof rows[number]) => void)[] = [
    r => r.sha256 = rows[0].sha256, r => r.sha256 = '', r => r.role = 'A', r => r.launch++,
    r => r.order--, r => r.chrome.version = 'other', r => r.adapter.vendor = 'other',
    r => r.renderer = 'other', r => r.api.draws++, r => r.ms.ParticleContainer = 0, r => r.ms.addMany2D = 1,
  ];
  for (const change of changes) {
    const copy = reports();
    change(copy.find(r => r.role === 'P' && r.launch === 9)!);
    assert.throws(() => gpuVerdicts(copy, 'unique'));
  }
});

test('individual sprites keep all 90 GPU launches and reject block or mixed receipts', () => {
  for (const angles of ['repeat', 'unique']) {
    const plan = gpuPlan(pixi, angles, true);
    assert.equal(plan.length, 90);
    assert.deepEqual(plan, gpuPlan(pixi, angles).map(({ group, role, request }) => ({
      group, role, request: { ...request, order: role === 'P' ? 1 : 0 },
    })));
  }
  const rows = reports(true);
  const summary = gpuVerdicts(rows, 'unique', true);
  assert.deepEqual(summary.map(r => r.backend), ['webgpu', 'webgl2']);
  for (const result of summary) {
    assert.deepEqual(result.medianMs, { addSprite: 5, Sprite: 10 });
    assert.deepEqual(result.verdict.comparison, Array(9).fill(2));
    assert.equal(result.verdict.decision.verdict, 'win');
  }
  assert.throws(() => gpuVerdicts(rows, 'unique'));
  assert.throws(() => gpuVerdicts(reports(), 'unique', true));
  for (const role of ['A', 'P']) {
    const copy = reports(true), row = copy.find(r => r.role === role)!;
    row.ms[role === 'P' ? 'Sprite' : 'addSprite'] = NaN;
    assert.throws(() => gpuVerdicts(copy, 'unique', true));
    row.ms = reports().find(r => r.role === role)!.ms;
    assert.throws(() => gpuVerdicts(copy, 'unique', true));
  }
});

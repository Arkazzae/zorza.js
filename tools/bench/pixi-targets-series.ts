import assert from 'node:assert/strict';
import { controlOrder, controlVerdict, gpuComparison, gpuControlOrder } from './pixi-controls.ts';
import { readGpuWindow } from './pixi-window.ts';

export interface Request {
  backend: string;
  mode: string;
  scene: string;
  space: string;
  paints: number;
  controls: boolean;
}

export function targetPlan(q: Request) {
  assert(['webgpu', 'webgl2'].includes(q.backend));
  assert(['images', 'gpu', 'cpu', 'frames'].includes(q.mode));
  assert(['canvas', 'layer', 'layer-batched'].includes(q.scene) && ['native', 'linear', 'unorm'].includes(q.space));
  assert(q.mode === 'cpu' ? [8, 32].includes(q.paints) : q.paints === 1);
  assert(!q.controls || ['cpu', 'gpu'].includes(q.mode));
  return Array.from({ length: q.controls ? 9 : 1 }, (_, i) => {
    const launch = i + 1;
    const roles = q.controls ? q.mode === 'gpu' ? gpuControlOrder(launch) : controlOrder(launch)
      : ['frames', 'gpu'].includes(q.mode) ? ['A', 'P'] : ['A'];
    return roles.map(role => ({
      ...q, launch, role, engine: (q.mode === 'cpu' ? i % 2 : role === 'P') ? 'pixi' : 'zorza',
    }));
  }).flat();
}

type Entry = ReturnType<typeof targetPlan>[number];

export function readTargetWindow(s: Record<string, any>, q: Entry) {
  assert(s.first.name === q.engine && Number.isFinite(s.first.firstUseMs) &&
    s.first.firstUseMs >= s.first.firstDrawMs && s.first.firstDrawMs >= 0);
  for (const key of ['cpu', 'frames', 'gpu']) assert.equal(s[key] !== undefined, q.mode === key && s.parity);
  if (!s.parity || q.mode === 'images') return null;
  const data = s[q.mode];
  assert.equal(data.warmup, 16);
  if (q.mode === 'frames') {
    assert(data.samples === 120 && Array.isArray(data.intervals) && data.intervals.length === 120);
    assert.deepEqual(data.draws, Array(136).fill(s.api[q.engine].draws), 'frame work changed');
    const intervals: number[] = data.intervals;
    assert(intervals.every(t => Number.isFinite(t) && t > 0));
    return { p99Ms: [...intervals].sort((a, b) => a - b)[118] };
  }
  assert(data.samples === 48 && data.paints === q.paints);
  if (q.mode === 'gpu') {
    const ms = readGpuWindow(data, q.engine, q.backend);
    if (q.backend === 'webgpu') {
      const expected = (q.scene === 'canvas' ? 1 : 2);
      const passes = q.engine === 'zorza' ? expected * 2 : expected + Number(q.space !== 'native');
      assert.equal(data.first.passes.length, passes);
      assert(data.first.passes.every((p: any) => p.kind === 'render'));
    }
    return { ms, metric: String(data.metric) };
  }
  assert(Array.isArray(data.raw) && data.raw.length === 48);
  const median = (name: string) => {
    const v: number[] = data.raw.map((r: any) => r[name]);
    assert(v.every(t => Number.isFinite(t) && t >= 0));
    v.sort((a, b) => a - b);
    const us = 500 * (v[23] + v[24]);
    assert(us > 0 && Number.isFinite(us));
    return us;
  };
  return { zorza: median('zorza'), pixi: median('pixi') };
}

export interface TargetRow {
  entry: Entry;
  sha256: string;
  identity: Record<string, unknown>;
  parity: boolean;
  window: ReturnType<typeof readTargetWindow>;
}

export function summarizeTargets(q: Request, rows: TargetRow[]) {
  const plan = targetPlan(q);
  assert.equal(rows.length, plan.length, 'incomplete series');
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'duplicate shot');
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(row.entry, plan[i], 'launch order');
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(row.identity, rows[0].identity, 'browser, adapter, image or work changed');
    assert(row.parity === true, 'RGBA mismatch');
  }
  if (!q.controls || (q.mode === 'cpu' && q.paints !== 32)) return { diagnostic: true, verdict: null };
  if (q.mode === 'gpu') {
    const metric = q.backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs';
    const series = rows.map(({ entry, sha256, window }) => {
      assert(window?.metric === metric && Number.isFinite(window.ms) && window.ms! > 0);
      return { ...entry, sha256, ms: window.ms! };
    });
    return { metric, ...gpuComparison(series, row => row.ms, 'zorza', 'pixi') };
  }
  const pairs = rows.map(({ entry, sha256, window }) => ({
    group: entry.launch, role: entry.role, receipt: sha256, zorza: window!.zorza!, pixi: window!.pixi!,
  }));
  return { metric: 'submissionUs', verdict: controlVerdict(pairs) };
}

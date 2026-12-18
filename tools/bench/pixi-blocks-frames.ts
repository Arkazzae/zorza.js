import assert from 'node:assert/strict';
import type { Launch } from './pixi-blocks.ts';

const backends = ['webgpu', 'webgl2'], names = ['addMany2D', 'ParticleContainer'];

export function framePlan(launches: number, pixi: string, angles?: string) {
  assert(Number.isSafeInteger(launches) && launches > 0 && pixi === '8.23.0' && (angles === 'unique' || angles === 'repeat'),
    '--frames needs PixiJS 8.23.0, a positive launch count and --angles unique or repeat');
  const plan = [];
  for (let group = 1; group <= launches; group++) {
    for (const backend of group % 2 ? backends : [...backends].reverse()) {
      for (const order of group % 2 ? [2, 3] : [3, 2]) {
        plan.push({ group, role: names[order - 2], request: { backend, angles, pixi, order } });
      }
    }
  }
  return plan;
}

export function readFrameWindow(data: Record<string, any>, name: string, backend: string): {
  firstDrawMs: number; firstUseMs: number; peakTargetBytes: number; p99Ms: number;
} {
  assert(names.includes(name));
  return validateFrameWindow(data, name, backend, name === 'addMany2D', 1000 * 1000, 2,
    name === 'addMany2D' && backend === 'webgl2' && data.drawingBufferFormat === undefined ? 3 : 2);
}

export function validateFrameWindow(data: Record<string, any>, name: string, backend: string,
  zorza: boolean, pixels: number, glTargets: 1 | 2, draws: number): {
  firstDrawMs: number; firstUseMs: number; peakTargetBytes: number; p99Ms: number;
} {
  assert.equal(data.name, name);
  assert(data.firstImage === true && data.warmup === 16, 'missing first frame or warmup');
  const { firstDrawMs, firstUseMs, peakTargetBytes, intervals } = data;
  assert(Number.isFinite(firstDrawMs) && Number.isFinite(firstUseMs) && firstUseMs >= firstDrawMs && firstDrawMs > 0);
  const direct = data.drawingBufferFormat !== undefined;
  if (direct) {
    assert(zorza && backend === 'webgl2');
    assert.equal(data.drawingBufferFormat, 0x8c43, 'expected SRGB8_ALPHA8');
    assert.equal(data.directPasses, 137);
  } else assert.equal(data.directPasses, undefined);
  const presentation = zorza && backend === 'webgl2' && !direct;
  assert.deepEqual(data.draws, Array(137).fill(draws), 'missing or unexpected draws during frame timing');
  const probe = zorza && backend === 'webgpu';
  assert.equal(data.attachments, presentation ? glTargets : Number(probe));
  assert.equal(peakTargetBytes, presentation ? 4 * pixels : probe ? 4 : 0);
  assert.equal(data.passes, backend === 'webgpu' ? 137 + Number(probe) : 0);
  if (zorza) {
    assert.equal(data.lateCompiles, 0);
    assert.equal(data.gpuErrors, 0);
  }
  assert(Array.isArray(intervals) && intervals.length === 120 && intervals.every(t => Number.isFinite(t) && t > 0));
  const p99Ms = [...intervals].sort((a, b) => a - b)[Math.ceil(0.99 * intervals.length) - 1];
  return { firstDrawMs, firstUseMs, p99Ms, peakTargetBytes };
}

export function summarizeFrames(rows: Launch[], launches: number, angles?: string) {
  const plan = framePlan(launches, '8.23.0', angles);
  assert.equal(rows.length, plan.length);
  assert.equal(new Set(rows.map(r => r.sha256)).size, rows.length, 'reused frame report');
  for (const [i, row] of rows.entries()) {
    const { group, role, request } = plan[i];
    assert.equal(row.launch, group);
    assert.equal(row.role, role);
    assert(/^[a-f0-9]{64}$/.test(row.sha256));
    const { backend, angles, pixi, order } = row;
    assert.deepEqual({ backend, angles, pixi, order }, request);
    assert.deepEqual(row.chrome, rows[0].chrome);
    const first = rows.find(r => r.backend === backend)!;
    assert.deepEqual(row.adapter, first.adapter);
    assert.equal(row.renderer, first.renderer);
    assert(row.api && row.frame);
    assert.deepEqual(row.api, first.api);
  }
  return backends.flatMap(backend => names.map(name => {
    const series = rows.filter(r => r.backend === backend && r.role === name).map(r => r.frame!);
    const median = (key: 'firstDrawMs' | 'firstUseMs' | 'p99Ms') => {
      const sorted = series.map(s => s[key]).sort((a, b) => a - b);
      return (sorted[(launches - 1) >> 1] + sorted[launches >> 1]) / 2;
    };
    return { backend, angles, name, launches, firstUseMs: median('firstUseMs'), firstDrawMs: median('firstDrawMs'),
      frameP99Ms: median('p99Ms'), peakTargetBytes: Math.max(...series.map(s => s.peakTargetBytes)) };
  }));
}

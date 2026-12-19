import assert from 'node:assert/strict';
import { controlOrder, controlVerdict, gpuComparison, gpuControlOrder } from './pixi-controls.ts';
import { readGpuWindow } from './pixi-window.ts';

type Backend = 'webgpu' | 'webgl2';
type Workload = 'reuse' | 'edit';
type Mode = 'cpu' | 'gpu';
type Entry = { launch:number; backend:Backend; workload:Workload; mode:Mode; role:string; first:string };
type Row = Entry & { identity:string; sha256:string; metric:string; zorza?:number; pixi?:number; ms?:number };

export function vectorPlan(backend:Backend, workload:Workload, mode:Mode): Entry[] {
  return Array.from({length:9},(_,i) => {
    const launch = i+1, roles = mode === 'cpu' ? controlOrder(launch) : gpuControlOrder(launch);
    return roles.map(role => ({backend,workload,mode,launch,role,
      first:(mode === 'gpu' ? role === 'P' : i%2) ? 'pixi' : 'zorza'}));
  }).flat();
}

export function verifyClock(value:unknown): number {
  const clock = value as { isolated:boolean; minimumStepMs:number; increments:number };
  assert(clock?.isolated === true && Number.isSafeInteger(clock.increments) && clock.increments > 0 &&
    typeof clock.minimumStepMs === 'number' && clock.minimumStepMs > 0 && clock.minimumStepMs < 0.1,
  'Expected an isolated clock with observed sub-100us increments');
  return clock.minimumStepMs;
}

export function readWindow(stats:Record<string,any>, entry:Entry, clock:unknown, paints:number) {
  const step = verifyClock(clock);
  const {cpu,gpu} = stats;
  if (entry.mode === 'gpu') {
    assert(!cpu && paints === 1 && gpu.warmup === 16 && gpu.samples === 48 && gpu.paints === 1);
    return {metric:String(gpu.metric),ms:readGpuWindow(gpu,entry.first,entry.backend)};
  }
  assert(!gpu && (paints === 8 || paints === 32) && cpu.warmup === 16 && cpu.samples === 48 &&
    cpu.paints === paints && Array.isArray(cpu.raw) && cpu.raw.length === 48);
  const median = (name:string) => {
    const values:number[] = cpu.raw.map((pair:Record<string,any>,i:number) => {
      assert.equal(pair.first,i%2 ? (entry.first === 'pixi' ? 'zorza' : 'pixi') : entry.first);
      assert(Number.isFinite(pair[name]) && pair[name] >= 0);
      return pair[name];
    });
    values.sort((a,b) => a-b);
    const duration = (values[23]+values[24])/2;
    assert(duration >= 10*step,'Median submission batch spans fewer than ten timer increments');
    return duration*1000/paints;
  };
  return {metric:'submissionUs',zorza:median('zorza'),pixi:median('pixi')};
}

export function summarize(rows:Row[]) {
  const base = rows[0], plan = vectorPlan(base.backend,base.workload,base.mode);
  assert.equal(rows.length,plan.length);
  assert.equal(new Set(rows.map(r => r.sha256)).size,rows.length);
  for (const [i,row] of rows.entries()) {
    const {launch,backend,workload,mode,role,first} = row;
    assert.deepEqual({launch,backend,workload,mode,role,first},plan[i]);
    assert.equal(row.identity,base.identity);
    assert(/^[a-f0-9]{64}$/.test(row.sha256));
    assert.equal(row.metric,mode === 'cpu' ? 'submissionUs' : backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs');
    if (mode === 'gpu') assert(Number.isFinite(row.ms) && row.ms! > 0);
  }
  if (base.mode === 'gpu') return gpuComparison(rows,r => r.ms!,'zorza','pixi');
  return {verdict:controlVerdict(rows.map(r => ({
    group:r.launch,role:r.role,receipt:r.sha256,zorza:r.zorza!,pixi:r.pixi!,
  })))};
}

// createGpuDiffuseGi on the probes that lie on faces, edges and corners: every case of edge-cases.ts and the Cornell
// room with its walls on the grid's bounds (cornell-reference.ts, inset 0). `cpu` is the largest difference of any
// irradiance value of the grid from createDiffuseGi's, over the CPU grid's largest value. For the fixture cases
// `gpuExpected` and `cpuExpected` are probe 0 of each field against the fixtures' analytic expectation (expect), which
// takes the faces where they are authored. A case fails when the GPU field is 1 % or more from the CPU's and also
// further than 1 % and than the CPU's from the expectation: two f32 roundings of a probe on a face may differ by
// more than that, and the expectation says which field the authored scene gives.
import { createGpuDiffuseGi } from '../../src/gi/gpu.ts';
import { createDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { cornellRoom } from './cornell-reference.ts';
import { CASES, expect, type EdgeCase } from './edge-cases.ts';

const zorza = { ready: false, frame: 0, error: null as string | null, stats: {} as Record<string, unknown> };
(globalThis as { __zorza?: typeof zorza }).__zorza = zorza;

const LIMIT = 0.01;
const figure = (value: number): number => Number(value.toPrecision(3));

interface Row { name: string; cpu: number; gpuExpected?: number; cpuExpected?: number; failed: boolean }

async function measure(device: GPUDevice, name: string, options: DiffuseGiOptions, item?: EdgeCase): Promise<Row> {
  const producer = await createGpuDiffuseGi(device, options);
  const gpu = (await producer.bake()).irradiance, cpu = createDiffuseGi(options).bake().irradiance;
  let worst = 0, top = 0;
  cpu.forEach((value, i) => {
    worst = Math.max(worst, Math.abs(gpu[i] - value));
    top = Math.max(top, Math.abs(value));
  });
  // A case whose CPU field is black passes only if the GPU field is black too.
  const against = figure(top ? worst / top : worst);
  producer.destroy();
  if (!item) return { name, cpu: against, failed: !(against < LIMIT) };
  const expected = expect(options, item.slack);
  const largest = expected.reduce((a, b) => Math.max(a, Math.abs(b)), 0) || 1;
  const off = (field: Float32Array): number => figure(expected.reduce((a, value, i) => Math.max(a, Math.abs(field[i] - value)), 0) / largest);
  const gpuExpected = off(gpu), cpuExpected = off(cpu);
  return { name, cpu: against, gpuExpected, cpuExpected, failed: !(against < LIMIT) && !(gpuExpected <= Math.max(cpuExpected, LIMIT)) };
}

try {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter');
  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', event => { zorza.error = (event as GPUUncapturedErrorEvent).error.message; });
  const rows: Row[] = [];
  for (const item of CASES) rows.push(await measure(device, `${item.group}: ${item.name}`, item.options, item));
  rows.push(await measure(device, 'Cornell room, inset 0', cornellRoom(0)));
  zorza.stats = { cases: rows.length, failed: rows.filter(row => row.failed).length, rows };
  document.getElementById('report')!.textContent = JSON.stringify(zorza.stats, null, 1);
} catch (error) {
  zorza.error = error instanceof Error ? error.stack ?? error.message : String(error);
}
zorza.ready = true;
const tick = (): void => { zorza.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);

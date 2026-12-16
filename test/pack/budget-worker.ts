// Runs one buildPack call for budget-bounds.test.ts in a worker, so the test can stop a runaway case. It says 'ready'
// once the packer is loaded, and reports the CPU time of this thread in buildPack alone (`cpuMs`): other processes on a
// busy host lengthen the wall time of a case, not its CPU time.
import { parentPort, workerData } from 'node:worker_threads';
import { buildPack, GlbError } from '../../src/pack/index.ts';

const { inputs, options } = workerData as { inputs: { file: string; bytes: Uint8Array }[]; options: object };
parentPort!.postMessage({ ready: true });
const start = process.threadCpuUsage();
const cpuMs = (): number => { const d = process.threadCpuUsage(start); return (d.user + d.system) / 1000; };
try {
  const r = buildPack(inputs, options);
  parentPort!.postMessage({ result: 'packed', bytes: r.bytes.length, cpuMs: cpuMs() });
} catch (e) {
  parentPort!.postMessage({ result: e instanceof GlbError ? 'GlbError' : (e as Error)?.constructor?.name, message: String((e as Error)?.message).slice(0, 300), cpuMs: cpuMs() });
}

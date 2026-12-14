// Runs one buildPack call for budget-bounds.test.ts in a worker, so the test can stop it at its time bound. It says
// 'ready' once the packer is loaded, so the bound covers buildPack alone and not the worker's start-up.
import { parentPort, workerData } from 'node:worker_threads';
import { buildPack, GlbError } from '../../src/pack/index.ts';

const { inputs, options } = workerData as { inputs: { file: string; bytes: Uint8Array }[]; options: object };
parentPort!.postMessage({ ready: true });
try {
  const r = buildPack(inputs, options);
  parentPort!.postMessage({ result: 'packed', bytes: r.bytes.length });
} catch (e) {
  parentPort!.postMessage({ result: e instanceof GlbError ? 'GlbError' : (e as Error)?.constructor?.name, message: String((e as Error)?.message).slice(0, 300) });
}

// A pack worker on a Node worker thread for test/pack/workers.test.ts: servePack over the MessagePort it is given,
// honest, or misbehaving in the way `mode` names, at its first request of the kind the mode acts on.
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { bandRows } from '../../src/pack/protocol.ts';
import { servePack } from '../../src/pack/worker.ts';

export type WorkerMode =
  | 'honest'
  /** Encode requests: blocks one byte short; an error that is no refusal; no answer; process.exit; an uncaught throw; a reply to another id. */
  | 'short-blocks' | 'encode-error' | 'encode-silent' | 'encode-exit' | 'encode-throw' | 'encode-wrong-id'
  /** Build requests: no answer; a band one row short; a job larger than any budget allows; process.exit after its first texture. */
  | 'build-silent' | 'build-short-band' | 'build-oversize' | 'build-exit';

const { port, mode } = workerData as { port: MessagePort; mode: WorkerMode };
type Listener = (event: { readonly data: unknown }) => void;
let acted = false, bandTexels = 0;

/** The first request of `kind`: true once, when the mode acts on it. */
function first(kind: string, data: unknown): boolean {
  if (acted || (data as { type?: unknown })?.type !== kind) return false;
  acted = true;
  return true;
}

servePack({
  postMessage(message: unknown, transfer: ArrayBuffer[]) {
    const m = message as Record<string, unknown>;
    if (mode === 'short-blocks' && m.type === 'blocks' && !acted) {
      acted = true;
      const blocks = (m.blocks as Uint8Array).slice(1);
      port.postMessage({ ...m, blocks }, [blocks.buffer]);
      return;
    }
    if (mode === 'encode-wrong-id' && m.type === 'blocks' && !acted) {
      acted = true;
      port.postMessage({ ...m, id: (m.id as number) + 1000 }, transfer);
      return;
    }
    if (mode === 'build-short-band' && m.type === 'jobs' && !acted) {
      acted = true;
      const [job, ...rest] = m.jobs as { bands: Uint8Array[] }[];
      const [band, ...bands] = job.bands;
      const short = band.slice(0, Math.max(0, band.byteLength - 4));
      port.postMessage({ ...m, jobs: [{ ...job, bands: [short, ...bands] }, ...rest] }, [short.buffer, ...rest.flatMap((j) => j.bands.map((b) => b.buffer as ArrayBuffer)), ...bands.map((b) => b.buffer as ArrayBuffer)]);
      return;
    }
    if (mode === 'build-oversize' && m.type === 'jobs' && !acted) {
      acted = true;
      // A 2048 × 2048 BC7 level cut as the protocol cuts it: 16 MiB of texels, past the bound the test's budget gives.
      const rows = bandRows('bc7-rgba-unorm', 2048, bandTexels), bands: Uint8Array[] = [];
      for (let y = 0; y < 2048; y += rows) bands.push(new Uint8Array(2048 * Math.min(rows, 2048 - y) * 4));
      port.postMessage({ ...m, jobs: [{ format: 'bc7-rgba-unorm', width: 2048, height: 2048, channels: 'rgba', bands }] }, bands.map((b) => b.buffer as ArrayBuffer));
      return;
    }
    port.postMessage(message, transfer);
    if (mode === 'build-exit' && m.type === 'jobs') process.exit(3);
  },
  addEventListener(_type: 'message', listener: Listener) {
    port.addEventListener('message', (event) => {
      const data = (event as unknown as { data: unknown }).data;
      if ((data as { type?: unknown })?.type === 'build') bandTexels = (data as { bandTexels: number }).bandTexels;
      if (mode === 'encode-error' && first('encode', data)) {
        port.postMessage({ zorzaPack: 1, type: 'error', id: (data as { id: number }).id, kind: 'other', message: 'the encoder broke' });
        return;
      }
      if ((mode === 'encode-silent' && first('encode', data)) || (mode === 'build-silent' && first('build', data))) return;
      if (mode === 'encode-exit' && first('encode', data)) process.exit(2);
      if (mode === 'encode-throw' && first('encode', data)) throw new Error('uncaught in the worker');
      listener({ data });
    });
  },
  start() { port.start(); },
});
// Serving: the test may start (a worker still loading its modules would count against a short timeoutMs).
parentPort?.postMessage('ready');

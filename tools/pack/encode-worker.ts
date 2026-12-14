// The worker of tools/pack/encode-threads.ts: encodes each band of block rows it is given with the packer's encoders,
// sends the blocks back (or the encoder's error, with its class), then wakes the calling thread, which waits on
// Atomics.wait. encode-threads.ts starts it as new Worker(new URL('./encode-worker.ts', import.meta.url)), which the
// package build follows and rewrites to .js beside it, so a worker loads the same copy of the packer as the command.

import { isMainThread, workerData, type MessagePort } from 'node:worker_threads';
import { EngineError } from '../../src/core/assert.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { encodeJob, type EncodeJob } from '../../src/pack/texture-variants.ts';

/**
 * What a worker is started with: its end of the channel, its index, and the shared words: [0] it raises once a band is
 * answered or it stops, [1 + index] its state (WORKER_STARTING, WORKER_RUNNING, WORKER_GONE).
 */
export interface WorkerStart { readonly port: MessagePort; readonly signal: Int32Array; readonly index: number }
/** A worker's state in the shared words: not yet running, running, stopped (an exit or an uncaught error). */
export const WORKER_STARTING = 0, WORKER_RUNNING = 1, WORKER_GONE = 2;
/** A band to encode, and its blocks back. */
export interface BandMessage { readonly band: number; readonly job: EncodeJob }
export interface BlocksMessage { readonly band: number; readonly blocks: Uint8Array }
/** A band the encoder refused: its message, and the class of its error (the packer's GlbError, the encoders' EngineError). */
export interface FailedMessage { readonly band: number; readonly error: string; readonly kind: 'glb' | 'engine' | 'other' }

if (!isMainThread) {
  const { port, signal, index } = workerData as WorkerStart;
  // Stopping by an exit or an uncaught error runs this; a thread that dies outright does not, and the calling thread's
  // deadline for the band covers it.
  process.on('exit', () => {
    Atomics.store(signal, 1 + index, WORKER_GONE);
    Atomics.add(signal, 0, 1);
    Atomics.notify(signal, 0);
  });
  Atomics.store(signal, 1 + index, WORKER_RUNNING);
  port.on('message', ({ band, job }: BandMessage) => {
    try {
      const blocks = encodeJob(job);
      port.postMessage({ band, blocks } satisfies BlocksMessage, [blocks.buffer as ArrayBuffer]);
    } catch (e) {
      const kind = e instanceof GlbError ? 'glb' : e instanceof EngineError ? 'engine' : 'other';
      port.postMessage({ band, error: e instanceof Error ? e.message : String(e), kind } satisfies FailedMessage);
    }
    Atomics.add(signal, 0, 1);
    Atomics.notify(signal, 0);
  });
}

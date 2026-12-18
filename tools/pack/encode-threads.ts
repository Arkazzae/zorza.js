// Block encoding on several threads for the pack CLI (BuildOptions.encode): an EncodeRunner that splits each level
// into bands of whole block rows, encodes the bands on worker threads (node:worker_threads) and joins their blocks in
// order. Blocks are encoded each on its own, so the bytes are those of the calling thread's encoding
// (encodeInThread) for every thread count. buildPack stays synchronous: the calling thread hands out the bands and
// blocks on Atomics.wait until a worker reports one done, then takes its blocks with receiveMessageOnPort.
//
// The workers run encode-worker.ts, started by a URL relative to this module, which the package build follows and
// rewrites, so they load the same copy of the packer as the command.

import { availableParallelism } from 'node:os';
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import { BLOCK_FORMAT_INFO } from '../../src/asset/texture-variant-formats.ts';
import { EngineError } from '../../src/core/assert.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { encodeInThread, type EncodeJob, type EncodeRunner } from '../../src/pack/texture-variants.ts';
import { WORKER_GONE, WORKER_RUNNING, WORKER_STARTING, type BandMessage, type BlocksMessage, type FailedMessage, type WorkerStart } from './encode-worker.ts';

/** Below this many texels a call is encoded in the calling thread: starting the work costs more than it saves. */
const INLINE_TEXELS = 64 * 64;
/** Bands a call is cut into, per thread, so that threads finishing early take more. */
const BANDS_PER_THREAD = 4;

/** The machine's threads (os.availableParallelism), the CLI's default. */
export function defaultThreads(): number {
  return availableParallelism();
}

/** An EncodeRunner on `threads` threads, and the call that stops its workers. */
export interface EncodeThreads {
  readonly threads: number;
  readonly run: EncodeRunner;
  close(): Promise<void>;
}

/** A level cut into bands of whole block rows, `rows` block rows each: the jobs for its bands, top to bottom. */
export function bandsOf(job: EncodeJob, rows: number): EncodeJob[] {
  const bh = BLOCK_FORMAT_INFO[job.format].blockHeight, step = rows * bh, out: EncodeJob[] = [];
  for (let y0 = 0; y0 < job.height; y0 += step) {
    const y1 = Math.min(job.height, y0 + step);
    out.push({ ...job, height: y1 - y0, rgba: job.rgba.slice(y0 * job.width * 4, y1 * job.width * 4) });
  }
  return out;
}

/** How long the calling thread waits at a time before it looks at the workers again. */
const SLICE_MS = 250;
/** At most this many texels a band, so that a band is answered within seconds even by the slowest encoder. */
const MAX_BAND_TEXELS = 65536;

/** How long a worker may take to start, and to answer a band (EncodeThreadsOptions). */
export interface EncodeThreadsOptions {
  /** The worker's module (tests); default encode-worker.ts. */
  readonly worker?: URL;
  /** Milliseconds a worker may take to start running. Default 10,000. */
  readonly startMs?: number;
  /**
   * Milliseconds a worker may take to answer one band. Default 60,000: a band is at most MAX_BAND_TEXELS, which the
   * slowest encoder (ASTC, about 23 s a megapixel on one thread) answers in about 1.5 s.
   */
  readonly bandMs?: number;
}

/**
 * Block encoding on `threads` threads (1: in the calling thread). Workers start at the first call that is worth them
 * and stay until close(); they do not keep the process alive. A worker that stops (an exit, an uncaught error) fails
 * the call within SLICE_MS; one that does not start within `startMs`, or does not answer a band within `bandMs`
 * (killed, out of memory, stuck), fails it then. The error names the image, the level and the block rows; the workers
 * are stopped, and the next call starts new ones.
 */
export function encodeThreads(threads: number, options: EncodeThreadsOptions = {}): EncodeThreads {
  if (!Number.isInteger(threads) || threads < 1) throw new Error(`encodeThreads: ${threads} is not a positive whole number of threads`);
  if (threads === 1) return { threads, run: encodeInThread, close: async () => {} };
  const startMs = options.startMs ?? 10_000, bandMs = options.bandMs ?? 60_000;
  // The pool: its workers, and the shared words: [0] counts answers and exits, [1 + k] is worker k's state.
  let pool: { workers: { worker: Worker; port: MessagePort }[]; signal: Int32Array; started: number } | null = null;
  const start = (): NonNullable<typeof pool> => {
    if (pool !== null) return pool;
    const signal = new Int32Array(new SharedArrayBuffer(4 * (1 + threads)));
    const workers: { worker: Worker; port: MessagePort }[] = [];
    let channel: MessageChannel | undefined;
    try {
      for (let index = 0; index < threads; index++) {
        channel = new MessageChannel();
        const worker = new Worker(options.worker ?? new URL('./encode-worker.ts', import.meta.url), {
          workerData: { port: channel.port2, signal, index } satisfies WorkerStart, transferList: [channel.port2],
        });
        workers.push({ worker, port: channel.port1 });
        channel = undefined;
        // A worker that cannot start reports it as an event the calling thread hears only later; its state says it.
        worker.on('error', () => {});
        worker.unref();
      }
    } catch (error) {
      // A synchronous startup failure can leave both an untransferred channel and earlier workers.
      channel?.port1.close();
      channel?.port2.close();
      for (const w of workers) { w.port.close(); void w.worker.terminate(); }
      throw error;
    }
    return pool = { workers, signal, started: performance.now() };
  };
  const stop = (): void => {
    if (pool === null) return;
    for (const w of pool.workers) { w.port.close(); void w.worker.terminate(); }
    pool = null;
  };
  const run: EncodeRunner = (jobs) => {
    if (jobs.reduce((n, j) => n + j.width * j.height, 0) < INLINE_TEXELS) return encodeInThread(jobs);
    // Bands of the same number of block rows across the call, about BANDS_PER_THREAD a thread, none above MAX_BAND_TEXELS.
    const blockRows = jobs.map((j) => Math.ceil(j.height / BLOCK_FORMAT_INFO[j.format].blockHeight));
    const rows = Math.max(1, Math.ceil(blockRows.reduce((n, r) => n + r, 0) / (threads * BANDS_PER_THREAD)));
    const cut = jobs.map((j) => bandsOf(j, Math.max(1, Math.min(rows, Math.floor(MAX_BAND_TEXELS / (j.width * BLOCK_FORMAT_INFO[j.format].blockHeight))))));
    const bands = cut.flat(), blocks: Uint8Array[] = new Array(bands.length);
    // Each band's job and first block row, for messages.
    const whose: { job: number; row: number }[] = [];
    cut.forEach((parts, j) => {
      let row = 0;
      for (const p of parts) { whose.push({ job: j, row }); row += Math.ceil(p.height / BLOCK_FORMAT_INFO[p.format].blockHeight); }
    });
    const { workers, signal, started } = start();
    // The band each worker has (-1: none), and when it got it.
    const current = workers.map(() => -1), handed = workers.map(() => 0);
    let next = 0, pending = 0;
    let failed: FailedMessage | null = null;
    const give = (k: number): void => {
      if (next >= bands.length) return;
      const job = bands[next];
      workers[k].port.postMessage({ band: next, job } satisfies BandMessage, [job.rgba.buffer as ArrayBuffer]);
      current[k] = next;
      handed[k] = performance.now();
      next++;
      pending++;
    };
    // What a band is, in a message: its image, level, format and block rows.
    const describe = (band: number): string => {
      const { job: j, row } = whose[band], job = jobs[j], b = bands[band], bh = BLOCK_FORMAT_INFO[b.format].blockHeight;
      const last = row + Math.ceil(b.height / bh) - 1;
      return `image '${job.name ?? '(unnamed)'}', level ${job.level ?? '?'} (${job.width} × ${job.height} in ${job.format}), block rows ${row} to ${last}`;
    };
    workers.forEach((_, k) => give(k));
    let now = started, retired = false;
    while (pending > 0) {
      const seen = Atomics.load(signal, 0);
      let got = false;
      for (let k = 0; k < workers.length; k++) {
        if (current[k] < 0) continue;
        // A worker posts its final answer before marking itself gone. Read the state first so
        // the normal drain below sees that answer before we diagnose a missing one.
        const state = Atomics.load(signal, 1 + k);
        if (state === WORKER_GONE) retired = true;
        for (let m = receiveMessageOnPort(workers[k].port); m !== undefined; m = receiveMessageOnPort(workers[k].port)) {
          const message = m.message as BlocksMessage | FailedMessage;
          pending--;
          got = true;
          current[k] = -1;
          if ('error' in message) {
            // No more bands: wait for those out, then fail as the calling thread would have.
            failed ??= message;
            next = bands.length;
          } else {
            blocks[message.band] = message.blocks;
            if (state !== WORKER_GONE) give(k);
          }
        }
        const band = current[k];
        if (band < 0) continue;
        if (state === WORKER_GONE) {
          stop();
          throw new Error(`encodeThreads: the worker thread encoding ${describe(band)} stopped without an answer`);
        }
        if (state === WORKER_STARTING && now - started > startMs) {
          stop();
          throw new Error(`encodeThreads: the worker thread for ${describe(band)} did not start within ${startMs / 1000} s`);
        }
        if (state === WORKER_RUNNING && now - handed[k] > bandMs) {
          stop();
          throw new Error(`encodeThreads: the worker thread encoding ${describe(band)} gave no answer within ${bandMs / 1000} s`);
        }
      }
      if (got || pending === 0) continue;
      Atomics.wait(signal, 0, seen, SLICE_MS);
      now = performance.now();
    }
    if (retired) {
      stop();
      if (next < bands.length) throw new Error(`encodeThreads: no worker left to encode ${describe(next)}`);
    }
    if (failed !== null) throw failed.kind === 'glb' ? new GlbError(failed.error) : failed.kind === 'engine' ? new EngineError(failed.error) : new Error(failed.error);
    // Each level's bands joined in order: blocks are stored row by row.
    let at = 0;
    return cut.map((parts) => {
      const own = blocks.slice(at, at + parts.length);
      at += parts.length;
      if (own.length === 1) return own[0];
      const out = new Uint8Array(own.reduce((n, b) => n + b.length, 0));
      let o = 0;
      for (const b of own) { out.set(b, o); o += b.length; }
      return out;
    });
  };
  return {
    threads, run,
    close: async () => {
      if (pool === null) return;
      const { workers } = pool;
      pool = null;
      await Promise.all(workers.map((w) => { w.port.close(); return w.worker.terminate(); }));
    },
  };
}

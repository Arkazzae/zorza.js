// loadGlb (zorzajs/pack): a .glb at an address to an opened pack, in one call. It fetches the file,
// packs it off the calling thread on a pack worker it starts itself (worker.ts, the package's zorzajs/pack/worker
// entry) and stops, and opens the pack. The pool (workers.ts) and the packer (build.ts) load on first use, by dynamic
// import, so a game that never calls loadGlb downloads neither.
//
// Where the pack is made is settled before the file reaches any packer, and never changes after: a worker that cannot
// start (a strict CSP, a sandboxed iframe, a bundler that does not emit the worker's file) is found by a probe it must
// answer, and only then does the file pack on the calling thread. A failure once the file is on its way to a packer,
// a refusal of the file (GlbError) included, reaches the caller: a file that brought a worker down is not packed again
// on the page's thread.
//
// What comes from outside, and what bounds it:
//   - the response: its status (refused unless ok), its Content-Length (refused over the cap before a byte is read) and
//     its body (read in chunks, refused as soon as the total passes the cap). The cap is pack.budget.bytes when the
//     caller gives one, else LOAD_GLB_MAX_BYTES, the largest budget any file gets. Nothing else of the response is read.
//   - the file's bytes: only a packer reads them, with its budget (bytes and steps, glb.ts) on every path: buildPack on
//     the calling thread, the packer on the own worker or the game's pool, where the pool also holds the batches the
//     builder sends to the sum of the budgets (workers.ts) and its silence to timeoutMs and BUILD_BOUND_MS.
//   - the pack the worker sends back: opened by openPack, which checks it as it checks any pack.
//   - the address: only its last path segment is used, as the file name buildPack stores and names in messages.
//   - the own worker's first answer: any message at all; an error event first, or WORKER_PROBE_MS of silence, means
//     the page refused the worker. The probe carries nothing of the file.
// Time: the probe is bounded by WORKER_PROBE_MS; the build by the pool's timeoutMs (120 s of silence) and
// BUILD_BOUND_MS; the request by the caller's signal alone. The own worker is terminated in a finally on every path.

import type { LoadedModel } from '../asset/loaded-model.ts';
import { openPack, PackError } from '../asset/pack-reader.ts';
import { checkBuildOptions, namedOptions, sceneOptions } from './build-arguments.ts';
import type { BuildOptions, PackInput, PackResult } from './build.ts';
import { BUDGET_BYTES_CAP } from './limits.ts';
import type { PackWorkerPort, PackWorkers } from './workers.ts';

/**
 * The options of {@link loadGlb}.
 * @experimental
 */
export interface LoadGlbOptions {
  /** glTF scene index passed to the packer. */
  readonly scene?: number;
  /** Keep a mesh that several copies show once (PackInput.sharedGeometry). @default false */
  readonly sharedGeometry?: boolean;
  /** Keep the chosen scene's source records. @default false */
  readonly authored?: boolean;
  /** Scalar keys to retain from scene and node extras with authored enabled. @default [] */
  readonly extras?: readonly string[];
  /**
   * Where the file packs. By default on a module worker that loadGlb starts from the package's pack worker entry and
   * stops before it returns; where the page cannot start that worker, on the calling thread, with one console warning.
   * A pool from createPackWorkers packs on the game's own workers, which stay open for the next load. `false` packs on
   * the calling thread, which blocks it while it packs. Where there is no `Worker` (Node), the file packs on the
   * calling thread.
   * @default undefined (its own worker)
   */
  readonly worker?: PackWorkers | false;
  /**
   * buildPack's options (compress, impostor budget, order …), but for `encode` and `codecs`, which are refused on
   * every path, and `library`: the pack of one file holds its own textures. `budget.bytes` also bounds the download:
   * a file larger than it is refused before it is read whole.
   * @default {}
   */
  readonly pack?: Omit<BuildOptions, 'encode' | 'codecs' | 'library'>;
  /**
   * Gives up the load: the request is aborted, loadGlb's own worker is terminated at once, and the promise is rejected
   * with the signal's reason. A build already on the game's pool (`worker: pool`) runs to its end there.
   */
  readonly signal?: AbortSignal;
}

/**
 * The largest file loadGlb reads without a `pack.budget.bytes` of the caller's: the largest budget any file gets
 * (glb.ts BUDGET_BYTES_CAP, 2 GiB). A file larger than the most it may allocate is refused before it is read whole.
 */
export const LOAD_GLB_MAX_BYTES = BUDGET_BYTES_CAP;

/** How long loadGlb's own worker may take to answer its probe before it counts as refused: 30 s. */
export const WORKER_PROBE_MS = 30_000;

/**
 * Fetches a .glb, packs it and opens the pack. Pass the model to `createScene({ models })`, or read its meshes,
 * textures and materials with `await model.pack.content()`.
 *
 * By default the file packs on a module worker that loadGlb starts and stops itself, so the page keeps drawing while
 * it packs; the worker starts while the file downloads. A page that cannot start it packs on the calling thread and
 * writes one console warning.
 * @param url The file's address, relative to the page.
 * @returns The model's name, the opened pack, the packer's warnings and an empty list of clip events.
 * @throws PackError when the request fails (naming the address and the HTTP status), when the file is larger than its
 * budget, or when an option is of the wrong kind; GlbError when the packer refuses the file; the signal's reason when
 * the load is given up.
 * @example
 * const hero = await loadGlb('models/hero.glb');
 * const content = await hero.pack.content();
 * @experimental
 */
export async function loadGlb(url: string | URL, options: LoadGlbOptions = {}): Promise<LoadedModel> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new PackError('loadGlb takes its options as an object');
  const { worker, signal } = options;
  const { pack: raw = {} } = options;
  if (worker !== undefined && worker !== false && (typeof worker !== 'object' || worker === null || typeof worker.build !== 'function')) {
    throw new PackError('LoadGlbOptions.worker is neither a pool from createPackWorkers nor false');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new PackError('LoadGlbOptions.pack is not an object of buildPack options');
  const loose = namedOptions(raw, true) as BuildOptions;
  if (loose.encode !== undefined || loose.codecs !== undefined) {
    throw new PackError('LoadGlbOptions.pack takes neither encode nor codecs: a pack worker encodes and compresses with the packer\'s own');
  }
  const pack = checkBuildOptions(loose);
  const selection = sceneOptions(options, 'LoadGlbOptions');
  const cap = pack.budget?.bytes ?? LOAD_GLB_MAX_BYTES;
  signal?.throwIfAborted();
  const address = String(url);

  let probing: AbortController | undefined;
  let own: Worker | null = null;
  const stop = (): void => {
    own?.terminate();
    own = null;
  };
  try {
    let res: Response;
    try {
      res = await fetch(url, { signal });
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      throw new PackError(`loadGlb: GET ${address} failed: ${said(e)}`);
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new PackError(`loadGlb: GET ${address} failed with HTTP ${res.status}`);
    }

    // The own worker starts while the body downloads.
    let probe: Promise<string | null> | null = null, refused: string | null = null;
    if (worker === undefined && typeof Worker === 'function') {
      try {
        // A bundler sees the literal URL and emits the worker entry beside the page's code (the package build turns
        // the .ts into .js).
        own = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
        probing = new AbortController();
        probe = answered(own, probing.signal, stop);
      } catch (e) {
        refused = workerRefusal(`new Worker threw ${said(e)}`);
      }
    }
    const bytes = await abortable(download(address, res, cap, signal), signal);
    const inputs: PackInput[] = [{ file: fileOf(address), bytes, ...selection }];
    if (probe !== null) refused = await abortable(probe, signal);

    let packed: PackResult;
    if (own !== null && refused === null) {
      const { createPackWorkers } = await abortable(import('./workers.ts'), signal);
      const started = own;
      const pool = createPackWorkers([started as unknown as PackWorkerPort], { onWorkerError: () => started.terminate() });
      try {
        // Moved, not copied: no failure past this point packs the file anywhere else.
        packed = await abortable(pool.build(inputs, { ...pack, transferInputs: true }), signal);
      } finally {
        pool.dispose();
      }
    } else if (worker !== undefined && worker !== false) {
      packed = await abortable(worker.build(inputs, pack), signal);
    } else {
      if (refused !== null) {
        console.warn(`[zorza] loadGlb could not start its pack worker (${refused}), so ${address} packs on the calling thread, which stops drawing while it packs. A strict CSP (worker-src), a sandboxed iframe, or a bundler that does not emit new URL('./worker.js', import.meta.url) (esbuild) causes this. Pass { worker: createPackWorkers([new Worker(url, { type: 'module' })]) } with a worker module of your own that imports 'zorzajs/pack/worker', or { worker: false } to pack here without this warning.`);
      }
      const { buildPack } = await abortable(import('./build.ts'), signal);
      packed = buildPack(inputs, pack);
    }
    stop();
    signal?.throwIfAborted();
    const opened = await openPack(packed.bytes);
    signal?.throwIfAborted();
    const model = opened.toc.models[0];
    if (model === undefined) throw new PackError(`loadGlb: ${address} packed to no model`);
    return { name: model.name, pack: opened, warnings: packed.warnings, events: [] };
  } finally {
    probing?.abort();
    stop();
  }
}

// These phrases form part of the fallback warning. The package builder codes them like other packer diagnostics.
function workerRefusal(reason: string): string { return reason; }

/**
 * Null once `worker` answers a probe, or why it is refused: an error event before any answer, or no answer within
 * WORKER_PROBE_MS (the load's signal ends the wait too). A pack worker answers every message it gets, one of no protocol with a refusal
 * (test/pack/pack-protocol.test.ts), so any message back shows that its module loaded and runs.
 */
function answered(worker: Worker, signal: AbortSignal, stop: () => void): Promise<string | null> {
  return new Promise((resolve) => {
    const done = (why: string | null): void => {
      clearTimeout(timer);
      worker.removeEventListener('message', ok);
      worker.removeEventListener('error', failed);
      signal.removeEventListener('abort', given);
      // A refused worker is no longer needed, even if the body never finishes downloading.
      if (why !== null) stop();
      resolve(why);
    };
    // The load is given up: the caller sees the signal's reason (abortable), and the timer goes now.
    const given = (): void => done(workerRefusal('the load was given up'));
    const ok = (): void => done(null);
    const failed = (event: ErrorEvent | Event): void => {
      // Taken here: the page's console gets the one warning instead.
      event.preventDefault();
      const message = said(event);
      done(message ? workerRefusal(`it raised an error: ${message}`) : workerRefusal('its module did not load'));
    };
    const timer = setTimeout(() => done(workerRefusal(`it did not answer within ${WORKER_PROBE_MS} ms`)), WORKER_PROBE_MS);
    worker.addEventListener('message', ok);
    worker.addEventListener('error', failed);
    signal.addEventListener('abort', given, { once: true });
    try {
      worker.postMessage(null);
    } catch (e) {
      done(workerRefusal(`it refused a message: ${said(e)}`));
    }
  });
}

/** The body of `res`, refused once it passes `cap` bytes; a Content-Length over `cap` is refused before any is read. */
async function download(address: string, res: Response, cap: number, signal: AbortSignal | undefined): Promise<Uint8Array> {
  const tooLarge = (): PackError => new PackError(`loadGlb: ${address} is larger than ${cap} bytes, the budget of its packing (PackBuildOptions.budget.bytes)`);
  const declared = Number(res.headers.get('content-length') ?? '');
  if (declared > cap) {
    void res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  try {
    if (res.body === null) {
      const whole = new Uint8Array(await res.arrayBuffer());
      if (whole.byteLength > cap) throw tooLarge();
      return whole;
    }
    const reader = res.body.getReader(), parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      parts.push(value);
    }
    if (parts.length === 1 && parts[0].byteOffset === 0 && parts[0].byteLength === parts[0].buffer.byteLength) return parts[0];
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.byteLength;
    }
    return bytes;
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    if (e instanceof PackError) throw e;
    throw new PackError(`loadGlb: GET ${address} failed while reading: ${said(e)}`);
  }
}

/** `promise`, or the signal's reason as soon as it aborts. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

/** The file name of an address: its last path segment, decoded, without query or fragment. */
function fileOf(address: string): string {
  const last = address.replace(/[?#].*$/s, '').replace(/^.*\//s, '');
  let name = last;
  try { name = decodeURIComponent(last); } catch { /* Kept as written. */ }
  return name.trim() === '' ? 'model.glb' : name;
}

/** What an error, an error event or a thrown value says, as far as it can be read. */
function said(value: unknown): string {
  try {
    if (value instanceof Error) return value.message;
    if (typeof value === 'object' && value !== null) {
      const v = value as { message?: unknown; error?: unknown };
      if (typeof v.message === 'string' && v.message !== '') return v.message;
      if (v.error instanceof Error) return v.error.message;
      return '';
    }
    return String(value);
  } catch {
    return '';
  }
}

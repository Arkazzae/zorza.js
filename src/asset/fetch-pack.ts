// zorzajs/fetch-pack: fetchPackStream with the download, the checksums and the decompression in a module worker, so that
// packs arriving while the game runs take little of the page's thread. The worker (fetch-pack-worker.ts) reads each pack
// with the same reader and moves every decoded section here; this side holds the Pack the game reads. One worker serves
// every pack of the page and is stopped once it has had nothing to do for a while. Where a page cannot start it (a
// strict CSP, a sandboxed iframe, a bundler that does not emit its file, Node), packs are read on the calling thread.

import { Pack, PackError, fetchPackStream, type StreamPackOptions } from './pack-reader.ts';
import type { FetchPackMessage, FetchPackRequest } from './fetch-pack-worker.ts';
import { readOptionalFields } from './pack-toc-optional.ts';

/**
 * The options of {@link fetchPack}: those of fetchPackStream, and the worker.
 * @experimental
 */
export type FetchPackOptions = StreamPackOptions & {
  /** The options of the request. Its `signal` gives the load up, as it does for fetchPackStream. */
  init?: RequestInit;
  /**
   * A module worker of the game's own that imports 'zorzajs/fetch-pack/worker', for a bundler that does not emit the
   * engine's worker file or a CSP that allows only the game's. fetchPack never stops it. `false` reads on the calling
   * thread. By default fetchPack starts one worker itself and shares it between all packs.
   */
  worker?: Worker | false;
};

/** How long the shared worker stays after its last pack: long enough for the next one of a game that loads in turn. */
export const FETCH_WORKER_IDLE_MS = 2000;
/** How long a worker may take to answer its probe before it counts as refused. */
export const FETCH_WORKER_PROBE_MS = 30_000;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  // A failure nobody waits for is not an unhandled rejection: it reaches the caller through `done` or a section.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** A worker and the packs it is reading. */
interface Host {
  readonly worker: Worker;
  readonly own: boolean;
  /** True once the worker has answered its probe, false when the page refuses it. */
  readonly ready: Promise<boolean>;
  readonly jobs: Map<number, (message: FetchPackMessage | Error) => void>;
  /** Takes the listeners off the worker. */
  readonly off: () => void;
  idle: ReturnType<typeof setTimeout> | undefined;
}

const hosts = new Map<Worker, Host>();
let shared: Host | null = null;
let refused = false;
let lastId = 0;

function refuse(why: string): void {
  if (refused) return;
  refused = true;
  console.warn(`[zorza] fetchPack could not start its worker (${why}), so packs are read on the calling thread. A strict CSP (worker-src), a sandboxed iframe, or a bundler that does not emit new URL('./fetch-pack-worker.js', import.meta.url) (esbuild) causes this. Pass { worker } with a module worker of your own that imports 'zorzajs/fetch-pack/worker', or { worker: false } to read here without this warning.`);
}

/** Stops a worker the engine started; a worker of the game's own only loses the listeners. */
function discard(host: Host): void {
  clearTimeout(host.idle);
  hosts.delete(host.worker);
  if (shared === host) shared = null;
  host.off();
  if (host.own) host.worker.terminate();
}

function hostOf(worker: Worker, own: boolean): Host {
  const answered = deferred<boolean>();
  const jobs = new Map<number, (message: FetchPackMessage | Error) => void>();
  let alive = false;
  const listening = new AbortController(), heard = { signal: listening.signal };
  const host: Host = { worker, own, ready: answered.promise, jobs, off: () => listening.abort(), idle: undefined };
  const fail = (why: string): void => {
    clearTimeout(probe);
    if (!alive) {
      if (own) refuse(why);
      answered.resolve(false);
    } else {
      // Packs already on their way fail: what brought the worker down is not tried again on the page's thread.
      for (const job of [...jobs.values()]) job(new PackError(`fetchPack: the worker failed: ${why}`));
    }
    discard(host);
  };
  const probe = setTimeout(() => fail(`it did not answer within ${FETCH_WORKER_PROBE_MS} ms`), FETCH_WORKER_PROBE_MS);
  worker.addEventListener('message', ({ data }: MessageEvent<FetchPackMessage>) => {
    // Without a number it is none of ours: the game's worker may say other things.
    if (typeof data?.zorzaFetch !== 'number') return;
    if (data.zorzaFetch === 0) {
      alive = true;
      clearTimeout(probe);
      // Idle from the start: a load given up while the worker was still starting leaves it no pack to end with.
      idleSoon(host);
      answered.resolve(true);
    } else {
      jobs.get(data.zorzaFetch)?.(data);
    }
  }, heard);
  worker.addEventListener('error', (event) => {
    // The engine's own worker is reported by the one warning or the pack's promise; a game's keeps its console error.
    if (own) event.preventDefault();
    fail((event as ErrorEvent).message || 'its module did not load');
  }, heard);
  worker.addEventListener('messageerror', () => fail('it sent a message that cannot be read'), heard);
  // A game's own worker may be a MessagePort-like object that queues until started.
  worker.postMessage({ zorzaFetch: 0 });
  hosts.set(worker, host);
  return host;
}

/** Lets a worker the engine started stop once it has had nothing to do for a while. */
function idleSoon(host: Host): void {
  if (host.own && host.jobs.size === 0 && hosts.get(host.worker) === host) host.idle = setTimeout(() => discard(host), FETCH_WORKER_IDLE_MS);
}

/** The worker to read with, or null where packs are read on the calling thread. */
async function hostFor(given: Worker | false | undefined): Promise<Host | null> {
  if (given === false) return null;
  let host: Host;
  if (given !== undefined) {
    host = hosts.get(given) ?? hostOf(given, false);
  } else {
    if (refused || typeof Worker !== 'function') return null;
    if (shared === null) {
      try {
        // A bundler sees the literal URL and emits the worker beside the page's code.
        shared = hostOf(new Worker(new URL('./fetch-pack-worker.ts', import.meta.url), { type: 'module' }), true);
      } catch (e) {
        refuse(`new Worker threw ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    }
    host = shared;
  }
  const ready = await host.ready;
  if (!ready && !host.own) throw new PackError('fetchPack: the worker given does not answer; does it import zorzajs/fetch-pack/worker?');
  return ready ? host : null;
}

function revive(error: { name: string; message: string }): Error {
  // The message is complete already: the constructor would add the production build's link to it again.
  if (error.name === 'PackError') return Object.assign(new PackError(''), { message: error.message });
  if (error.name === 'TypeError') return new TypeError(error.message);
  return Object.assign(new Error(error.message), { name: error.name });
}

/** Reads one pack on `host`; resolves as fetchPackStream does, once the header and TOC are here. */
function readOn(host: Host, url: string, options: FetchPackOptions): Promise<Pack> {
  const { onSection, onProgress, verify = true, init = {} } = options;
  const { signal, headers, ...rest } = init;
  const id = ++lastId;
  const opened = deferred<Pack>(), finished = deferred<void>();
  let sections: Deferred<Uint8Array>[] = [];
  const released = new Set<number>();
  let names: readonly { readonly name: string }[] = [];
  let ended = false, described = false;
  // What onSection threw: it fails `done` and nothing else, as with fetchPackStream.
  let thrown: { error: unknown } | null = null;

  const end = (): void => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener('abort', given);
    host.jobs.delete(id);
    idleSoon(host);
  };
  const fail = (error: unknown): void => {
    if (ended) return;
    end();
    // Once the TOC is here the pack is handed out, and fails through `done` and its sections.
    if (!described) opened.reject(error);
    finished.reject(error);
    for (const s of sections) s.reject(error);
  };
  const given = (): void => {
    host.worker.postMessage({ zorzaFetch: id, abort: true } satisfies FetchPackRequest);
    fail(signal!.reason);
  };
  const receive = (message: FetchPackMessage | Error): void => {
    if (message instanceof Error) return fail(message);
    try {
      if ('index' in message) {
        if (!released.has(message.index)) sections[message.index].resolve(message.bytes);
        try {
          onSection?.(message.index, message.bytes);
        } catch (error) {
          thrown ??= { error };
        }
      } else if ('loaded' in message) {
        onProgress?.(message.loaded, message.total);
      } else if ('toc' in message) {
        const { header, toc } = message;
        names = toc.sections;
        sections = toc.sections.map(() => deferred<Uint8Array>());
        const load = (i: number): Promise<Uint8Array> =>
          released.has(i) ? Promise.reject(new PackError(`pack: section '${names[i].name}' was released`)) : sections[i].promise;
        const drop = (i: number): void => {
          if (released.has(i)) return;
          released.add(i);
          sections[i] = deferred<Uint8Array>(); // drops the reference to the decoded bytes
        };
        described = true;
        readOptionalFields(toc).then(() => opened.resolve(new Pack(header, toc, load, drop, finished.promise, verify)), (error: unknown) => {
          opened.reject(error);
          fail(error);
        });
      } else if ('error' in message) {
        fail(revive(message.error));
      } else {
        end();
        if (thrown === null) finished.resolve();
        else finished.reject(thrown.error);
      }
    } catch (e) {
      // onProgress threw: the load stops, as fetchPackStream's does.
      host.worker.postMessage({ zorzaFetch: id, abort: true } satisfies FetchPackRequest);
      fail(e);
    }
  };

  clearTimeout(host.idle);
  host.jobs.set(id, receive);
  signal?.addEventListener('abort', given, { once: true });
  try {
    host.worker.postMessage({
      // The worker resolves a relative address against its own file, not the page.
      zorzaFetch: id, url: new URL(url, globalThis.document?.baseURI ?? globalThis.location?.href).href, verify,
      init: { ...rest, ...(headers === undefined ? {} : { headers: [...new Headers(headers)] }) },
    } satisfies FetchPackRequest);
  } catch (e) {
    // What cannot be cloned (a stream as init.body) ends the load here, and the worker may stop.
    fail(e);
  }
  return opened.promise;
}

/**
 * Downloads a pack and opens it as a stream, as fetchPackStream does, but reads it in a module worker: the download,
 * the checksums and the decompression happen there, and every section is moved to this thread, not copied. The page
 * keeps what it must do itself: the TOC arrives parsed, and `content()` runs here. `onSection`, `onProgress`,
 * `verify`, `init.signal`, `done` and the errors are those of fetchPackStream.
 *
 * One worker serves all packs and is stopped two seconds after its last one. A page that cannot start it reads on the
 * calling thread, with one console warning; Node reads there without one.
 * @param url The pack's address, relative to the page.
 * @returns The pack, once its header and TOC have arrived; `pack.done` settles when all of it has.
 * @throws PackError as fetchPackStream does, or when the worker fails while it reads; the signal's reason when the load
 * is given up.
 * @example
 * const pack = await fetchPack('level.bin', { onProgress: (loaded, total) => bar.value = loaded / total });
 * @experimental
 */
export async function fetchPack(url: string | URL, options: FetchPackOptions = {}): Promise<Pack> {
  const signal = options.init?.signal;
  signal?.throwIfAborted();
  let stop: (() => void) | undefined;
  const found = hostFor(options.worker);
  // A worker that is slow to answer its probe must not keep a load that was given up waiting for it.
  const host = signal == null ? await found : await Promise.race([found, new Promise<never>((_, reject) => {
    stop = (): void => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  })]).finally(() => signal.removeEventListener('abort', stop!));
  signal?.throwIfAborted();
  return host === null ? fetchPackStream(String(url), options) : readOn(host, String(url), options);
}

// The worker side of fetchPack (fetch-pack.ts), the package's zorzajs/fetch-pack/worker entry. It reads each pack with
// fetchPackStream and moves what it decodes to the page. A message of null is the page's probe and is answered with
// null; several packs are read at once, told apart by their id.

import { fetchPackStream, type Pack } from './pack-reader.ts';
import type { PackHeader } from './pack-codec.ts';
import type { PackToc } from './pack-toc.ts';

/** What the page sends: a pack to read, or the end of one it gave up. */
export type FetchPackRequest =
  | { id: number; url: string; verify: boolean; init: RequestInit }
  | { id: number; abort: true };

/** What the worker answers: header and TOC first, then sections and progress, then the end or the error. */
export type FetchPackMessage =
  | { id: number; header: PackHeader; toc: PackToc }
  | { id: number; index: number; bytes: Uint8Array }
  | { id: number; loaded: number; total: number }
  | { id: number; done: true }
  | { id: number; error: { name: string; message: string } };

/** The part of a dedicated worker's global scope that serving needs. */
export interface FetchPackScope {
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

/** Answers the messages of fetchPack on `scope`. */
export function serveFetchPack(scope: FetchPackScope): void {
  const running = new Map<number, AbortController>();

  async function read(id: number, url: string, verify: boolean, init: RequestInit): Promise<void> {
    const controller = new AbortController();
    running.set(id, controller);
    // Sections and progress that come before the TOC has been sent wait for it: the page needs the TOC first.
    let sent = false, progress: [number, number] | null = null;
    const early: [number, Uint8Array][] = [], moved = new Set<number>();
    const section = (index: number, bytes: Uint8Array): void => {
      moved.add(index);
      scope.postMessage({ id, index, bytes } satisfies FetchPackMessage, [bytes.buffer as ArrayBuffer]);
    };
    try {
      const pack: Pack = await fetchPackStream(url, {
        init: { ...init, signal: controller.signal },
        verify,
        onSection: (index, bytes) => sent ? section(index, bytes) : early.push([index, bytes]),
        onProgress: (loaded, total) => {
          if (sent) scope.postMessage({ id, loaded, total } satisfies FetchPackMessage);
          else progress = [loaded, total];
        },
      });
      scope.postMessage({ id, header: pack.header, toc: pack.toc } satisfies FetchPackMessage);
      sent = true;
      if (progress !== null) scope.postMessage({ id, loaded: progress[0], total: progress[1] } satisfies FetchPackMessage);
      for (const [index, bytes] of early) section(index, bytes);
      await pack.done;
      // A response without a body is read whole, and then no section arrives on its own.
      for (let i = 0; i < pack.toc.sections.length; i++) if (!moved.has(i)) section(i, (await pack.section(i)).slice());
      scope.postMessage({ id, done: true } satisfies FetchPackMessage);
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      // The page that gave a pack up has settled it already.
      if (!controller.signal.aborted) scope.postMessage({ id, error: { name: error.name, message: error.message } } satisfies FetchPackMessage);
    } finally {
      running.delete(id);
    }
  }

  scope.addEventListener('message', ({ data }) => {
    if (data === null) return scope.postMessage(null);
    const request = data as FetchPackRequest;
    if ('abort' in request) running.get(request.id)?.abort();
    else void read(request.id, request.url, request.verify, request.init);
  });
}

const dedicated = (globalThis as { DedicatedWorkerGlobalScope?: new () => object }).DedicatedWorkerGlobalScope;
if (typeof dedicated === 'function' && globalThis instanceof dedicated) {
  serveFetchPack(globalThis as unknown as FetchPackScope);
}

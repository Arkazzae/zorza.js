// Same-thread pack worker ports for the pool's model test (workers-model.test.ts): each link runs the real servePack, and every message crosses as a
// structured clone with its transfer list (so moved buffers really detach). Deliveries wait in per-link FIFO queues
// (one each way, as a real port keeps order) until the test delivers them, in whatever order across links it likes.
import { PACK_PROTOCOL } from '../../src/pack/protocol.ts';
import { servePack, type PackWorkerScope } from '../../src/pack/worker.ts';
import type { PackWorkerPort } from '../../src/pack/workers.ts';

/** A listener as PackWorkerPort and PackWorkerScope take it; each event is given as the type its listener names. */
type Listener = (event: never) => void;

export type Intercept = (link: Link, message: Record<string, unknown>) => 'deliver' | 'other' | 'drop';

export class Link {
  readonly index: number;
  /** Messages the pool posted, in order (as cloned), with whether they came after the pool let this port go. */
  readonly posted: { type: unknown; afterClose: boolean }[] = [];
  readonly toWorker: unknown[] = [];
  readonly toPool: unknown[] = [];
  readonly #poolListeners = new Map<string, Set<Listener>>();
  readonly #workerListeners = new Set<Listener>();
  /** The pool posted 'close' to this port. */
  closedByPool = false;
  /** The worker side is dead: it takes and sends nothing more. */
  dead = false;
  intercept: Intercept | null = null;
  /** Rewrites what the worker sends: return a replacement, or the message itself. */
  interceptOut: ((link: Link, message: Record<string, unknown>) => unknown) | null = null;
  readonly port: PackWorkerPort;

  constructor(index: number) {
    this.index = index;
    const link = this;
    const port: PackWorkerPort = {
      postMessage(message: unknown, transfer: ArrayBuffer[]): void {
        const clone = structuredClone(message, { transfer });
        const type = (clone as { type?: unknown }).type;
        link.posted.push({ type, afterClose: link.closedByPool });
        if (type === 'close') link.closedByPool = true;
        link.toWorker.push(clone);
      },
      addEventListener(type: string, listener: Listener): void {
        if (!link.#poolListeners.has(type)) link.#poolListeners.set(type, new Set());
        link.#poolListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: Listener): void { link.#poolListeners.get(type)?.delete(listener); },
    };
    this.port = port;
    const scope: PackWorkerScope = {
      postMessage(message: unknown, transfer: ArrayBuffer[]): void {
        if (link.dead) return;
        const clone = structuredClone(message, { transfer }) as Record<string, unknown>;
        link.toPool.push(link.interceptOut?.(link, clone) ?? clone);
      },
      addEventListener(_type: 'message', listener: Listener): void { link.#workerListeners.add(listener); },
      removeEventListener(_type: 'message', listener: Listener): void { link.#workerListeners.delete(listener); },
    };
    servePack(scope);
  }

  /** Puts a reply on the way to the pool as if the worker had sent it. */
  inject(data: unknown): void { this.toPool.push(data); }

  /** Fires an event at the pool's listeners now. */
  fire(type: string, event: unknown): void {
    for (const l of [...this.#poolListeners.get(type) ?? []]) (l as (e: unknown) => void)(type === 'message' ? { data: event } : event);
  }

  get listening(): boolean { return (this.#poolListeners.get('message')?.size ?? 0) > 0; }

  /** Delivers the next message one way. */
  deliver(way: 'toWorker' | 'toPool'): void {
    const data = this[way].shift();
    if (way === 'toPool') {
      this.fire('message', data);
      return;
    }
    if (this.dead) return;
    const m = data as Record<string, unknown>;
    const what = this.intercept?.(this, m) ?? 'deliver';
    if (what === 'drop') return;
    if (what === 'other') {
      this.toPool.push({ zorzaPack: PACK_PROTOCOL, type: 'error', id: m.id, kind: 'other', message: 'injected other' });
      return;
    }
    for (const l of [...this.#workerListeners]) (l as (e: unknown) => void)({ data });
  }

  pending(): ('toWorker' | 'toPool')[] {
    const out: ('toWorker' | 'toPool')[] = [];
    if (this.toWorker.length > 0) out.push('toWorker');
    if (this.toPool.length > 0) out.push('toPool');
    return out;
  }
}

export function links(n: number): Link[] {
  return Array.from({ length: n }, (_, i) => new Link(i));
}

/** Delivers everything, oldest link first, until no message is on the way; microtasks run between deliveries. */
export async function drain(all: readonly Link[], pick: (n: number) => number = () => 0): Promise<void> {
  for (;;) {
    const ways = all.flatMap((l) => l.pending().map((w) => [l, w] as const));
    if (ways.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (all.every((l) => l.pending().length === 0)) return;
      continue;
    }
    const [l, w] = ways[pick(ways.length)];
    l.deliver(w);
    await Promise.resolve();
  }
}

/** mulberry32 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

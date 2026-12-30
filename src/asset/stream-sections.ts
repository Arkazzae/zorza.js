// Both readers expose the same promise per section until the caller releases it.
import { PackError } from './pack-codec.ts';
import type { TocSection } from './pack-toc.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  // A failure nobody waits for is not an unhandled rejection: it reaches the caller through `done` or a section.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export function streamSections(list: readonly TocSection[]) {
  type Slot = Deferred<Uint8Array> & { ready?: boolean };
  const slots: (Slot | undefined)[] = list.map(() => deferred<Uint8Array>());
  const released = (i: number) => new PackError(`pack: section '${list[i].name}' was released`);
  return {
    load: (i: number) => slots[i]?.promise ?? Promise.reject(released(i)),
    drop(i: number) {
      const slot = slots[i];
      if (!slot) return;
      if (!slot.ready) slot.reject(released(i));
      slots[i] = undefined;
    },
    resolve(i: number, bytes: Uint8Array) {
      const slot = slots[i];
      if (!slot) return;
      slot.ready = true;
      slot.resolve(bytes);
    },
    reject: (i: number, error: unknown) => slots[i]?.reject(error),
    fail(error: unknown, from = 0) {
      for (let i = from; i < slots.length; i++) slots[i]?.reject(error);
    },
  };
}

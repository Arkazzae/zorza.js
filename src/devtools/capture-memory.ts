// What a capture allocates goes through the resource ledger (gpu/resources.ts) like everything the engine makes: the
// memory inspector lists it while the capture runs, and it is released when the pixels are read, when the capture
// fails, or when the engine is destroyed while a read is still pending.
import type { Engine } from '../engine.ts';
import { createMemory, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import { override } from './frame-session.ts';

/** The ledger scopes of captures in flight. */
export interface CaptureMemory {
  /** A scope for one capture's objects, a child of `parent` (the engine's scope) when that is known. */
  open(parent: GpuMemory | null): GpuMemory;
  /** Releases the scope and what it still holds. A second call does nothing. */
  close(mem: GpuMemory): void;
  /** Releases every scope still open and stops watching the engine. */
  detach(): void;
}

/** The capture scopes of `engine`, released with it. */
export function captureMemory(engine: Engine): CaptureMemory {
  const open = new Set<GpuMemory>();
  let detached = false;
  const releaseAll = (): void => {
    for (const mem of open) releaseScope(mem);
    open.clear();
  };
  // The engine releases its own scope, not the scopes of captures still pending.
  const off = override(engine, 'destroy', destroy => () => {
    releaseAll();
    destroy();
  });
  return {
    open(parent) {
      const mem = createMemory(parent);
      open.add(mem);
      return mem;
    },
    close(mem) {
      open.delete(mem);
      releaseScope(mem);
      if (detached && open.size === 0) off();
    },
    // Reads in flight keep their scopes, and `destroy` stays wrapped for them, until the last one settles.
    detach() {
      detached = true;
      if (open.size === 0) off();
    },
  };
}

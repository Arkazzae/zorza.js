import type { Environment } from './environments.ts';

export interface EnvironmentLifetime { dispose: (() => void) | null }

/** A released handle retains only this small record, never the engine or its device. */
export function environmentHandle(size: number, lifetime: EnvironmentLifetime): Environment {
  return Object.freeze({
    size,
    get destroyed() { return lifetime.dispose === null; },
    destroy(): void { lifetime.dispose?.(); },
  });
}

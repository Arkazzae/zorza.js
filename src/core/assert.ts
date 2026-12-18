// Load-time validation. Frame-loop code must not call these on hot paths:
// data is validated once when it enters the engine.

import { ERRORS_LINK } from './errors-link.ts';

export class EngineError extends Error {
  constructor(message: string) {
    // ERRORS_LINK is empty here; the production build links a coded message to its row with it (errors-link.ts).
    super(message + ERRORS_LINK);
    this.name = 'EngineError';
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new EngineError(message);
}

export function fail(message: string): never {
  throw new EngineError(message);
}

export function assertFiniteArray(a: ArrayLike<number>, length: number, what: string): void {
  if (!a || a.length < length) fail(`${what}: expected ${length} numbers`);
  for (let i = 0; i < length; i++) if (!Number.isFinite(a[i])) fail(`${what}[${i}] is not finite`);
}

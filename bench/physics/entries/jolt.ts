// Bundle entry: Jolt Physics, single-threaded wasm-compat build (WebAssembly embedded).
import initJolt from 'jolt-physics/wasm-compat';
import { createJoltAdapter } from '../adapters/jolt.ts';
import type { PhysicsAdapter } from '../runner.ts';

export function createAdapter(): PhysicsAdapter {
  return createJoltAdapter(initJolt as never);
}

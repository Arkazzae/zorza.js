// Bundle entry: Havok. HavokPhysics.wasm is served next to this bundle.
import HavokPhysics from '@babylonjs/havok';
import { createHavokAdapter } from '../adapters/havok.ts';
import type { PhysicsAdapter } from '../runner.ts';

export function createAdapter(): PhysicsAdapter {
  return createHavokAdapter(HavokPhysics as never, { locateFile: () => new URL('./HavokPhysics.wasm', import.meta.url).href });
}

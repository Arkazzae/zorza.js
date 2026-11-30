// Bundle entry: Rapier 3D, WebAssembly embedded in the JavaScript (compat build).
import R from '@dimforge/rapier3d-compat';
import { createRapierAdapter } from '../adapters/rapier.ts';
import type { PhysicsAdapter } from '../runner.ts';

export function createAdapter(): PhysicsAdapter {
  return createRapierAdapter(R, 'rapier');
}

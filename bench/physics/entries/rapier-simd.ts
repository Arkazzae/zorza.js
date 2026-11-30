// Bundle entry: Rapier 3D, WebAssembly SIMD build (compat: embedded in the JavaScript).
import R from '@dimforge/rapier3d-simd-compat';
import { createRapierAdapter } from '../adapters/rapier.ts';
import type { PhysicsAdapter } from '../runner.ts';

export function createAdapter(): PhysicsAdapter {
  return createRapierAdapter(R, 'rapier-simd');
}

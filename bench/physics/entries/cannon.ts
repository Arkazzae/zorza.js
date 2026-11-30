// Bundle entry: cannon-es.
import * as C from 'cannon-es';
import { createCannonAdapter } from '../adapters/cannon.ts';
import type { PhysicsAdapter } from '../runner.ts';

export function createAdapter(): PhysicsAdapter {
  return createCannonAdapter(C);
}

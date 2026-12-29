// setHookShared: the values every hook of a scene shares (HookDesc.shared). Their layout, checks and writes are
// material-options.ts SharedValues, which a scene with such a hook has loaded.

import { fail } from '../core/assert.ts';
import type { MaterialSet } from './materials.ts';

/**
 * Writes shared values of `scene`'s hooks by name, into every hook of the scene that declares each. Every draw of the
 * next frame reads them: the canvas, camera views and shadows. Allocation-free, so a frame may call it with one object;
 * a value that did not change uploads nothing. From 0.9.0.
 */
export function setHookShared(scene: { readonly internal: { readonly materials: MaterialSet } }, values: Readonly<Record<string, number | ArrayLike<number>>>): void {
  const set = scene.internal.materials;
  if (set.shared === undefined) fail('setHookShared: no hook of the scene declares shared values');
  set.shared.set(set, values);
}

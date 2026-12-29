// Load-time validation. Frame-loop code must not call these on hot paths:
// data is validated once when it enters the engine.
//
// Also here, so that they are not a file of their own: the shading constants the renderer and src/gi share.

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

// Values the renderer (src/render) and the standalone diffuse GI producer (src/gi) must agree on. src/gi may import
// only src/core, so each lives here once and src/render/material-layout.ts re-exports the BRDF's.

/**
 * Reflectance at normal incidence of the glTF dielectric (ior 1.5). KHR_materials_specular scales it by its
 * colour (materials.ts writes DIELECTRIC_F0 × specular.color). For a different IOR the renderer uses ((ior − 1) / (ior + 1))².
 */
export const DIELECTRIC_F0 = 0.04;

/** Probes in one irradiance grid, for both the producer's solve and the scene receiver's storage. */
export const IRRADIANCE_GRID_MAX_PROBES = 4096;

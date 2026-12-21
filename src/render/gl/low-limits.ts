// A WebGL 2 context that answers less for a limit than the specification promises (renderer.ts PROMISED), loaded by the
// start only then. The start needs less than the promise (forward-units.glsl.ts START_*), so such a context gets an
// engine as long as it covers that, and what it answered goes with the programs (GlPrograms.low): whatever samples more
// than the start is counted against it as it is prepared, a scene's materials, morph targets, hooks and particles in
// gl/unit-fit.ts, its volumes in gl/volume-pass.ts and the temporal antialiasing movers in gl/taa.ts. The answers are
// taken as given: the code asks nothing about why they are low.

import { FRAGMENT_SAMPLERS, START_FRAGMENT_SAMPLERS, START_UNITS, START_VERTEX_SAMPLERS } from '../../../shaders/gl/forward-units.glsl.ts';
import { fail } from '../../core/assert.ts';

/** The texture limits a context below the promise answered. */
export interface LowLimits {
  /** MAX_TEXTURE_IMAGE_UNITS: the samplers one fragment stage may declare. */
  readonly fragment: number;
  /** MAX_VERTEX_TEXTURE_IMAGE_UNITS: the same of a vertex stage. */
  readonly vertex: number;
  /** MAX_COMBINED_TEXTURE_IMAGE_UNITS: the units there are, so every unit's number is below it. */
  readonly combined: number;
  /**
   * The fragment stage is smaller than the promise, so a material of the engine's own may not fit it as it comes and
   * unit-fit.ts takes maps off. From FRAGMENT_SAMPLERS on, materials draw as on any other context.
   */
  readonly tight: boolean;
  /** Why the renderer draws no temporal antialiasing here, for its report, or null when it does. */
  readonly noTaa: string | null;
}

/** The vertex samplers of the plainest temporal antialiasing mover (gl/taa.ts): the tables, and last frame's transforms and joints. */
const MOVER_VERTEX_SAMPLERS = START_VERTEX_SAMPLERS + 2;

/**
 * The limits of a context below the promise, or a failure that names every one the start cannot do with, each with what
 * the context has and what the start needs. `uniformBlock` is the size of the frame's uniform block.
 */
export function lowLimits(gl: WebGL2RenderingContext, uniformBlock: number): LowLimits {
  const needs = [
    ['MAX_TEXTURE_IMAGE_UNITS', START_FRAGMENT_SAMPLERS], ['MAX_VERTEX_TEXTURE_IMAGE_UNITS', START_VERTEX_SAMPLERS],
    ['MAX_COMBINED_TEXTURE_IMAGE_UNITS', START_UNITS], ['MAX_UNIFORM_BLOCK_SIZE', uniformBlock],
  ] as const;
  const have = needs.map(([name]) => gl.getParameter(gl[name]) as number);
  // Negated, as a lost context answers null.
  const short = needs.flatMap(([name, need], k) => (have[k] >= need ? [] : `${name} is ${have[k]} and must be at least ${need}`));
  if (short.length > 0) fail(`WebGL 2 context below what the 3D renderer needs: ${short.join('; ')}`);
  const [fragment, vertex, combined] = have;
  return {
    fragment, vertex, combined, tight: fragment < FRAGMENT_SAMPLERS,
    noTaa: vertex >= MOVER_VERTEX_SAMPLERS ? null
      : `temporal antialiasing needs ${MOVER_VERTEX_SAMPLERS} vertex texture units (MAX_VERTEX_TEXTURE_IMAGE_UNITS), and this WebGL 2 context has ${vertex}; the setting has no effect`,
  };
}

// Cold program store. Building a scene loads the forward and shadow composers in programs.ts.
import { createHookRegistry } from '../hook-core.ts';
import { glVertexLayout } from './vertex.ts';
import type { CountedGl } from '../../gpu/gl.ts';
import type { GlPrograms, GlVariantTable } from './programs.ts';

/** Uniform block binding of the frame uniform. */
export const FRAME_BINDING = 0;
/** The post uniform block's binding point (post-settings.ts PostStruct: the output and bloom passes). */
export const POST_BINDING = 1;

// Per-scene forward modes, independent of the material feature word.
export const GL_VOLUME_GLASS = 1 << 0;
export const GL_VOLUME_FADE = 1 << 1;
export const GL_IRRADIANCE_GRID = 1 << 2;
export const GL_IRRADIANCE_SET = 1 << 3;
/** Probe boxes; bit 4 is GL_CASTERS (programs.ts). */
export const GL_IRRADIANCE_BOXES = 1 << 5;
export const GL_VOLUME_MASK = GL_VOLUME_GLASS | GL_VOLUME_FADE;

export function createGlPrograms(gl: WebGL2RenderingContext, rangeCompressed: boolean, shadows: boolean, parallel = false, volumeDivisor = 2): GlPrograms {
  // A restored context is the same object: the count starts again with its programs.
  (gl as CountedGl).linked = 0;
  return {
    gl, parallel, rangeCompressed, shadows, volumeDivisor, layouts: [glVertexLayout('static'), glVertexLayout('skinned')], forward: new Map(), depth: new Map(), variants: [], customVariants: [],
    glassMip: null, hooks: createHookRegistry(), particles: new Map(), impostorText: null,
  };
}

/** Deletes the programs (not after a context loss: they went with the context). */
export function deleteGlPrograms(p: GlPrograms, lost: boolean): void {
  if (!lost) for (const f of p.forward.values()) p.gl.deleteProgram(f.program);
  if (!lost) for (const d of p.depth.values()) p.gl.deleteProgram(d.program);
  if (!lost && p.glassMip !== null) p.gl.deleteProgram(p.glassMip);
  p.glassMip = null;
  if (!lost) for (const q of p.particles.values()) p.gl.deleteProgram(q.program);
  p.particles.clear();
  p.forward.clear();
  p.depth.clear();
  // Scenes can hold a table after its program store is closed, so the tables are emptied in place. The list by mode is
  // sparse and its indices hold high mode bits: a walk by index (forEach) would step through hundreds of millions of holes.
  for (const table of [p.variants, p.customVariants, ...Object.values(p.byMode ?? [])] as GlVariantTable[]) {
    table.length = 0;
    table.made = undefined;
  }
}

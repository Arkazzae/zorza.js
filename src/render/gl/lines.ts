// The WebGL 2 side of 3D points and lines (lines.ts, shaders/gl/lines.glsl.ts): three programs (segments, round
// points, square points) linked while a scene with SceneOptions.lines loads, and per set its records in a buffer drawn
// through a vertex array (one record per instance, attribute divisor 1), its block (world matrix and size) in a
// uniform buffer bound at LINE_SET_BINDING, and the same handle as the WebGPU side (line-pass.ts LineSet). The draws come in the main pass
// after the opaque and masked surfaces and before the blended ones: opaque sets first, writing depth, then translucent
// ones, which test depth only. The frame block is the renderer's, bound at FRAME_BINDING.
//
// A set may name one of the scene's line hooks (SceneOptions.lineHooks; line-hooks.ts): it then draws with that hook's
// programs (gl/hooks.ts hookLineGlsl), linked with the others while the scene loads, and binds its hook block at
// GL_LINE_HOOK_BINDING besides its own. Sets without a hook draw with the line programs as they did.

import type { GpuMemory, GlOwner } from '../../gpu/resources.ts';
import type { GlLineShape } from '../../../shaders/gl/lines.glsl.ts';
import type { HookDef } from '../hook-core.ts';
import type { LineSet, LineSetOptions } from '../line-pass.ts';
import type { LinesDesc } from '../lines.ts';

// What the renderer holds of a scene's lines. The code behind it (gl/line-draw.ts) loads with the first scene that has
// SceneOptions.lines, and the renderer reaches it through the line renderer's ops.

/** The uniform buffer binding of a set's block (the frame block is at FRAME_BINDING, the post block at 1). */
export const LINE_SET_BINDING = 2;
/**
 * The uniform buffer binding of a hooked set's hook block: past the screen hook's parameters (3) and the particles'
 * blocks (3 and 4), so no other block of the context shares it.
 */
export const GL_LINE_HOOK_BINDING = 5;

/** The programs of one text: each shape, and each taking the scene's fog (a scene with fog), else null. */
export interface GlLinePrograms {
  readonly programs: Readonly<Record<GlLineShape, WebGLProgram>>;
  /** The same shapes taking the scene's fog (a scene with fog), else null: sets with LineSetOptions.fog draw with them. */
  readonly fogged: Readonly<Record<GlLineShape, WebGLProgram>> | null;
}

/** A line hook's programs (gl/hooks.ts hookLineGlsl). */
export interface GlLineHook extends GlLinePrograms {
  readonly def: HookDef;
}

/** Which sets a call draws: every one, or the opaque or the translucent ones alone (a split main pass, line-pass.ts). */
export type GlLinePhase = 'all' | 'opaque' | 'translucent';

/** The line code's entry points (gl/line-draw.ts), carried by each line renderer it makes. */
export interface GlLineOps {
  createGlLineSet(lr: GlLineRenderer, desc: LinesDesc, options?: LineSetOptions, source?: GlBufferRecords): LineSet;
  encodeGlLines(lr: GlLineRenderer, phase?: GlLinePhase, viewMask?: number): number;
  encodeGlTopLines(lr: GlLineRenderer, viewMask: number, skipBlended: boolean): number;
  destroyGlLineRenderer(lr: GlLineRenderer): void;
}

/** Records a set takes from a CPU buffer someone else writes (a compute buffer, gl/compute.ts). */
export interface GlBufferRecords {
  readonly data: Float32Array;
  readonly count: number;
  /** Translucent: blended, writing no depth. */
  readonly blend: boolean;
  /** Set by the set: takes the data again. */
  upload?: () => void;
}

export interface GlLineRenderer extends GlLinePrograms {
  readonly owner: GlOwner;
  readonly mem: GpuMemory;
  /** The scene's line hooks by name (SceneOptions.lineHooks). */
  readonly hooked: ReadonlyMap<string, GlLineHook>;
  readonly sets: GlLineSet[];
  /** The handle the next set gets. */
  nextHandle: number;
  readonly ops: GlLineOps;
}

export interface GlLineSet extends LineSet {
  drawn(viewMask: number): boolean;
  draw(opaquePass: boolean, viewMask: number, top: boolean): number;
}

/** A set of points or lines; in a scene with fog it takes the fog unless LineSetOptions.fog is false (gl/line-draw.ts). */
export function createGlLineSet(lr: GlLineRenderer, desc: LinesDesc, options: LineSetOptions = {}): LineSet {
  return lr.ops.createGlLineSet(lr, desc, options);
}

/** Draws the visible sets of `phase` (gl/line-draw.ts encodeGlLines). Allocation-free. */
export function encodeGlLines(lr: GlLineRenderer, phase: GlLinePhase = 'all', viewMask = 0xffffffff): number {
  return lr.ops.encodeGlLines(lr, phase, viewMask);
}

/** Draws the on-top sets the view admits, over everything (gl/line-draw.ts encodeGlTopLines). Allocation-free. */
export function encodeGlTopLines(lr: GlLineRenderer, viewMask: number, skipBlended: boolean): number {
  return lr.ops.encodeGlTopLines(lr, viewMask, skipBlended);
}

/** Frees every set and the programs (lost: the context is gone, nothing to delete). */
export function destroyGlLineRenderer(lr: GlLineRenderer): void {
  lr.ops.destroyGlLineRenderer(lr);
}

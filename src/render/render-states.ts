// The render states of materials (MaterialDesc.depthBias): pipeline state, not shader text. Each distinct state of a page
// gets an id, carried in bits 19 to 23 of a material's second feature word (state-layout.ts STATE_ID), so the forward
// variants of two states are two pipelines. Ids are never given back: cached pipelines of a released scene carry them.
// Part of the material states family (material-states.ts), loaded with it.
import { fail } from '../core/assert.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';
import { STATE_ID, STATE_ID_SHIFT } from './state-layout.ts';

/** What a state changes of a forward draw. Positive bias draws in front (the depth buffer is reversed). */
export interface RenderState {
  readonly constant: number;
  readonly slope: number;
}

/** The WebGL 2 state of a variant's draws beyond culling and blending (gl/renderer.ts drawList). */
export interface GlDrawState {
  /** The material's state, whose bias gl/taa.ts adds to its movers'; null with alpha to coverage alone. */
  readonly bias: RenderState | null;
  /** Sets the state, or takes it back. */
  set(gl: WebGL2RenderingContext, on: boolean): void;
}

const BIAS_FIELDS = { constant: 1, slope: 1 } satisfies Record<keyof RenderState, 1>;
/** Ids 1 to 31: index id - 1. */
const states: RenderState[] = [];
const ids = new Map<string, number>();
const glStates: (GlDrawState | undefined)[] = [];

/** The state a material asks for, checked; null for the default one. */
export function materialState(m: MaterialDesc, where: string): RenderState | null {
  const bias: unknown = m.depthBias;
  if (bias === undefined) return null;
  if (typeof bias !== 'number' && (typeof bias !== 'object' || bias === null)) fail(`${where}: depthBias must be a number or { constant?, slope? }`);
  if (typeof bias === 'object') for (const key of Object.keys(bias)) if (!(key in BIAS_FIELDS)) fail(`${where}: depthBias.${key} is not a field of it`);
  const { constant = 0, slope = 0 } = typeof bias === 'number' ? { constant: bias } : bias as Partial<RenderState>;
  if (!(Number.isInteger(constant) && Math.abs(constant) <= 1 << 22)) fail(`${where}: depthBias.constant must be a whole number within ±4194304`);
  if (!Number.isFinite(slope)) fail(`${where}: depthBias.slope must be a finite number`);
  return constant === 0 && slope === 0 ? null : { constant, slope };
}

/** The bits of the second feature word for a material's state: 0 for the default one. */
export function stateBits(m: MaterialDesc): number {
  const where = `material (${m.name})`, state = materialState(m, where);
  if (state === null) return 0;
  const key = `${state.constant} ${state.slope}`;
  let id = ids.get(key);
  if (id === undefined) {
    if (states.length === STATE_ID >>> STATE_ID_SHIFT) {
      fail(`${where}: its depthBias would be render state ${states.length + 1} of this page, and ${states.length} is the most; share a value between materials`);
    }
    ids.set(key, id = states.push(state));
  }
  return id << STATE_ID_SHIFT;
}

/** The state of a second feature word, null for the default one. */
export const stateOf = (word2: number): RenderState | null => states[((word2 & STATE_ID) >>> STATE_ID_SHIFT) - 1] ?? null;

/** Every state the page has met, with its bits: what load work precompiles for (taa-frame.ts). */
export const stateWords = (): number[] => states.map((_, i) => (i + 1) << STATE_ID_SHIFT);

/** Applies a word's state to the depth state of a forward pipeline (forward-pipelines.ts compileVariant). */
function pipeline(depth: GPUDepthStencilState, word2: number): void {
  const state = stateOf(word2);
  if (state === null) return;
  depth.depthBias = state.constant;
  depth.depthBiasSlopeScale = state.slope;
}

/** The WebGL 2 state of a word's draws, null where they need none; `coverage`: alpha to coverage too. */
function gl(word2: number, coverage: boolean): GlDrawState | null {
  const state = stateOf(word2);
  if (state === null && !coverage) return null;
  // One function per combination, so that draws of the same state change nothing.
  const key = (word2 & STATE_ID) >>> STATE_ID_SHIFT | (coverage ? 32 : 0);
  return glStates[key] ??= { bias: state, set: (context, on) => {
    if (coverage) context[on ? 'enable' : 'disable'](context.SAMPLE_ALPHA_TO_COVERAGE);
    if (state === null) return;
    context[on ? 'enable' : 'disable'](context.POLYGON_OFFSET_FILL);
    if (on) context.polygonOffset(state.slope, state.constant);
  } };
}

/** What both backends call of the states, through materials.ts `optional`. */
export const RENDER_STATES = { pipeline, gl, of: stateOf, words: stateWords };

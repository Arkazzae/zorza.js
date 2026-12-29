// The render states of materials (MaterialDesc.depthBias, depthTest, depthWrite, and the alphaMode values 'multiply' and
// 'premultiplied'): pipeline state, and for the two modes a line of the blended entry point. Each distinct state of a page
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
  /** False: drawn whatever is already in the depth buffer. */
  readonly test: boolean;
  /** A blended surface writes depth. */
  readonly write: boolean;
  /** 0: as 'blend' or 'additive' draw; 1: alphaMode 'multiply'; 2: 'premultiplied'. */
  readonly mode: number;
}

const MODES: readonly unknown[] = ['multiply', 'premultiplied'];

/** The WebGL 2 state of a variant's draws beyond culling and blending (gl/renderer.ts drawList). */
export interface GlDrawState {
  /** The material's state, whose bias gl/taa.ts adds to its movers'; null with alpha to coverage alone. */
  readonly bias: RenderState | null;
  /** Sets the state, or takes it back. */
  set(gl: WebGL2RenderingContext, on: boolean): void;
}

const BIAS_FIELDS = { constant: 1, slope: 1 } satisfies Record<'constant' | 'slope', 1>;
/** Ids 1 to 31: index id - 1. */
const states: RenderState[] = [];
const ids = new Map<string, number>();
const glStates: (GlDrawState | undefined)[] = [];

/** The state a material asks for, checked; null for the default one. */
export function materialState(m: MaterialDesc, where: string): RenderState | null {
  const test: unknown = m.depthTest, write: unknown = m.depthWrite;
  if (test !== undefined && typeof test !== 'boolean') fail(`${where}: depthTest must be a boolean`);
  if (write !== undefined && typeof write !== 'boolean') fail(`${where}: depthWrite must be a boolean`);
  const mode = MODES.indexOf(m.alphaMode) + 1;
  const blended = mode !== 0 || m.alphaMode === 'blend' || m.alphaMode === 'additive';
  if (!blended && (test === false || write === false)) {
    fail(`${where}: ${test === false ? 'depthTest' : 'depthWrite'}: false needs a blended alphaMode ('blend', 'additive', 'multiply' or 'premultiplied'): what draws after an opaque or mask surface that does not keep to the depth buffer covers it`);
  }
  const bias: unknown = m.depthBias === undefined ? 0 : m.depthBias;
  if (typeof bias !== 'number' && (typeof bias !== 'object' || bias === null)) fail(`${where}: depthBias must be a number or { constant?, slope? }`);
  if (typeof bias === 'object') for (const key of Object.keys(bias)) if (!(key in BIAS_FIELDS)) fail(`${where}: depthBias.${key} is not a field of it`);
  const { constant = 0, slope = 0 } = typeof bias === 'number' ? { constant: bias } : bias as Partial<RenderState>;
  if (!(Number.isInteger(constant) && Math.abs(constant) <= 1 << 22)) fail(`${where}: depthBias.constant must be a whole number within ±4194304`);
  if (!Number.isFinite(slope)) fail(`${where}: depthBias.slope must be a finite number`);
  const state = { constant, slope, test: test !== false, write: blended && write === true, mode };
  return constant === 0 && slope === 0 && state.test && !state.write && mode === 0 ? null : state;
}

/** The bits of the second feature word for a material's state: 0 for the default one. */
export function stateBits(m: MaterialDesc): number {
  const where = `material (${m.name})`, state = materialState(m, where);
  if (state === null) return 0;
  const key = `${state.constant} ${state.slope} ${state.test} ${state.write} ${state.mode}`;
  let id = ids.get(key);
  if (id === undefined) {
    if (states.length === STATE_ID >>> STATE_ID_SHIFT) {
      fail(`${where}: its depthBias, depthTest, depthWrite and alphaMode would be render state ${states.length + 1} of this page, and ${states.length} is the most; share values between materials`);
    }
    ids.set(key, id = states.push(state));
  }
  return id << STATE_ID_SHIFT;
}

/** The state of a second feature word, null for the default one. */
export const stateOf = (word2: number): RenderState | null => states[((word2 & STATE_ID) >>> STATE_ID_SHIFT) - 1] ?? null;

/** The default and every state the page has met, as bits 8 to 12 of a movers kind: what load work compiles for. */
export const stateKinds = (): number[] => [0, ...states.map((_, i) => (i + 1) << 8)];

/** The word a forward text is composed from: without the state's id where the state leaves the text alone. */
const textWord = (word2: number): number => stateOf(word2)?.mode ? word2 : word2 & ~STATE_ID;

/**
 * For the passes that draw moving surfaces again (taa-frame.ts, upscale-reactive.ts): adds the depth bias of a kind's
 * state, in its bits 8 to 12, to theirs, and returns what the pipeline's name takes for it.
 */
function mover(depth: GPUDepthStencilState, kind: number): number | string {
  const state = stateOf(kind << 11);
  if (state !== null) {
    depth.depthBias! += state.constant;
    depth.depthBiasSlopeScale! += state.slope;
  }
  return kind >>> 8 || '';
}

/** Applies a word's state to the depth state and the target of a forward pipeline (forward-pipelines.ts compileVariant). */
function pipeline(depth: GPUDepthStencilState, target: GPUColorTargetState, word2: number): void {
  const state = stateOf(word2);
  if (state === null) return;
  // The multiplier over what is there, its alpha left as it was: dst × (colour × a) + dst × (1 − a).
  if (state.mode === 1) {
    const factors: GPUBlendComponent = { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha' };
    target.blend = { color: factors, alpha: factors };
  }
  depth.depthBias = state.constant;
  depth.depthBiasSlopeScale = state.slope;
  if (!state.test) depth.depthCompare = 'always';
  if (state.write) depth.depthWriteEnabled = true;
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
    // Not DEPTH_TEST off, which would stop the writes a state may ask for.
    if (!state.test) context.depthFunc(on ? context.ALWAYS : context.GEQUAL);
    // Only blended variants write by their state: the default for them, and for what draws after, is not to.
    if (state.write) context.depthMask(on);
    // Back to forward-pipelines.ts PREMULTIPLIED, which every other blended draw uses.
    if (state.mode === 1) context.blendFunc(on ? context.DST_COLOR : context.ONE, context.ONE_MINUS_SRC_ALPHA);
  } };
}

/** What both backends call of the states, through materials.ts `optional`. */
export const RENDER_STATES = { pipeline, gl, mover, of: stateOf, kinds: stateKinds, textWord };

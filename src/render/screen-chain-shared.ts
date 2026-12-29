// What the two backends' screen pass chains share per frame (screen-chain.ts, gl/screen-chain.ts): the scene's
// chain as Scene.screen and water reach it, the sizes of the targets of one view, and whether its history holds.

import type { PlannedPass, ScreenChainPlan, ScreenSlot, ScreenSource } from './screen-chain-plan.ts';
import type { ScreenParamValues } from './screen-hooks.ts';

/**
 * What a pass that reads motion takes from the view's temporal resolve: its frames since a reset (the frame that reset,
 * after a cut or with a new camera, has counted only itself) and the reprojection of the background.
 */
export interface ChainTemporal {
  readonly frames: number;
  /** Last frame's view-projection times this frame's inverse, column-major, both without jitter. */
  readonly reproject: Float32Array;
  /** The view's temporalScale, 0 for a view without one. */
  readonly viewScale: number;
}

/**
 * Whether `pass` works at the view's output size rather than the rendered one: after the output pass always, and after
 * the temporal resolve where that wrote more pixels than the view rendered (a view into a texture at a temporalScale
 * below 1), so that the pass covers the whole picture.
 */
export function atOutputSize(pass: PlannedPass, temporal: ChainTemporal | null): boolean {
  if (pass.stage === 'after-output') return true;
  return pass.stage === 'after-temporal' && temporal !== null && temporal.viewScale > 0 && temporal.viewScale < 1;
}

/** Whether `pass` has nothing to read this frame: it reads motion, and there is none. */
export function lacksMotion(pass: PlannedPass, temporal: ChainTemporal | null): boolean {
  return pass.def.effect?.motion === true && (temporal === null || temporal.frames <= 1);
}

/** A scene's pass chain as the engine's scene and water see it. */
export interface SceneChain {
  readonly plan: ScreenChainPlan;
  /** The parameter values of the pass called `name`, or undefined. */
  values(name: string): ScreenParamValues | undefined;
}

export function chainValues(plan: ScreenChainPlan, name: string): ScreenParamValues | undefined {
  return plan.passes.find((p) => p.name === name)?.values ?? plan.inputs?.values(name);
}

/** Whether `pass` runs in a view: one into a texture runs only those that opted in. */
export function runsIn(pass: PlannedPass, intoTexture: boolean): boolean {
  return !intoTexture || pass.textureViews;
}

/** The texels a relative or fixed target takes of a base of `width` × `height`. */
export function targetSize(slot: { readonly scale: number; readonly size: ScreenSlot['size'] }, width: number, height: number, out: Int32Array, at: number): void {
  if (slot.size !== null) { out[at] = slot.size[0]; out[at + 1] = slot.size[1]; return; }
  out[at] = Math.max(1, Math.ceil(width * slot.scale));
  out[at + 1] = Math.max(1, Math.ceil(height * slot.scale));
}

/** What a view's history depends on besides its size: the frame before, the camera and the cuts. */
export interface HistoryKey {
  frame: number;
  camera: object | null;
  cuts: number;
}

/**
 * Whether the history a view kept holds for this frame: it drew the frame before with the same camera and no cut since.
 * `continuous` says the view's record (taa-math.ts) counts this frame as following its last one across a gap in the
 * frames: a single camera's shot goes on over the frames a view list draws between. Records this frame in `key`.
 */
export function historyHolds(key: HistoryKey, frame: number, camera: object, cuts: number, continuous = false): boolean {
  const holds = key.camera === camera && key.cuts === cuts && (key.frame === frame - 1 || continuous);
  key.frame = frame; key.camera = camera; key.cuts = cuts;
  return holds;
}

/**
 * What one view keeps over cuts, missed frames and view lists (ScreenPassOutput.keep): the two textures of each kept
 * pass, whose turn it is, and which passes have drawn.
 */
export interface KeptView<T> {
  readonly pairs: (readonly T[] | undefined)[];
  readonly written: Uint8Array;
  parity: number;
}

/**
 * The kept textures of a chain's views, by each view's place among the views of a frame that run the chain: canvas
 * views and views into textures counted apart, so adding one kind moves none of the other. They live with the scene.
 */
export class KeptViews<T> {
  private readonly views: KeptView<T>[][] = [[], []];
  private readonly counts = new Int32Array(2);
  private frame = -1;
  private readonly passes: number;

  constructor(passes: number) {
    this.passes = passes;
  }

  /** The store of the next view of `frame`. It allocates the first time a place is taken. */
  next(frame: number, intoTexture: boolean): KeptView<T> {
    if (frame !== this.frame) { this.frame = frame; this.counts.fill(0); }
    const kind = intoTexture ? 1 : 0, list = this.views[kind], at = this.counts[kind]++;
    return list[at] ??= { pairs: [], written: new Uint8Array(this.passes), parity: 0 };
  }
}

/** Whether a source is read as the last frame left it. */
export function isLate(source: ScreenSource): boolean {
  return source.history || source.last === true;
}

// What the two backends' screen pass chains share per frame (screen-chain.ts, gl/screen-chain.ts): the scene's
// chain as Scene.screen reaches it, the sizes of the targets of one view, and whether its history holds.

import { BEFORE_VOLUMES, type PlannedPass, type ScreenChainPlan, type ScreenSlot, type ScreenSource } from './screen-chain-plan.ts';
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

/**
 * Which passes of a chain rest (scene.screen.pass(name).enabled), for all its views, and what the frame still has to
 * make for the others. A resting pass draws nothing and copies nothing.
 */
export class PassRests {
  /** 1 for a resting pass. */
  readonly off: Uint8Array;
  /**
   * Per pass, 1 plus how often it has been put to rest: a picture it drew, or a view's cleared target, holds only for
   * the count it was made at.
   */
  readonly count: Uint32Array;
  /** 1 where a pass's own target is a scratch slot that another pass draws into or copies to. */
  readonly shared: Uint8Array;
  /** Whether a pass after the output pass is awake: else the output pass draws straight to its destination. */
  late = false;
  private depthCanvas = false;
  private depthTexture = false;
  private pictureCanvas = false;
  private pictureTexture = false;
  private readonly plan: ScreenChainPlan;

  constructor(plan: ScreenChainPlan) {
    this.plan = plan;
    const n = plan.passes.length;
    this.off = new Uint8Array(n);
    this.count = new Uint32Array(n).fill(1);
    this.shared = Uint8Array.from(plan.passes, (p, i) => Number(p.slot >= 0
      && plan.passes.some((other, j) => j !== i && (other.slot === p.slot || other.copySlot === p.slot))));
    this.look();
  }

  set(index: number, enabled: boolean): void {
    if (this.off[index] === Number(!enabled)) return;
    this.off[index] = Number(!enabled);
    if (!enabled) this.count[index]++;
    this.look();
  }

  /** Whether the passes that run read depth; effects inside the main pass (plan.inputs) never rest. */
  depth(intoTexture: boolean): boolean {
    if (this.plan.inputs !== undefined) return intoTexture ? this.plan.textureDepth : this.plan.needsDepth;
    return intoTexture ? this.depthTexture : this.depthCanvas;
  }

  /** Whether a pass that runs reads 'beforeVolumes', for which the forward pass keeps its opaque picture. */
  picture(intoTexture: boolean): boolean {
    return intoTexture ? this.pictureTexture : this.pictureCanvas;
  }

  /** Whether a pass that runs in the view reads what pass `index` draws this frame. */
  read(index: number, intoTexture: boolean): boolean {
    const passes = this.plan.passes;
    for (let j = 0; j < passes.length; j++) {
      if (this.off[j] !== 0 || !runsIn(passes[j], intoTexture)) continue;
      const sources = passes[j].sources;
      for (let k = 0; k < sources.length; k++) if (sources[k].pass === index && !isLate(sources[k])) return true;
    }
    return false;
  }

  private look(): void {
    this.late = this.depthCanvas = this.depthTexture = this.pictureCanvas = this.pictureTexture = false;
    for (const [i, p] of this.plan.passes.entries()) {
      if (this.off[i] !== 0) continue;
      const picture = p.sources.some((s) => s.pass === BEFORE_VOLUMES);
      if (p.stage === 'after-output') this.late = true;
      if (p.def.depth) this.depthCanvas = true;
      if (picture) this.pictureCanvas = true;
      if (!p.textureViews) continue;
      if (p.def.depth) this.depthTexture = true;
      if (picture) this.pictureTexture = true;
    }
  }
}

/** A scene's pass chain as the engine's scene sees it. */
export interface SceneChain {
  readonly plan: ScreenChainPlan;
  readonly rests: PassRests;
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
  /** PassRests.count of each pass at its last draw into these, 0 before the first. */
  readonly written: Uint32Array;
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
    return list[at] ??= { pairs: [], written: new Uint32Array(this.passes), parity: 0 };
  }
}

/** Whether a source is read as the last frame left it. */
export function isLate(source: ScreenSource): boolean {
  return source.history || source.last === true;
}

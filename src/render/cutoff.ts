// Size and distance cutoffs (SceneOptions.cutoff), loaded with the first scene that gives them: camera views stop
// drawing what is too small or too far, each with a pair of thresholds so that nothing flickers at the limit. Shadow
// views, picking and everything else still see the whole scene: a hidden object may cast a visible shadow.
//
// Size is the height in output pixels of the view that a bounding sphere projects to, as scene/lod.ts counts it, so
// dynamic resolution and the render scale never change what is drawn. Every instance is judged by its cull sphere and
// every static chunk by the sphere around its box; both hold the geometry, so what is hidden is at least as small and
// as far as the thresholds say. State is per camera. Allocation-free once a camera has drawn.

import { CUTOFF_FADE_EDITS } from '../../shaders/cutoff-fade.wgsl.ts';
import { cutFadeGlsl } from '../../shaders/gl/cutoff-fade.glsl.ts';
import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { FRAME_FLOATS } from './material-layout.ts';
import type { GlPrograms } from './gl/programs.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import type { CONDITIONS } from './forward-frame.ts';
import { TRANSFORM_FLOATS } from './instance-layout.ts';

/** Camera-view cutoffs. Each pair has a gap: what was hidden comes back only past the second number. */
export interface CutoffDesc {
  /** Heights in output pixels: hidden below `hideBelow`, shown again above `showAbove` (greater). */
  readonly size?: { readonly hideBelow: number; readonly showAbove: number };
  /** World units from the camera to the bounding sphere: hidden beyond `hideBeyond`, shown again within `showWithin` (less). */
  readonly distance?: { readonly hideBeyond: number; readonly showWithin: number };
  /**
   * Fade instead of pop: between the two thresholds of a pair a part loses its pixels by an ordered dither, and it is
   * gone at `hideBelow` or `hideBeyond`. The pair then spans the fade, not a hysteresis. Not with SceneOptions.shaders.
   * @default false
   */
  readonly fade?: boolean;
}

type Conditions = typeof CONDITIONS;

/** The frame set bit (forward-frame.ts) of a scene that fades, and its WebGL 2 forward mode bit (gl/programs.ts). */
export const FRAME_CUTOFF_FADE = 1 << 26;
/** The floats of frame.cut: the last vec4 of the frame buffer. */
export const F_CUT = FRAME_FLOATS - 4;

const TOO_SMALL = 1;
const TOO_FAR = 2;

interface ViewState {
  slots: Uint8Array;
  /** The handle each slot's state was made for: a new instance in the slot starts visible. */
  handles: Int32Array;
  chunks: Uint8Array;
}

export class Cutoffs {
  private readonly hideBelow: number;
  private readonly showAbove: number;
  private readonly hideBeyond: number;
  private readonly showWithin: number;
  /** The frame set bit of a scene that fades (forward-frame.ts), 0 without. */
  readonly fade: number;
  /** With fade, the four numbers of frame.cut. */
  readonly cut: Float32Array | null;
  private readonly states = new WeakMap<Camera, ViewState>();
  private camera!: Camera;
  private state!: ViewState;
  /**
   * The size pair as this view's factors of r²: a sphere of radius r at squared distance d2 is too small where
   * d2 > r² · hideFactor and large enough again where d2 < r² · showFactor. Orthographic size does not depend on
   * distance, so 1 stands for d2 there. Infinity without a size pair.
   */
  private hideFactor = Infinity;
  private showFactor = Infinity;
  private ortho = false;
  private out = new Uint8Array(0);

  constructor(desc: CutoffDesc) {
    if (desc === null || typeof desc !== 'object' || (desc.size === undefined && desc.distance === undefined)) {
      fail('createScene: cutoff takes { size?, distance? } with at least one of them');
    }
    const { size, distance } = desc;
    if (size !== undefined && !(Number.isFinite(size.hideBelow) && size.hideBelow > 0 && Number.isFinite(size.showAbove) && size.showAbove > size.hideBelow)) {
      fail(`createScene: cutoff.size needs 0 < hideBelow < showAbove in output pixels, got ${size.hideBelow} and ${size.showAbove}`);
    }
    if (distance !== undefined && !(Number.isFinite(distance.hideBeyond) && Number.isFinite(distance.showWithin) && distance.showWithin > 0 && distance.hideBeyond > distance.showWithin)) {
      fail(`createScene: cutoff.distance needs 0 < showWithin < hideBeyond, got ${distance.showWithin} and ${distance.hideBeyond}`);
    }
    const fade = desc.fade ?? false;
    if (typeof fade !== 'boolean') fail('createScene: cutoff.fade must be true or false');
    this.fade = fade ? FRAME_CUTOFF_FADE : 0;
    // A pair without size or distance leaves its share of the fade at 1.
    this.cut = fade ? Float32Array.of(size?.hideBelow ?? -1, size ? 1 / (size.showAbove - size.hideBelow) : 1,
      distance?.hideBeyond ?? 1e30, distance ? 1 / (distance.hideBeyond - distance.showWithin) : 1) : null;
    this.hideBelow = size?.hideBelow ?? 0;
    // A fading part is drawn down to the threshold where it is gone, and again from there: it has no step to flicker at.
    this.showAbove = fade ? this.hideBelow : size?.showAbove ?? 0;
    this.hideBeyond = distance?.hideBeyond ?? Infinity;
    this.showWithin = fade ? this.hideBeyond : distance?.showWithin ?? Infinity;
  }

  /** The camera view about to be culled, `height` output pixels tall. Allocates only for a camera not seen before. */
  view(camera: Camera, height: number, frame: Float32Array): void {
    if (this.cut !== null) frame.set(this.cut, F_CUT);
    let state = this.states.get(camera);
    if (state === undefined) {
      state = { slots: new Uint8Array(0), handles: new Int32Array(0), chunks: new Uint8Array(0) };
      this.states.set(camera, state);
    }
    this.camera = camera;
    this.state = state;
    if (this.showAbove === 0) return;
    // Per view, not per part: 100,000 parts would take the tangent and two square roots each, which is what the draws
    // saved on WebGL 2 cost again.
    const ortho = camera.projection === 'orthographic';
    this.ortho = ortho;
    // Pixels of height per unit of radius over distance (perspective) or per unit of radius (orthographic).
    const k = ortho ? height * 2 / camera.height : height / Math.tan(camera.fovY * 0.5);
    // Perspective: k·r / √(d2 − r²) < h is d2 > r²·(1 + (k/h)²). A camera inside the sphere never satisfies it.
    this.hideFactor = (ortho ? 0 : 1) + (k / this.hideBelow) ** 2;
    this.showFactor = (ortho ? 0 : 1) + (k / this.showAbove) ** 2;
  }

  /** The state after `was` for a sphere at squared distance d2 with radius r. */
  private next(was: number, d2: number, r: number): number {
    const u = this.ortho ? 1 : d2, r2 = r * r;
    let s = was;
    if (u > r2 * this.hideFactor) s |= TOO_SMALL; else if (u < r2 * this.showFactor) s &= ~TOO_SMALL;
    // √d2 − r beyond or within a distance, squared: the distances are positive.
    const far = this.hideBeyond + r, near = this.showWithin + r;
    if (d2 > far * far) s |= TOO_FAR; else if (d2 < near * near) s &= ~TOO_FAR;
    return s;
  }

  /** `visible` (per slot, 0 or 1) without the instances this view cuts off: a scratch of this object's. */
  instances(set: DynamicSet, visible: Uint8Array): Uint8Array {
    const state = this.state;
    if (state.slots.length < set.capacity) {
      const slots = new Uint8Array(set.capacity), handles = new Int32Array(set.capacity);
      slots.set(state.slots); handles.set(state.handles);
      state.slots = slots; state.handles = handles;
    }
    if (this.out.length < set.capacity) this.out = new Uint8Array(set.capacity);
    const out = this.out, slots = state.slots, handles = state.handles, live = set.handles, tr = set.transforms, cullR = set.cullRadius;
    const p = this.camera.position, ex = p[0], ey = p[1], ez = p[2];
    for (let h = 0, n = set.count; h < n; h++) {
      if (visible[h] === 0) { out[h] = 0; continue; }
      if (handles[h] !== live[h]) { handles[h] = live[h]; slots[h] = 0; }
      const o = h * TRANSFORM_FLOATS, dx = tr[o] - ex, dy = tr[o + 1] - ey, dz = tr[o + 2] - ez;
      const s = this.next(slots[h], dx * dx + dy * dy + dz * dz, Math.abs(cullR[h] * tr[o + 3]));
      slots[h] = s;
      out[h] = s === 0 ? 1 : 0;
    }
    return out;
  }

  /** Removes the chunks this view cuts off from list[0, count), keeping the others' order; returns their count. */
  chunks(boxes: Float32Array, chunkCount: number, list: Int32Array, count: number): number {
    const state = this.state;
    if (state.chunks.length < chunkCount) {
      const chunks = new Uint8Array(chunkCount);
      chunks.set(state.chunks);
      state.chunks = chunks;
    }
    const p = this.camera.position, ex = p[0], ey = p[1], ez = p[2], hidden = state.chunks;
    let n = 0;
    for (let i = 0; i < count; i++) {
      const c = list[i], o = c * 6;
      const sx = boxes[o + 3] - boxes[o], sy = boxes[o + 4] - boxes[o + 1], sz = boxes[o + 5] - boxes[o + 2];
      const dx = (boxes[o] + boxes[o + 3]) * 0.5 - ex, dy = (boxes[o + 1] + boxes[o + 4]) * 0.5 - ey, dz = (boxes[o + 2] + boxes[o + 5]) * 0.5 - ez;
      const s = this.next(hidden[c], dx * dx + dy * dy + dz * dz, 0.5 * Math.sqrt(sx * sx + sy * sy + sz * sz));
      hidden[c] = s;
      if (s === 0) list[n++] = c;
    }
    return n;
  }
}

/**
 * The cutoffs of a scene being loaded, with the fade's shader text where it asks for one. `into` takes the fade: the
 * programs of WebGL 2, or WebGPU's frame set edits (forward-frame.ts CONDITIONS), handed in because an import of that
 * module here would give it a file of its own in every page's start. Both texts are imported with this module: a lazy
 * one each would cost every page an entry in its preload list.
 */
export function createCutoffs(desc: CutoffDesc, shaders: readonly unknown[] | undefined, into: GlPrograms | Conditions): Cutoffs {
  const cutoff = new Cutoffs(desc);
  if (cutoff.fade !== 0) {
    if (shaders !== undefined && shaders.length > 0) fail('createScene: cutoff.fade does not reach the materials of SceneOptions.shaders; leave one of the two out');
    if (!Array.isArray(into)) (into as GlPrograms).cutFade = (texts, bits) => (bits & FRAME_CUTOFF_FADE ? cutFadeGlsl(texts.vertex, texts.fragment) : texts);
    else if (!(into as Conditions).some(c => c[0] === FRAME_CUTOFF_FADE)) {
      for (const [written, replacement, min, max] of CUTOFF_FADE_EDITS) (into as Conditions).push([FRAME_CUTOFF_FADE, written, replacement, min, max]);
    }
  }
  return cutoff;
}

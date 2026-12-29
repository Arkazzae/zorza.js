// Horizon culling of terrain on the CPU: items are taken front to back, and each azimuth around the eye remembers the
// steepest slope under which the ground already passed hides everything (L. Downs, T. Möller and C. Séquin, "Occlusion
// horizons for driving through urban scenery", 2001). The horizon is kept by azimuth and slope, not by screen column, so
// that pitch and roll cannot bend it.
//
// Premise: the ground is a height field, opaque and without holes, and the eye is above it. An occluder is a rectangle of
// it with a height nothing inside lies below: a ray that dips under that height over the rectangle has crossed the
// ground, so whatever it would reach behind is hidden.

/** Metres of one distance bucket. An occluder counts for an item only when it ends a whole bucket before it. */
const BUCKET = 4;

export class Horizon {
  readonly bins: number;
  private readonly occluders: Float32Array;
  private readonly occluderCount: number;
  private readonly buckets: number;
  private readonly horizon: Float64Array;
  private readonly occluderHead: Int32Array;
  private readonly occluderNext: Int32Array;
  private readonly itemHead: Int32Array;
  private itemNext = new Int32Array(0);
  private hiddenFlag = new Uint8Array(0);
  /** Set by span(): the first azimuth bin position, the last, and the nearest and farthest horizontal distance. */
  private readonly s = new Float64Array(4);

  /** `occluders`: min x, min z, max x, max z, height of each rectangle. `reach` bounds the distances told apart. */
  constructor(occluders: Float32Array, reach = 4096, bins = 1024) {
    this.occluders = occluders;
    this.occluderCount = occluders.length / 5;
    if (!Number.isInteger(this.occluderCount)) throw new Error('horizon: occluders need five numbers each');
    this.bins = bins;
    this.buckets = Math.ceil(reach / BUCKET);
    this.horizon = new Float64Array(bins);
    this.occluderHead = new Int32Array(this.buckets);
    this.occluderNext = new Int32Array(this.occluderCount);
    this.itemHead = new Int32Array(this.buckets);
  }

  /** Azimuth span and distances of a footprint seen from (ex, ez); false when the eye stands in or on it. */
  private span(x0: number, z0: number, x1: number, z1: number, ex: number, ez: number): boolean {
    const dx = Math.max(x0 - ex, 0, ex - x1), dz = Math.max(z0 - ez, 0, ez - z1), near = Math.hypot(dx, dz);
    if (!(near > 0.001)) return false;
    // Outside the rectangle it spans less than half a turn, so its corners are within half a turn of its centre.
    const mid = Math.atan2((z0 + z1) / 2 - ez, (x0 + x1) / 2 - ex);
    let lo = 0, hi = 0;
    for (let k = 0; k < 4; k++) {
      let a = Math.atan2((k & 2 ? z1 : z0) - ez, (k & 1 ? x1 : x0) - ex) - mid;
      if (a > Math.PI) a -= 2 * Math.PI; else if (a < -Math.PI) a += 2 * Math.PI;
      if (a < lo) lo = a;
      if (a > hi) hi = a;
    }
    const s = this.s, per = this.bins / (2 * Math.PI);
    s[0] = (mid + lo + 2 * Math.PI) * per; s[1] = (mid + hi + 2 * Math.PI) * per;
    s[2] = near; s[3] = Math.hypot(Math.max(ex - x0, x1 - ex), Math.max(ez - z0, z1 - ez));
    return true;
  }

  private raise(i: number, ex: number, ey: number, ez: number): void {
    const q = this.occluders, o = i * 5;
    if (!this.span(q[o], q[o + 1], q[o + 2], q[o + 3], ex, ez)) return;
    const s = this.s, rise = q[o + 4] - ey;
    // The least slope any azimuth of the rectangle is sure to have under the height somewhere over it.
    const slope = rise / (rise >= 0 ? s[3] : s[2]);
    // Only the bins it covers whole: every ray of such a bin passes over the rectangle.
    const horizon = this.horizon, bins = this.bins;
    for (let b = Math.ceil(s[0]), end = Math.floor(s[1]); b < end; b++) {
      const at = b % bins;
      if (slope > horizon[at]) horizon[at] = slope;
    }
  }

  /**
   * Removes from `list` (the first n indices into `boxes`, six numbers each) the boxes the ground hides from `eye`,
   * keeping the order, and returns how many stay. Allocation-free once it has seen the largest index.
   */
  filter(boxes: ArrayLike<number>, list: Int32Array, n: number, eye: ArrayLike<number>): number {
    let top = 0;
    for (let k = 0; k < n; k++) if (list[k] >= top) top = list[k] + 1;
    if (this.itemNext.length < top) { this.itemNext = new Int32Array(top); this.hiddenFlag = new Uint8Array(top); }
    const ex = eye[0], ey = eye[1], ez = eye[2], last = this.buckets - 1;
    const occluderHead = this.occluderHead, occluderNext = this.occluderNext, itemHead = this.itemHead, itemNext = this.itemNext;
    const hidden = this.hiddenFlag, horizon = this.horizon, bins = this.bins, q = this.occluders, s = this.s;
    occluderHead.fill(-1); itemHead.fill(-1); horizon.fill(-Infinity);
    for (let i = 0; i < this.occluderCount; i++) {
      const o = i * 5;
      const far = Math.hypot(Math.max(ex - q[o], q[o + 2] - ex), Math.max(ez - q[o + 1], q[o + 3] - ez));
      const b = Math.min(last, Math.floor(far / BUCKET));
      occluderNext[i] = occluderHead[b]; occluderHead[b] = i;
    }
    for (let k = 0; k < n; k++) {
      const i = list[k], o = i * 6;
      const dx = Math.max(boxes[o] - ex, 0, ex - boxes[o + 3]), dz = Math.max(boxes[o + 2] - ez, 0, ez - boxes[o + 5]);
      const b = Math.min(last, Math.floor(Math.hypot(dx, dz) / BUCKET));
      itemNext[i] = itemHead[b]; itemHead[b] = i;
      hidden[i] = 0;
    }
    for (let b = 0, done = 0; b <= last; b++) {
      if (itemHead[b] < 0) continue;
      for (; done < b; done++) for (let i = occluderHead[done]; i >= 0; i = occluderNext[i]) this.raise(i, ex, ey, ez);
      for (let i = itemHead[b]; i >= 0; i = itemNext[i]) {
        const o = i * 6;
        if (!this.span(boxes[o], boxes[o + 2], boxes[o + 3], boxes[o + 5], ex, ez)) continue;
        const rise = boxes[o + 4] - ey, slope = rise / (rise >= 0 ? s[2] : s[3]);
        let under = true;
        // Every bin it touches, not only those it covers.
        for (let a = Math.floor(s[0]), end = Math.floor(s[1]); under && a <= end; a++) under = slope < horizon[a % bins];
        if (under) hidden[i] = 1;
      }
    }
    let kept = 0;
    for (let k = 0; k < n; k++) if (hidden[list[k]] === 0) list[kept++] = list[k];
    return kept;
  }
}

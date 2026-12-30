// Which net moves which cloth: the fine one where its folds can be seen, the coarse one further away, none far off. A
// budget of points keeps the time of a step within bounds.
import type { Cloth, Detail } from './cloth.ts';
import type { Net } from './solve.ts';

/** What `look` reads of a camera. The engine's Camera has this shape. */
export interface ClothView {
  readonly position: ArrayLike<number>;
  readonly target: ArrayLike<number>;
  readonly projection: 'perspective' | 'orthographic';
  /** The projection matrix. Entry 5 gives the vertical scale. */
  readonly proj: ArrayLike<number>;
  /** Orthographic: the height of the view in metres. */
  readonly height: number;
  readonly aspect: number;
  /** A camera with a safe area draws off centre; its view is then taken as twice as wide and high. */
  readonly safeArea?: object;
}

/** Maximum work for automatic levels of detail. */
export interface ClothBudget {
  /**
   * Points that may move in one step. A cloth that nothing touches counts half, for it takes half as many small steps.
   * Cloth that a body touches has its fine net first, for its layers come together, and only the fine net keeps them
   * apart. Then every cloth that is large enough in the view gets its coarse net, and what is left makes fine ones, the
   * largest first. The smallest lose theirs first. The largest touched one is fine whatever the budget is.
   */
  points: number;
}

/**
 * The fine net is for cloth whose coarse net has its points further apart in the view than the first share of its height,
 * and cloth stands still where they are closer than the second.
 */
const fineFrom = 0.014, stillFrom = 0.0036;
/** A cloth keeps its level until it is this much further than where it got it, and its place in the budget likewise. */
const keep = 1.2;
/** Cloth out of view counts as this much smaller, and cloth in touch with a body as this much larger. */
const unseen = 0.2, felt = 6;
/** Seconds that a cloth counts as touched after the body has gone. */
const swinging = 1.2;

/** The levels of all cloths of a world. */
export class Levels {
  private order: Cloth[] = [];
  private sizes = new Float64Array(16);
  /** Which of them have their fine net before the budget is shared out. */
  private sure = new Uint8Array(16);

  /** Release the previous ranking when a cloth leaves the world. */
  clear(): void { this.order.length = 0; }

  choose(cloths: readonly Cloth[], views: ClothView | readonly ClothView[], budget: ClothBudget): void {
    const { order } = this;
    if (this.sizes.length < cloths.length) { this.sizes = new Float64Array(cloths.length * 2); this.sure = new Uint8Array(cloths.length * 2); }
    const { sizes } = this;
    let count = 0;
    for (let c = 0; c < cloths.length; c++) {
      const cloth = cloths[c];
      if (!cloth.running) continue;
      // Use the next free slot while checking the views. Returning a fraction per view boxes it on V8.
      let size = 0;
      cloth.seen = false;
      if (Array.isArray(views)) {
        for (let v = 0; v < views.length; v++) {
          measure(views[v], cloth, sizes, count);
          size = Math.max(size, sizes[count]);
        }
      } else {
        measure(views as ClothView, cloth, sizes, count);
        size = sizes[count];
      }
      if (!cloth.auto) continue;
      if (touched(cloth)) size *= felt;
      const rank = cloth.detail === 'fine' ? size * keep : size;
      // The few cloths of a scene are sorted where they stand, and mostly they are in order already.
      let at = count++;
      while (at > 0 && sizes[at - 1] < rank) { order[at] = order[at - 1]; sizes[at] = sizes[at - 1]; at--; }
      order[at] = cloth; sizes[at] = rank;
    }
    let left = budget.points, moving = 0, first = 0;
    for (let n = 0; n < count; n++) {
      const cloth = order[n], needs = pointsOf(cloth, cloth.fine), sure = touched(cloth) && large(cloth, sizes, n) && (first === 0 || needs <= left);
      this.sure[n] = sure ? 1 : 0;
      if (sure) { left -= needs; first = 1; }
    }
    // They are in order: the first that is too small to move, or for which no points are left, ends the row.
    for (; moving < count; moving++) {
      if (this.sure[moving]) continue;
      const cloth = order[moving], least = pointsOf(cloth, cloth.least);
      const size = cloth.detail === 'fine' ? sizes[moving] / keep : sizes[moving];
      if (size <= (cloth.detail === 'still' ? stillFrom * keep : stillFrom) || least > left) break;
      left -= least;
    }
    for (let n = 0; n < count; n++) {
      const cloth = order[n], more = pointsOf(cloth, cloth.fine) - pointsOf(cloth, cloth.least);
      let level: Detail = this.sure[n] ? 'fine' : n < moving ? 'coarse' : 'still';
      if (level === 'coarse' && more <= left && large(cloth, sizes, n)) { level = 'fine'; left -= more; }
      cloth.level(level);
    }
    // Holds on to no cloth that has gone.
    order.length = count;
  }
}

const touched = ({ sinceTouch }: Cloth): boolean => sinceTouch < swinging;

/** Whether a cloth is large enough in the view for its fine net. */
const large = ({ detail }: Cloth, sizes: Float64Array, n: number): boolean =>
  detail === 'fine' ? sizes[n] / keep > fineFrom / keep : sizes[n] > fineFrom;

/** What a net costs of the budget. */
const pointsOf = (cloth: Cloth, { count }: Net): number => (touched(cloth) ? count : count / 2);

/** The distance between two points of a cloth's coarse net as a share of the height of a view. Marks the cloth if the view sees it. */
function measure({ position: p, target: t, projection, proj, height, aspect, safeArea }: ClothView, cloth: Cloth, sizes: Float64Array, at: number): void {
  const { bounds: b, spacing } = cloth;
  const cx = (b[0] + b[3]) / 2 - p[0], cy = (b[1] + b[4]) / 2 - p[1], cz = (b[2] + b[5]) / 2 - p[2];
  const ex = b[3] - b[0], ey = b[4] - b[1], ez = b[5] - b[2], radius = Math.sqrt(ex * ex + ey * ey + ez * ez) / 2;
  const fx = t[0] - p[0], fy = t[1] - p[1], fz = t[2] - p[2], long = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
  const along = (cx * fx + cy * fy + cz * fz) / long, aside = Math.sqrt(Math.max(0, cx * cx + cy * cy + cz * cz - along * along)), wide = Math.sqrt(1 + aspect * aspect) * (safeArea === undefined ? 1 : 2);
  if (projection === 'orthographic') {
    const seen = aside <= height / 2 * wide + radius;
    if (seen) cloth.seen = true;
    sizes[at] = 2 * spacing / height * (seen ? 1 : unseen);
    return;
  }
  // To the nearest place of the box around the cloth: one end of a long curtain may be close by.
  const nx = Math.max(0, Math.abs(cx) - ex / 2), ny = Math.max(0, Math.abs(cy) - ey / 2), nz = Math.max(0, Math.abs(cz) - ez / 2);
  const half = 1 / proj[5], spread = half * wide, seen = (aside - along * spread) / Math.sqrt(1 + spread * spread) <= radius;
  if (seen) cloth.seen = true;
  sizes[at] = spacing / (half * Math.max(0.3, Math.sqrt(nx * nx + ny * ny + nz * nz))) * (seen ? 1 : unseen);
}

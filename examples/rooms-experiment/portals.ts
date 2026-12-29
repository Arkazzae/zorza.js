// Cells and portals on the CPU: rooms are boxes, doorways are convex quads between two of them, and a room is drawn only
// through the part of the screen that a chain of open doorways leaves (D. Luebke and C. Georges, "Portals and mirrors:
// simple, fast evaluation of potentially visible sets", 1995). Each room keeps one screen rectangle, the union of every
// way into it, so the work grows with the doorways and not with the paths through them.
//
// Premise: what lies between two cells is opaque but for the portals, and the cells cover the inside of the building.
// An item that sticks out of the cells' hull, or an eye in no cell, is left to the frustum test alone.

export interface Portal {
  readonly a: number;
  readonly b: number;
  /** Four corners in order around the opening, xyz each. */
  readonly corners: ArrayLike<number>;
  /** A shut door: nothing is seen through it. */
  open: boolean;
}

/** An eye this close to a doorway looks through it with all it has: the doorway's own projection degenerates there. */
const PORTAL_REACH = 0.3;
/** Corners behind this clip-space w are cut off before the division. */
const MIN_W = 1e-3;

export class CellGraph {
  readonly cells: Float32Array;
  readonly count: number;
  readonly portals: readonly Portal[];
  private readonly hull = new Float64Array(6);
  /** Portals of each cell: portalsOf[first[c] .. first[c + 1]). */
  private readonly first: Int32Array;
  private readonly portalsOf: Int32Array;
  /** This view's rectangle of each cell in NDC (min x, min y, max x, max y), and its four side planes. */
  private readonly rect: Float64Array;
  private readonly side: Float64Array;
  private readonly seenFlag: Uint8Array;
  private readonly queued: Uint8Array;
  private readonly queue: Int32Array;
  private readonly poly = new Float64Array(8 * 4);
  private readonly box = new Float64Array(4);
  private itemFirst = new Int32Array(1);
  private itemCells = new Int32Array(0);
  private alone = new Uint8Array(0);
  /** False after a view whose eye was in no cell: every item is then kept. */
  private inside = false;

  /** `cells`: min x, y, z, max x, y, z of each room. */
  constructor(cells: Float32Array, portals: readonly Portal[]) {
    const count = cells.length / 6;
    if (!Number.isInteger(count) || count < 1) throw new Error('portals: cells need six numbers each');
    for (const p of portals) {
      if (!(p.a >= 0 && p.a < count && p.b >= 0 && p.b < count) || p.a === p.b || p.corners.length !== 12) {
        throw new Error('portals: a portal joins two different cells with four corners');
      }
    }
    this.cells = cells; this.count = count; this.portals = portals;
    for (let k = 0; k < 3; k++) {
      let lo = Infinity, hi = -Infinity;
      for (let c = 0; c < count; c++) { lo = Math.min(lo, cells[c * 6 + k]); hi = Math.max(hi, cells[c * 6 + 3 + k]); }
      this.hull[k] = lo; this.hull[k + 3] = hi;
    }
    this.first = new Int32Array(count + 1);
    for (const p of portals) { this.first[p.a + 1]++; this.first[p.b + 1]++; }
    for (let c = 0; c < count; c++) this.first[c + 1] += this.first[c];
    this.portalsOf = new Int32Array(this.first[count]);
    const at = this.first.slice();
    portals.forEach((p, i) => { this.portalsOf[at[p.a]++] = i; this.portalsOf[at[p.b]++] = i; });
    this.rect = new Float64Array(count * 4);
    this.side = new Float64Array(count * 16);
    this.seenFlag = new Uint8Array(count);
    this.queued = new Uint8Array(count);
    this.queue = new Int32Array(count);
  }

  /** Sorts `n` item boxes (six numbers each) into the cells they overlap. */
  setItems(boxes: ArrayLike<number>, n: number): void {
    const first = new Int32Array(n + 1), list: number[] = [], alone = new Uint8Array(n), cells = this.cells;
    for (let i = 0; i < n; i++) {
      const o = i * 6;
      let out = false;
      for (let k = 0; k < 3; k++) out ||= !(boxes[o + k] >= this.hull[k] && boxes[o + 3 + k] <= this.hull[k + 3]);
      for (let c = 0; c < this.count; c++) {
        let overlap = true;
        for (let k = 0; k < 3; k++) overlap &&= boxes[o + k] <= cells[c * 6 + 3 + k] && boxes[o + 3 + k] >= cells[c * 6 + k];
        if (overlap) list.push(c);
      }
      alone[i] = out || list.length === first[i] ? 1 : 0;
      first[i + 1] = list.length;
    }
    this.itemFirst = first; this.itemCells = Int32Array.from(list); this.alone = alone;
  }

  seen(cell: number): boolean {
    return this.seenFlag[cell] === 1;
  }

  /**
   * Finds the cells a camera sees. `m` is its view-projection (column-major, depth reversed or not: only x, y and w are
   * read). A mirror or a portal view starts in the cell behind its glass with the glass's rectangle: `start` and `rect`.
   * `margin` widens every doorway on screen, in NDC, for a jittered projection. Allocation-free.
   */
  view(m: ArrayLike<number>, eye: ArrayLike<number>, margin = 0.005, start = -1, rect: ArrayLike<number> | null = null): boolean {
    this.seenFlag.fill(0);
    let head = 0, size = 0;
    const cells = this.cells;
    for (let c = 0; c < this.count; c++) {
      let here = c === start;
      if (start < 0) {
        here = true;
        for (let k = 0; k < 3; k++) here &&= eye[k] >= cells[c * 6 + k] - 0.1 && eye[k] <= cells[c * 6 + 3 + k] + 0.1;
      }
      if (!here) continue;
      const r = this.rect, o = c * 4;
      r[o] = rect === null ? -1 : rect[0]; r[o + 1] = rect === null ? -1 : rect[1];
      r[o + 2] = rect === null ? 1 : rect[2]; r[o + 3] = rect === null ? 1 : rect[3];
      this.seenFlag[c] = this.queued[c] = 1;
      this.queue[size++] = c;
    }
    this.inside = size > 0;
    while (size > 0) {
      const c = this.queue[head];
      head = (head + 1) % this.count; size--;
      this.queued[c] = 0;
      for (let k = this.first[c]; k < this.first[c + 1]; k++) {
        const p = this.portals[this.portalsOf[k]];
        if (!p.open) continue;
        const to = p.a === c ? p.b : p.a;
        if (!this.through(m, eye, p.corners, c, margin)) continue;
        const b = this.box, r = this.rect, o = to * 4;
        if (this.seenFlag[to] === 1 && b[0] >= r[o] && b[1] >= r[o + 1] && b[2] <= r[o + 2] && b[3] <= r[o + 3]) continue;
        if (this.seenFlag[to] === 1) {
          r[o] = Math.min(r[o], b[0]); r[o + 1] = Math.min(r[o + 1], b[1]);
          r[o + 2] = Math.max(r[o + 2], b[2]); r[o + 3] = Math.max(r[o + 3], b[3]);
        } else {
          r[o] = b[0]; r[o + 1] = b[1]; r[o + 2] = b[2]; r[o + 3] = b[3];
          this.seenFlag[to] = 1;
        }
        if (this.queued[to] === 0) {
          this.queued[to] = 1;
          this.queue[(head + size) % this.count] = to;
          size++;
        }
      }
    }
    for (let c = 0; c < this.count; c++) if (this.seenFlag[c] === 1) this.planes(m, c);
    return this.inside;
  }

  /** The part of cell c's rectangle that the portal covers, into this.box; false when there is none. */
  private through(m: ArrayLike<number>, eye: ArrayLike<number>, q: ArrayLike<number>, c: number, margin: number): boolean {
    const r = this.rect, o = c * 4, out = this.box;
    let near = 0;
    for (let k = 0; k < 3; k++) {
      const lo = Math.min(q[k], q[3 + k], q[6 + k], q[9 + k]), hi = Math.max(q[k], q[3 + k], q[6 + k], q[9 + k]);
      const d = Math.max(lo - eye[k], 0, eye[k] - hi);
      near += d * d;
    }
    if (near <= PORTAL_REACH * PORTAL_REACH) {
      out[0] = r[o]; out[1] = r[o + 1]; out[2] = r[o + 2]; out[3] = r[o + 3];
      return true;
    }
    const poly = this.poly;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < 4; i++) {
      const x = q[i * 3], y = q[i * 3 + 1], z = q[i * 3 + 2];
      poly[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
      poly[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      poly[i * 3 + 2] = m[3] * x + m[7] * y + m[11] * z + m[15];
    }
    // The projected corners in front of the eye, and where an edge crosses w = MIN_W.
    for (let i = 0; i < 4; i++) {
      const a = i * 3, b = ((i + 1) % 4) * 3, wa = poly[a + 2], wb = poly[b + 2];
      if (wa >= MIN_W) {
        const x = poly[a] / wa, y = poly[a + 1] / wa;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      if ((wa >= MIN_W) !== (wb >= MIN_W)) {
        const t = (MIN_W - wa) / (wb - wa);
        const x = (poly[a] + (poly[b] - poly[a]) * t) / MIN_W, y = (poly[a + 1] + (poly[b + 1] - poly[a + 1]) * t) / MIN_W;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
    }
    out[0] = Math.max(r[o], x0 - margin); out[1] = Math.max(r[o + 1], y0 - margin);
    out[2] = Math.min(r[o + 2], x1 + margin); out[3] = Math.min(r[o + 3], y1 + margin);
    return out[0] < out[2] && out[1] < out[3];
  }

  /** The four planes through the eye and the edges of cell c's rectangle: x ≥ x0 w, x ≤ x1 w and the same for y. */
  private planes(m: ArrayLike<number>, c: number): void {
    const r = this.rect, s = this.side, o = c * 4, at = c * 16;
    for (let k = 0; k < 4; k++) {
      const x = m[k * 4], y = m[k * 4 + 1], w = m[k * 4 + 3];
      s[at + k] = x - r[o] * w;
      s[at + 4 + k] = r[o + 2] * w - x;
      s[at + 8 + k] = y - r[o + 1] * w;
      s[at + 12 + k] = r[o + 3] * w - y;
    }
  }

  /** Whether item i (of setItems, at `boxes`) may show in the view of the last view() call. Allocation-free. */
  visible(boxes: ArrayLike<number>, i: number): boolean {
    if (!this.inside || this.alone[i] === 1) return true;
    const o = i * 6, cells = this.cells, s = this.side;
    for (let k = this.itemFirst[i]; k < this.itemFirst[i + 1]; k++) {
      const c = this.itemCells[k];
      if (this.seenFlag[c] === 0) continue;
      // Only the part of the item inside this cell can be seen through this cell's doorways.
      const q = c * 6;
      let out = false;
      for (let p = c * 16; !out && p < c * 16 + 16; p += 4) {
        const a = s[p], b = s[p + 1], cc = s[p + 2];
        const x = a >= 0 ? Math.min(boxes[o + 3], cells[q + 3]) : Math.max(boxes[o], cells[q]);
        const y = b >= 0 ? Math.min(boxes[o + 4], cells[q + 4]) : Math.max(boxes[o + 1], cells[q + 1]);
        const z = cc >= 0 ? Math.min(boxes[o + 5], cells[q + 5]) : Math.max(boxes[o + 2], cells[q + 2]);
        out = a * x + b * y + cc * z + s[p + 3] < 0;
      }
      if (!out) return true;
    }
    return false;
  }

  /**
   * The caster set of a light at `position` reaching `range`: the cells joined to its cells by open doorways within the
   * range. A shadow view needs this set and not the camera's, whose rooms say nothing about what a light reaches.
   */
  reachable(position: ArrayLike<number>, range: number, out: Uint8Array): number {
    out.fill(0);
    const cells = this.cells, queue = this.queue;
    let size = 0;
    for (let c = 0; c < this.count; c++) {
      let here = true;
      for (let k = 0; k < 3; k++) here &&= position[k] >= cells[c * 6 + k] && position[k] <= cells[c * 6 + 3 + k];
      if (here) { out[c] = 1; queue[size++] = c; }
    }
    for (let head = 0; head < size; head++) {
      const c = queue[head];
      for (let k = this.first[c]; k < this.first[c + 1]; k++) {
        const p = this.portals[this.portalsOf[k]], to = p.a === c ? p.b : p.a;
        if (!p.open || out[to] === 1) continue;
        let d = 0;
        for (let a = 0; a < 3; a++) {
          const q = p.corners, lo = Math.min(q[a], q[3 + a], q[6 + a], q[9 + a]), hi = Math.max(q[a], q[3 + a], q[6 + a], q[9 + a]);
          const e = Math.max(lo - position[a], 0, position[a] - hi);
          d += e * e;
        }
        if (d <= range * range) { out[to] = 1; queue[size++] = to; }
      }
    }
    return size;
  }
}

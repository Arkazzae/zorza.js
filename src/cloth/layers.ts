// Cloth against cloth, a net against itself included: points that keep a distance from one another. It is as wide as the
// threads around a point are long, or layers would slip through between the points.
//
// Which points are close is found with a counting sort by the hash of a cell (Teschner and others, "Optimized spatial
// hashing for collision detection of deformable objects", 2003). Friction acts on positions (Macklin, Müller, Chentanez,
// Kim, "Unified particle physics", 2014).
import { Numbers } from './numbers.ts';
import { margin, type Net } from './solve.ts';

/**
 * How fast layers that lie too close move apart, m/s. Every point of a layer has several others before it and their
 * pushes add up. At 1.5 a gust tears a curtain apart. At 0.3 a hem caught under a body stretches before it separates.
 */
const easeOut = 0.6;
/** Layers that were made closer together than their distance may stay so, but for this share of it. */
const asMade = 0.95;
/** Numbers of one entry in the list. */
const entry = 5;
/** The rows of two layers that touch are rarely further apart than this. */
const slant = 2;

/** The points of some nets, sorted by the cell of space that they are in. One for a world. */
export class Grid {
  /** Points that are in it. */
  count = 0;
  /** The first point of every slot of the hash table; a power of two, and one more. */
  start = new Int32Array(1025);
  /** The points sorted by slot: net, point, slot, and place with the distance that it keeps. */
  owner = new Int32Array(0);
  index = new Int32Array(0);
  slot = new Int32Array(0);
  place = new Float64Array(0);
  /** The same in the order in which they came: net and point, slot. */
  private readonly came: { owner: Int32Array; index: Int32Array; slot: Int32Array } = { owner: new Int32Array(0), index: new Int32Array(0), slot: new Int32Array(0) };

  /**
   * Sorts the points of the nets into cells of `size` metres. With `boxes`, one for each net, only those that are less
   * than `gap` metres outside of the box of another net.
   */
  sort(nets: readonly Net[], size: number, boxes: readonly Float64Array[] | null, gap: number): void {
    let most = 0;
    for (let n = 0; n < nets.length; n++) most += nets[n].count;
    if (this.owner.length < most) {
      const wide = most * 2, { came } = this;
      this.owner = new Int32Array(wide); this.index = new Int32Array(wide); this.slot = new Int32Array(wide); this.place = new Float64Array(wide * 4);
      came.owner = new Int32Array(wide); came.index = new Int32Array(wide); came.slot = new Int32Array(wide);
    }
    while (this.start.length <= most * 2) this.start = new Int32Array(this.start.length * 2 - 1);
    const { start, owner, index, slot, place, came } = this, mask = start.length - 2, cell = 1 / size;
    let count = 0;
    start.fill(0);
    for (let n = 0; n < nets.length; n++) {
      const { positions: p, count: points } = nets[n];
      for (let i = 0, o = 0; i < points; i++, o += 3) {
        const x = p[o], y = p[o + 1], z = p[o + 2];
        if (boxes && !beside(boxes, n, x, y, z, gap)) continue;
        const h = slotOf(Math.floor(x * cell), Math.floor(y * cell), Math.floor(z * cell)) & mask;
        start[h]++;
        came.owner[count] = n; came.index[count] = i; came.slot[count++] = h;
      }
    }
    for (let k = 1; k <= mask + 1; k++) start[k] += start[k - 1];
    for (let m = count - 1; m >= 0; m--) {
      const h = came.slot[m], k = --start[h], n = came.owner[m], i = came.index[m], { positions: p, room } = nets[n];
      owner[k] = n; index[k] = i; slot[k] = h;
      place[k * 4] = p[i * 3]; place[k * 4 + 1] = p[i * 3 + 1]; place[k * 4 + 2] = p[i * 3 + 2]; place[k * 4 + 3] = room[i];
    }
    this.count = count;
  }
}

/** Points that may touch: those of one net, or those of several nets that hang close to one another. */
export class Pairs {
  /** Net, point, net, point, and the square of the distance they keep. */
  private readonly list = new Numbers();
  /** The net that the list was made for, if it is for one, and where its points were then. */
  private made: Net | null = null;
  private from = new Float64Array(0);

  get length(): number { return this.list.length / entry; }

  /** Empties the list, to be made anew when it is next asked for. */
  drop(): void { this.list.length = 0; this.made = null; }

  /** Brings the list of the points of one net up to date for a step of `dt` seconds. */
  within(grid: Grid, nets: readonly Net[], dt: number): void {
    const net = nets[0], { positions } = net;
    if (this.made === net && withinMargin(net, this.from, dt)) return;
    if (this.from.length < positions.length) this.from = new Float64Array(positions.length);
    this.from.set(positions);
    this.made = net;
    this.find(grid, nets, null);
  }

  /** Lists the points of different nets that may touch in this step. `boxes` are those around the nets. */
  between(grid: Grid, nets: readonly Net[], boxes: readonly Float64Array[]): void { this.made = null; this.find(grid, nets, boxes); }

  private find(grid: Grid, nets: readonly Net[], boxes: readonly Float64Array[] | null): void {
    const { list } = this;
    list.length = 0;
    if (nets.length === 0) return;
    let widest = nets[0];
    for (let n = 1; n < nets.length; n++) if (nets[n].clearance > widest.clearance) widest = nets[n];
    const size = widest.ranges[0];
    grid.sort(nets, size, boxes, size);
    const { count, start, owner, index, slot, place } = grid, mask = start.length - 2;
    // Each pair once: the points before this one in its own cell, and those of thirteen cells around it. Cells above one
    // another have slots in a row, so that five looks do for all fourteen. No two of them meet in the table, however large
    // it is, and what else has the same slots is too far away.
    for (let k = 0; k < count; k++) {
      const na = owner[k], i = index[k], a = nets[na], x = place[k * 4], y = place[k * 4 + 1], z = place[k * 4 + 2], own = place[k * 4 + 3] + 2 * margin, held = a.weight[i] === 0, w = a.columns, ci = a.column[i], ri = a.row[i], ra = a.home;
      for (let side = 0; side < 5; side++) {
        const same = side === 4, h = (slot[k] + offsets[side]) & mask;
        // Where the row of slots goes over the end of the table, its rest is at the start.
        const over = h + (same ? 1 : 2) - mask;
        for (let part = 0; part < (over > 0 ? 2 : 1); part++) {
          const from = part === 0 ? start[h] : 0, to = same && (part === 1 || over <= 0) ? k : part === 0 ? start[Math.min(mask, h + 2) + 1] : start[over];
          for (let m = from; m < to; m++) {
            const dx = place[m * 4] - x, dy = place[m * 4 + 1] - y, dz = place[m * 4 + 2] - z, far = own + place[m * 4 + 3];
            if (4 * (dx * dx + dy * dy + dz * dz) > far * far) continue;
            const nb = owner[m], j = index[m], b = nets[nb];
            if (held && b.weight[j] === 0) continue;
            if (boxes) { if (na === nb || a.crossed.has(b.id)) continue; } else {
              const dc = ci - a.column[j], dr = ri - a.row[j];
              if (dr * dr <= 1 && (dc * dc <= 1 || (a.wrap && Math.abs(dc) === w - 1))) continue;
            }
            const rb = b.home, hx = rb[j * 3] - ra[i * 3], hy = rb[j * 3 + 1] - ra[i * 3 + 1], hz = rb[j * 3 + 2] - ra[i * 3 + 2], keep = far / 2 - margin;
            const square = Math.min(keep * keep, asMade * asMade * (hx * hx + hy * hy + hz * hz));
            if (square < 1e-6) continue;
            list.room(entry);
            const d = list.data, l = list.length;
            d[l] = na; d[l + 1] = i * 3; d[l + 2] = nb; d[l + 3] = j * 3; d[l + 4] = square;
            list.length += entry;
          }
        }
      }
    }
  }

  /** Moves points that came too close to each other apart after a small step of `h` seconds. */
  push(nets: readonly Net[], friction: number, h: number): void {
    const { data, length } = this.list, slowly = easeOut * h, one = this.made;
    // The list packs array indices together with distances in floating-point storage.
    for (let k = 0; k < length; k += entry) {
      const a = one ?? nets[data[k] | 0], i = data[k + 1] >>> 0, b = one ?? nets[data[k + 2] | 0], j = data[k + 3] >>> 0, keep = data[k + 4], p = a.positions, q = b.positions;
      const dx = q[j] - p[i], dy = q[j + 1] - p[i + 1], dz = q[j + 2] - p[i + 2], d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= keep || d2 < 1e-12) continue;
      const wa = a.weight[(i / 3) | 0], wb = b.weight[(j / 3) | 0], d = Math.sqrt(d2), a0 = a.previous, b0 = b.previous;
      const ox = b0[j] - a0[i], oy = b0[j + 1] - a0[i + 1], oz = b0[j + 2] - a0[i + 2], closing = Math.sqrt(ox * ox + oy * oy + oz * oz) - d, missing = Math.sqrt(keep) - d;
      // However fast the two came together, they stop. What is still missing of the distance is made up for slowly, and
      // that is no speed: layers that are pressed together would throw each other apart.
      const stop = closing > 0 ? Math.min(missing, closing) : 0, ease = Math.min(missing - stop, slowly), deep = stop + ease, inverse = 1 / (d * (wa + wb)), s = deep * inverse, e = ease * inverse;
      // The way that the two slid along each other, of which friction takes back a part.
      let sx = dx - ox, sy = dy - oy, sz = dz - oz;
      const along = (sx * dx + sy * dy + sz * dz) / d2;
      sx -= along * dx; sy -= along * dy; sz -= along * dz;
      const slid = sx * sx + sy * sy + sz * sz, grip = friction * deep, t = (slid <= grip * grip ? 1 : grip / Math.sqrt(slid)) / (wa + wb);
      p[i] -= wa * (s * dx - t * sx); p[i + 1] -= wa * (s * dy - t * sy); p[i + 2] -= wa * (s * dz - t * sz);
      q[j] += wb * (s * dx - t * sx); q[j + 1] += wb * (s * dy - t * sy); q[j + 2] += wb * (s * dz - t * sz);
      a0[i] -= wa * e * dx; a0[i + 1] -= wa * e * dy; a0[i + 2] -= wa * e * dz;
      b0[j] += wb * e * dx; b0[j + 1] += wb * e * dy; b0[j + 2] += wb * e * dz;
    }
  }
}

/** The cell above has the next slot, and those beside it are far enough away to have no slot of theirs in common. */
const slotOf = (x: number, y: number, z: number): number => x * 37 + y + z * 1517;
const offsets = Int32Array.of(slotOf(-1, -1, -1), slotOf(0, -1, -1), slotOf(1, -1, -1), slotOf(-1, -1, 0), -1);

/** Whether a place is less than `gap` metres outside of any box but the one in place n. */
function beside(boxes: readonly Float64Array[], n: number, x: number, y: number, z: number, gap: number): boolean {
  for (let m = 0; m < boxes.length; m++) {
    const b = boxes[m];
    if (m !== n && x > b[0] - gap && y > b[1] - gap && z > b[2] - gap && x < b[3] + gap && y < b[4] + gap && z < b[5] + gap) return true;
  }
  return false;
}

/**
 * Whether the layers can still use the same pairs after another `dt` seconds. What lies close together moves together:
 * a curtain swings by a metre while its layers come closer by a centimetre. So
 * each row counts against its own mean, and against the rows that it may touch.
 */
function withinMargin({ positions: p, velocity: v, columns, rows }: Net, from: Float64Array, dt: number): boolean {
  let most = 0, lean = 0, bx = 0, by = 0, bz = 0;
  for (let r = 0; r < rows; r++) {
    const first = r * columns * 3, last = first + columns * 3;
    let x = 0, y = 0, z = 0;
    for (let o = first; o < last; o += 3) { x += p[o] + v[o] * dt - from[o]; y += p[o + 1] + v[o + 1] * dt - from[o + 1]; z += p[o + 2] + v[o + 2] * dt - from[o + 2]; }
    x /= columns; y /= columns; z /= columns;
    for (let o = first; o < last; o += 3) {
      const ax = p[o] + v[o] * dt - from[o] - x, ay = p[o + 1] + v[o + 1] * dt - from[o + 1] - y, az = p[o + 2] + v[o + 2] * dt - from[o + 2] - z, s = ax * ax + ay * ay + az * az;
      if (s > most) most = s;
    }
    if (r > 0) { const s = (x - bx) * (x - bx) + (y - by) * (y - by) + (z - bz) * (z - bz); if (s > lean) lean = s; }
    bx = x; by = y; bz = z;
  }
  return Math.sqrt(most) + slant * Math.sqrt(lean) <= margin;
}

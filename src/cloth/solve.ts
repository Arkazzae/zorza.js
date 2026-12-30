// Moves the points of one net. Extended position based dynamics (Macklin, Müller, Chentanez, "XPBD", 2016) in small
// steps of one sweep each (Macklin et al., "Small steps in physics simulation", 2019): with one sweep a step nothing has
// to be remembered between sweeps, and every correction is −C / (w₁ + w₂ + α/h²).
//
// - Threads: a distance down, one across and one on the bias of every cell. They give way far more easily when pushed
//   together, where real threads buckle.
// - Bending: a point keeps its height over the line between its neighbours, along its own normal. That is the quadratic
//   bending energy (Bergou, Wardetzky, Harmon, Zorin, Grinspun, "A quadratic bending model for inextensible surfaces",
//   2006) with the curvature the cloth was made with. It is linear, needs no root, and knows on which side a fold lies.
// - Long range attachments to the held points (Kim, Chentanez, Müller, 2012).
// - Air: pressure along the normal of the cloth and a little drag along it, as in Chaos Cloth's wind model (Wilson et al.,
//   "Simulating wind effects on cloth and hair in Disney's Frozen", 2014).
//
// Weights are 0 for a held point and 1 for all others: the masses of the points are equal and stand in the compliances.
// Deterministic: a fixed order, + − × ÷ and square roots. Nothing here allocates once a net exists.
import type { Air } from './air.ts';
import type { Fabric } from './fabric.ts';
import { type ClothShape, findHolds, measureNet, type NetRest, restPoints } from './rest.ts';

/** kg/m³ of air. */
const thin = 1.2;
/** The air is asked at a few places of a net, this many metres apart, and taken in between. */
const airSpacing = 0.28, mostAir = 9;
/** How fast a point comes back that got further from what holds it than the cloth is long, m/s. */
const homeward = 3;
/**
 * The distance between layers as a share of the threads. Two that cross in their middles have their ends 0.71 of a thread
 * apart as long as the cloth is square; where a body drags it, threads lengthen and lean, and the holes between the points
 * widen. Leave 20% for that stretch so folds start separating before the gap closes to a thread length.
 */
const cover = 1.2;
/**
 * The pairs of a net are looked up again before two points of it can have come this much closer to each other, m. A wide
 * margin finds the pairs of one layer too: at 0.05 a gust made lists of 16 000 pairs for a curtain of 1400 points.
 */
export const margin = 0.025;
const emptyRanges = Object.freeze([margin, 2 * margin]);

/**
 * How much time a net takes at once: 0, one small step, for cloth in touch with a body; 1, two of them; 2, four of them, in
 * a step that does for two. A free net with wide cells can take eight at once (3).
 */
export type Pace = 0 | 1 | 2 | 3;

/** Positions, velocities and constraints at one resolution of a sheet. */
export class Net {
  readonly columns: number;
  readonly rows: number;
  readonly wrap: boolean;
  readonly count: number;
  readonly fabric: Fabric;
  /** The shape it was made with, in its own space and where it hangs in the world. */
  readonly rest: Float64Array;
  readonly home: Float64Array;
  readonly made: NetRest;
  /** Shortest thread along a row or column, in metres at rest. */
  readonly shortest: number;
  /** Grid coordinates used by the search for neighbouring points, independent of their order in space. */
  readonly row: Int32Array;
  readonly column: Int32Array;
  /** Number of full rows of pins at the top. */
  private fixedRows = 0;
  readonly positions: Float64Array;
  readonly velocity: Float64Array;
  /** Positions at the start of the last fixed step, for the picture between two steps. */
  readonly stepStart: Float64Array;
  readonly previous: Float64Array;
  readonly normals: Float64Array;
  /** 0 for a held point, 1 for a free one. */
  readonly weight: Float64Array;
  readonly hold: Int32Array;
  readonly reach: Float64Array;
  /** Tells the nets of a world apart. */
  readonly id: number;
  /** The distance that each point keeps from cloth, m: see `keepOff`. */
  readonly room: Float64Array;
  /** The largest of these distances, m. */
  clearance = 0;
  /** Grid cell size and the separation for testing two sheets. Reuse these values across non-inlined calls. */
  ranges: readonly number[] = emptyRanges;
  /** Nets that it passed through as it was made, by their id. It does not keep off those. */
  readonly crossed = new Set<number>();
  /** How strongly each point is drawn to its home, 1/s², if any is. */
  drive: Float64Array | null = null;
  /** Velocity of the air at every point, and at the places where it was asked. */
  private readonly air: Float64Array;
  private readonly asked: Float64Array;
  private readonly askedColumns: number;
  private readonly askedRows: number;
  /** Compliances of the threads and of the folds for each `Pace`: see `setStep`. */
  private readonly soft: readonly Float64Array[] = Array.from({ length: 4 }, () => new Float64Array(6));
  private readonly softFolds: readonly Float64Array[] = Array.from({ length: 4 }, () => new Float64Array(2));

  constructor(shape: ClothShape, fabric: Fabric, id: number) {
    this.id = id;
    this.rest = restPoints(shape);
    this.columns = shape.columns;
    this.rows = shape.rows;
    this.wrap = shape.wrap === true;
    this.fabric = fabric;
    const count = this.count = this.columns * this.rows, list = (size: number): Float64Array => new Float64Array(count * size);
    this.made = measureNet(this.rest, this.columns, this.rows, fabric.crease, this.wrap);
    let shortest = Infinity;
    this.row = new Int32Array(count); this.column = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      const c = this.column[i] = i % this.columns;
      this.row[i] = (i - c) / this.columns;
      if (c !== 0 || this.wrap) shortest = Math.min(shortest, this.made.across[i]);
      if (i >= this.columns) shortest = Math.min(shortest, this.made.down[i]);
    }
    this.shortest = shortest;
    this.home = this.rest.slice();
    this.positions = this.rest.slice();
    this.stepStart = this.rest.slice();
    this.previous = this.rest.slice();
    this.velocity = list(3); this.normals = list(3); this.air = list(3);
    this.room = list(1); this.weight = list(1).fill(1); this.reach = list(1).fill(Infinity); this.hold = new Int32Array(count).fill(-1);
    const { spacingAcross, spacingDown } = this.made, places = (length: number): number => Math.max(2, Math.min(mostAir, Math.round(length / airSpacing) + 1));
    this.askedColumns = places(spacingAcross * (this.columns - 1));
    this.askedRows = places(spacingDown * (this.rows - 1));
    this.asked = new Float64Array((this.askedColumns * this.askedRows + this.askedColumns) * 3);
    this.findNormals();
  }

  /**
   * Sets the distance that points keep from cloth: `clearance` metres, or a share of the longest thread at each point if
   * that is left out.
   */
  keepOff(clearance?: number): void {
    const { room, columns, rows, made: { across, down } } = this;
    let widest = 0;
    for (let r = 0, i = 0; r < rows; r++) for (let c = 0; c < columns; c++, i++) {
      room[i] = clearance ?? cover * Math.max(across[i], down[i], c < columns - 1 ? across[i + 1] : this.wrap ? across[i - c] : 0, r < rows - 1 ? down[i + columns] : 0);
      widest = Math.max(widest, room[i]);
    }
    this.clearance = widest;
    this.ranges = Object.freeze([widest + margin, widest + 2 * margin]);
  }

  /** Puts the cloth where it hangs, at rest and as it was made. */
  reset(): void {
    this.positions.set(this.home); this.stepStart.set(this.home); this.previous.set(this.home);
    this.velocity.fill(0);
    this.findNormals();
  }

  /** Holds all points with a nonzero pin mark. */
  setHeld(held: Uint8Array, slack: number): void {
    let first = this.count;
    for (let i = 0; i < this.count; i++) {
      this.weight[i] = held[i] ? 0 : 1;
      if (!held[i] && i < first) first = i;
    }
    this.fixedRows = Math.floor(first / this.columns);
    findHolds(held, this.made, this.columns, this.rows, this.hold, this.reach, this.wrap);
    for (let i = 0; i < this.count; i++) this.reach[i] *= slack;
  }

  /** Works out the compliances for small steps of `h` seconds and sweeps over the folds every `folds` of them. */
  setStep(h: number, folds: number): void {
    const { fabric: f, made: { spacingAcross: a, spacingDown: d } } = this, mass = (f.density + thin * f.carried) * a * d;
    for (let pace = 0; pace < this.soft.length; pace++) {
      const step = h * (1 << pace), heavy = mass / (step * step), pushed = 0.05 * (f.buckle - 1) / f.buckle, soft = this.soft[pace], softFolds = this.softFolds[pace];
      soft[0] = heavy * d / (f.warp * a); soft[1] = soft[0] * f.buckle + pushed;
      soft[2] = heavy * a / (f.weft * d); soft[3] = soft[2] * f.buckle + pushed;
      soft[4] = heavy / (2 * f.shear);
      soft[5] = homeward * step;
      // Two small steps at a time are still the same number of them between two sweeps, but a step for two is not.
      const long = h * folds * (pace >= 2 ? 2 : 1), slowly = mass / (long * long);
      softFolds[0] = slowly * d * d * d / (4 * f.bend * a);
      softFolds[1] = slowly * a * a * a / (4 * f.bend * d);
    }
  }

  findNormals(): void {
    const { positions: p, normals, columns, rows } = this, line = columns * 3, seam = this.wrap ? line - 3 : 0;
    for (let r = 0, o = 0; r < rows; r++) {
      const up = r > 0 ? line : 0, under = r < rows - 1 ? line : 0;
      for (let c = 0; c < columns; c++, o += 3) {
        const l = c > 0 ? o - 3 : o + seam, h = c < columns - 1 ? o + 3 : o - seam, t = o - up, u = o + under;
        const ax = p[h] - p[l], ay = p[h + 1] - p[l + 1], az = p[h + 2] - p[l + 2], bx = p[u] - p[t], by = p[u + 1] - p[t + 1], bz = p[u + 2] - p[t + 2];
        const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx, nn = nx * nx + ny * ny + nz * nz;
        if (!(nn > 1e-20)) continue;
        const s = 1 / Math.sqrt(nn);
        normals[o] = nx * s; normals[o + 1] = ny * s; normals[o + 2] = nz * s;
      }
    }
  }

  /** Asks the air at a few places and spreads the answers over the points. */
  findAir(air: Air, wind: Float64Array, gust: number, eddies: number, drift: Float64Array): void {
    const { asked, askedColumns: across, askedRows: down, positions: p, columns, rows, air: out } = this, line = across * down * 3;
    for (let r = 0; r < down; r++) {
      const row = Math.round(r * (rows - 1) / (down - 1)) * columns;
      for (let c = 0; c < across; c++) {
        const o = (row + Math.round(c * (columns - 1) / (across - 1))) * 3;
        air.sample(asked, (r * across + c) * 3, p, o, wind, gust, eddies, drift);
      }
    }
    const stepAcross = (across - 1) / (columns - 1), stepDown = (down - 1) / (rows - 1);
    for (let r = 0, o = 0; r < rows; r++) {
      const v = Math.min(down - 1.000001, r * stepDown), above = Math.floor(v), t = v - above, from = above * across * 3;
      for (let k = 0; k < across * 3; k++) asked[line + k] = asked[from + k] + (asked[from + across * 3 + k] - asked[from + k]) * t;
      for (let c = 0; c < columns; c++, o += 3) {
        const u = Math.min(across - 1.000001, c * stepAcross), before = Math.floor(u), s = u - before, a = line + before * 3;
        out[o] = asked[a] + (asked[a + 3] - asked[a]) * s;
        out[o + 1] = asked[a + 1] + (asked[a + 4] - asked[a + 1]) * s;
        out[o + 2] = asked[a + 2] + (asked[a + 5] - asked[a + 2]) * s;
      }
    }
  }

  /** Friction between the threads: neighbours lose a part of their difference in speed. */
  calm(dt: number): void {
    const { velocity: v, weight, columns, rows, fabric: { inner } } = this, line = columns * 3, seam = this.wrap ? line - 3 : 0, q = Math.min(0.5, inner * dt) / 4;
    for (let r = 0, i = 0; r < rows; r++) {
      const up = r > 0 ? line : 0, under = r < rows - 1 ? line : 0;
      for (let c = 0; c < columns; c++, i++) {
        if (weight[i] === 0) continue;
        const o = i * 3, l = c > 0 ? o - 3 : o + seam, h = c < columns - 1 ? o + 3 : o - seam, t = o - up, u = o + under;
        v[o] += q * (v[l] + v[h] + v[t] + v[u] - 4 * v[o]);
        v[o + 1] += q * (v[l + 1] + v[h + 1] + v[t + 1] + v[u + 1] - 4 * v[o + 1]);
        v[o + 2] += q * (v[l + 2] + v[h + 2] + v[t + 2] + v[u + 2] - 4 * v[o + 2]);
      }
    }
  }

  /**
   * The free flight of a small step: weight and air. `h` is its length, `fastest` the speed that no point passes. `on` says
   * that one of the same length went before it: the speed is then the way that is left of that, which saves a `land`.
   */
  fly(h: number, gravity: Float64Array, fastest: number, on: boolean): void {
    const { positions: p, velocity: v, previous, normals: n, air, weight, count, fabric: f } = this, inverse = 1 / h, areal = f.density + thin * f.carried;
    const heavy = h * f.density / areal, gx = gravity[0] * heavy, gy = gravity[1] * heavy, gz = gravity[2] * heavy;
    const press = h * 0.5 * thin * f.drag / areal, skim = Math.min(1, h * 0.5 * thin * f.skim * 4 / areal), keep = 1 / (1 + h * f.damping), most = fastest * fastest;
    for (let i = 0, o = 0; i < count; i++, o += 3) {
      const x = p[o], y = p[o + 1], z = p[o + 2], ux = on ? (x - previous[o]) * inverse : v[o], uy = on ? (y - previous[o + 1]) * inverse : v[o + 1], uz = on ? (z - previous[o + 2]) * inverse : v[o + 2];
      previous[o] = x; previous[o + 1] = y; previous[o + 2] = z;
      if (weight[i] === 0) continue;
      let vx = (ux + gx) * keep, vy = (uy + gy) * keep, vz = (uz + gz) * keep;
      const nx = n[o], ny = n[o + 1], nz = n[o + 2], ax = air[o] - vx, ay = air[o + 1] - vy, az = air[o + 2] - vz;
      const through = ax * nx + ay * ny + az * nz, k = press * Math.abs(through), push = through * (k / (1 + k) - skim);
      vx += push * nx + skim * ax; vy += push * ny + skim * ay; vz += push * nz + skim * az;
      const speed = vx * vx + vy * vy + vz * vz;
      if (speed > most) { const s = fastest / Math.sqrt(speed); vx *= s; vy *= s; vz *= s; }
      p[o] = x + vx * h; p[o + 1] = y + vy * h; p[o + 2] = z + vz * h;
    }
  }

  /** Draws points to where they were made after a flight of `h` seconds: a spring, solved for the end of the step. */
  draw(h: number): void {
    const { positions: p, home, weight, drive, count } = this;
    if (!drive) return;
    for (let i = 0, o = 0; i < count; i++, o += 3) {
      if (drive[i] === 0 || weight[i] === 0) continue;
      const k = drive[i] * h * h, s = k / (1 + k);
      p[o] += (home[o] - p[o]) * s; p[o + 1] += (home[o + 1] - p[o + 1]) * s; p[o + 2] += (home[o + 2] - p[o + 2]) * s;
    }
  }

  /** One sweep over the threads, row by row from the top down, or from the bottom up. */
  pull(pace: Pace, up: boolean): void {
    const { positions: p, weight: w, hold, reach, columns, rows, made } = this, { across, down, left, right } = made, soft = this.soft[pace];
    const warp = soft[0], warpPushed = soft[1], weft = soft[2], weftPushed = soft[3], bias = soft[4], most = soft[5];
    const line = columns * 3;
    for (let n = 0; n < rows; n++) {
      const r = up ? rows - 1 - n : n;
      // Each correction joins this row with itself or the row above. Neither endpoint can move in the pinned rows.
      if (r < this.fixedRows) continue;
      for (let c = 0; c < columns; c++) {
        const i = r * columns + c, o = i * 3, wi = w[i];
        let x = p[o], y = p[o + 1], z = p[o + 2];
        const held = hold[i];
        if (held >= 0 && wi > 0) {
          const h = held * 3, dx = x - p[h], dy = y - p[h + 1], dz = z - p[h + 2], d2 = dx * dx + dy * dy + dz * dz, far = reach[i];
          if (d2 > far * far) {
            // Not faster than a cloth runs: a body in the way would only push it back.
            const d = Math.sqrt(d2), s = Math.max(far, d - most) / d;
            x = p[h] + dx * s; y = p[h + 1] + dy * s; z = p[h + 2] + dz * s;
          }
        }
        if (r > 0) {
          // (d² − l²) / (d² + l²) is the stretch 1 − l/d without a root. It is exact at rest and off by its own square.
          const j = o - line, wj = w[i - columns], l = down[i], dx = p[j] - x, dy = p[j + 1] - y, dz = p[j + 2] - z, d2 = dx * dx + dy * dy + dz * dz, l2 = l * l;
          const s = (d2 - l2) / ((d2 + l2) * (wi + wj + (d2 < l2 ? warpPushed : warp)));
          x += wi * s * dx; y += wi * s * dy; z += wi * s * dz;
          p[j] -= wj * s * dx; p[j + 1] -= wj * s * dy; p[j + 2] -= wj * s * dz;
        }
        if (c > 0) {
          const j = o - 3, wj = w[i - 1], l = across[i], dx = p[j] - x, dy = p[j + 1] - y, dz = p[j + 2] - z, d2 = dx * dx + dy * dy + dz * dz, l2 = l * l;
          const s = (d2 - l2) / ((d2 + l2) * (wi + wj + (d2 < l2 ? weftPushed : weft)));
          x += wi * s * dx; y += wi * s * dy; z += wi * s * dz;
          p[j] -= wj * s * dx; p[j + 1] -= wj * s * dy; p[j + 2] -= wj * s * dz;
        }
        // One diagonal a cell, turned from cell to cell: every second point has the two above it.
        if (r > 0 && (r + c & 1) === 0) {
          if (c > 0) {
            const j = o - line - 3, wj = w[i - columns - 1], l = left[i], dx = p[j] - x, dy = p[j + 1] - y, dz = p[j + 2] - z, d2 = dx * dx + dy * dy + dz * dz, l2 = l * l;
            const s = (d2 - l2) / ((d2 + l2) * (wi + wj + bias));
            x += wi * s * dx; y += wi * s * dy; z += wi * s * dz;
            p[j] -= wj * s * dx; p[j + 1] -= wj * s * dy; p[j + 2] -= wj * s * dz;
          }
          if (c < columns - 1) {
            const j = o - line + 3, wj = w[i - columns + 1], l = right[i], dx = p[j] - x, dy = p[j + 1] - y, dz = p[j + 2] - z, d2 = dx * dx + dy * dy + dz * dz, l2 = l * l;
            const s = (d2 - l2) / ((d2 + l2) * (wi + wj + bias));
            x += wi * s * dx; y += wi * s * dy; z += wi * s * dz;
            p[j] -= wj * s * dx; p[j + 1] -= wj * s * dy; p[j + 2] -= wj * s * dz;
          }
        }
        p[o] = x; p[o + 1] = y; p[o + 2] = z;
      }
    }
    // Keep seam indices out of the sweep over every point. Alternate the closing diagonal by row:
    // on an odd ring a checkerboard would give the last cell two diagonals, then none on the next row.
    if (this.wrap) for (let r = 0; r < rows; r++) {
      const first = r * columns, last = first + columns - 1;
      this.join(first, last, across, soft, 2);
      if (r === 0) continue;
      if (r % 2 === 0) this.join(first, last - columns, left, soft, 4);
      else this.join(last, first - columns, right, soft, 4);
    }
  }

  /** The same distance correction as an interior thread, at the ends of a row. */
  private join(i: number, j: number, lengths: Float64Array, soft: Float64Array, axis: number): void {
    const { positions: p, weight } = this, a = i * 3, b = j * 3, wi = weight[i], wj = weight[j];
    const x = p[b] - p[a], y = p[b + 1] - p[a + 1], z = p[b + 2] - p[a + 2], d2 = x * x + y * y + z * z, l2 = lengths[i] * lengths[i];
    const s = (d2 - l2) / ((d2 + l2) * (wi + wj + soft[axis === 2 && d2 < l2 ? 3 : axis]));
    p[a] += wi * s * x; p[a + 1] += wi * s * y; p[a + 2] += wi * s * z;
    p[b] -= wj * s * x; p[b + 1] -= wj * s * y; p[b + 2] -= wj * s * z;
  }

  /**
   * Gives the threads their length without making speed of it. Where pleats are narrower than its threads, a coarser net
   * can only tell roughly where the points between its own are: some threads came out of it twice as long.
   */
  even(sweeps: number): void {
    const { positions: p, previous, stepStart } = this;
    previous.set(p);
    for (let k = 0; k < sweeps; k++) this.pull(1, k % 2 === 1);
    for (let o = 0; o < p.length; o++) stepStart[o] += p[o] - previous[o];
  }

  /** One sweep over the folds, first down the columns and then along the rows. */
  bend(pace: Pace): void {
    const { columns, rows, made } = this, soft = this.softFolds[pace];
    for (let r = 1; r < rows - 1; r++) this.fold(r * columns, columns, columns, made.downShare, made.downFold, soft, 0);
    for (let r = 0; r < rows; r++) this.fold(r * columns + 1, columns - 2, 1, made.acrossShare, made.acrossFold, soft, 1);
    if (this.wrap) for (let r = 0; r < rows; r++) {
      const first = r * columns;
      this.fold(first, 1, 1 - columns, made.acrossShare, made.acrossFold, soft, 1, 1);
      this.fold(first + columns - 1, 1, 1, made.acrossShare, made.acrossFold, soft, 1, 1 - columns);
    }
  }

  /** The steps to the two neighbours differ only for a fold across the seam. */
  private fold(first: number, many: number, step: number, share: Float64Array, fold: Float64Array, softness: Float64Array, axis: number, next = step): void {
    const { positions: p, normals: n, weight: w } = this, soft = softness[axis];
    for (let i = first; i < first + many; i++) {
      const b = i * 3, a = b - step * 3, c = b + next * 3, wa = w[i - step], wb = w[i], wc = w[i + next], t = share[i], u = 1 - t, high = fold[i];
      const s = 1 / (wa * u * u + wc * t * t + wb + soft);
      const x = (p[a] * u + p[c] * t - p[b] - high * n[b]) * s, y = (p[a + 1] * u + p[c + 1] * t - p[b + 1] - high * n[b + 1]) * s, z = (p[a + 2] * u + p[c + 2] * t - p[b + 2] - high * n[b + 2]) * s;
      const ga = wa * u, gc = wc * t;
      p[a] -= ga * x; p[a + 1] -= ga * y; p[a + 2] -= ga * z;
      p[b] += wb * x; p[b + 1] += wb * y; p[b + 2] += wb * z;
      p[c] -= gc * x; p[c + 1] -= gc * y; p[c + 2] -= gc * z;
    }
  }

  /** The speed that the last small step of `h` seconds has left. */
  land(h: number): void {
    const { positions: p, previous, velocity: v } = this, inverse = 1 / h;
    for (let o = 0; o < p.length; o++) v[o] = (p[o] - previous[o]) * inverse;
  }
}

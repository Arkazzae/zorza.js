// Back-to-front order by view depth: a stable counting sort over depths quantised to 16 bits between the nearest and
// farthest splat of the frame. The key is dot(forward, centre), which differs from the view depth by a constant, so
// moving the camera leaves the order as it is and only turning it makes it stale.

const BUCKETS = 65536;

/** Degrees the view direction may turn before the order is sorted again. */
export const RESORT_DEGREES = 1;

export class DepthSorter {
  readonly #keys: Uint16Array;
  readonly #depths: Float32Array;
  readonly #counts = new Uint32Array(BUCKETS);
  readonly count: number;

  constructor(count: number) {
    this.count = count;
    this.#keys = new Uint16Array(count);
    this.#depths = new Float32Array(count);
  }

  /** Bytes of the sorter's own arrays. */
  get bytes(): number {
    return this.#keys.byteLength + this.#depths.byteLength + this.#counts.byteLength;
  }

  /** Writes into `out` the splat indices, farthest along (fx, fy, fz) first. Allocates nothing. */
  sort(positions: Float32Array, fx: number, fy: number, fz: number, out: Uint32Array): void {
    const n = this.count, keys = this.#keys, depths = this.#depths, counts = this.#counts;
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < n; i++) {
      const d = fx * positions[i * 3] + fy * positions[i * 3 + 1] + fz * positions[i * 3 + 2];
      depths[i] = d;
      if (d < min) min = d;
      if (d > max) max = d;
    }
    const scale = max > min ? (BUCKETS - 1) / (max - min) : 0;
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const key = ((max - depths[i]) * scale) | 0;
      keys[i] = key;
      counts[key]++;
    }
    let start = 0;
    for (let k = 0; k < BUCKETS; k++) {
      const c = counts[k];
      counts[k] = start;
      start += c;
    }
    for (let i = 0; i < n; i++) out[counts[keys[i]]++] = i;
  }
}

/** Whether the order sorted along `sorted` is too old for `forward` (both unit vectors). */
export function needsSort(sorted: ArrayLike<number>, forward: ArrayLike<number>, degrees = RESORT_DEGREES): boolean {
  const cos = sorted[0] * forward[0] + sorted[1] * forward[1] + sorted[2] * forward[2];
  // A zero `sorted` (nothing sorted yet) gives cos 0.
  return cos < Math.cos(degrees * Math.PI / 180);
}

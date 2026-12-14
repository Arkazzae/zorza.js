import { fail } from '../core/assert.ts';
import type { DiffuseGiGrid, DynamicDiffuseGiUpdate } from './types.ts';

// Relative overshoot of a shadow segment's exit from the scene box: far above the few ulps of its rounding.
const OVERSHOOT = 2 ** -20;

/**
 * The old solve bounds the paths whose answers could change. If a primary hit changes, either the
 * previous mesh left its old hit or a new one entered the segment to that hit (or the full miss).
 * A shadow ray must cover the entire segment to its light even when the previous trace was blocked.
 * Light changes only affect diffuse bounce points. Keep those bounds separate from path bounds.
 *
 * Only a mesh can block a shadow ray, so a shadow segment is recorded up to where it leaves the scene box: the box
 * around every pose any mesh has held. A directional light's segment is infinite and would otherwise reach out of
 * the scene on every axis it moves along. The rest of the segment lies beyond one face of the scene box, recorded
 * per probe. The box only grows, when a mesh is placed outside it, and growing a face re-queues every probe with a
 * segment cut at that face. So the part of a valid probe's segment past the cut stays outside every mesh's box.
 */
export class ProbeSchedule {
  readonly #grid: DiffuseGiGrid;
  readonly #dark: boolean;
  readonly #paths: Float64Array;
  readonly #surfaces: Float64Array;
  /** Per probe, bit f set when a shadow segment was cut at face f of the scene box (f = axis, + 3 for the maximum). */
  readonly #cut: Uint8Array;
  readonly #scene = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  /** Per probe, 1 when a primary ray left the scene, so the solve depends on the sky. */
  readonly #open: Uint8Array;
  /** Per probe, two words with bit m set when a primary ray hit the emitting side of mesh m. */
  readonly #emitters: Uint32Array;
  readonly #dirty: Uint8Array;
  readonly #changed: Uint8Array;
  /** Per probe, bit k − 1 set while bounce generation k must be gathered again; the count per generation. */
  readonly #generations: Uint8Array;
  readonly #queued: Int32Array;
  readonly #bounces: number;
  #gatherCursor = 0;
  readonly #box = new Float64Array(6);
  readonly #result: { -readonly [K in keyof DynamicDiffuseGiUpdate]: DynamicDiffuseGiUpdate[K] };
  #offset = 0;
  #probe = 0;
  #cursor = 0;
  pending: number;

  constructor(grid: DiffuseGiGrid, stale: 'keep' | 'dark', bounces = 0) {
    if (stale !== 'keep' && stale !== 'dark') fail('GI stale probe policy must be keep or dark');
    const probes = grid.irradiance.length / 18;
    this.#grid = grid;
    this.#dark = stale === 'dark';
    this.#paths = new Float64Array(probes * 6);
    this.#surfaces = new Float64Array(probes * 6);
    this.#cut = new Uint8Array(probes);
    this.#open = new Uint8Array(probes);
    this.#emitters = new Uint32Array(probes * 2);
    this.#dirty = new Uint8Array(probes).fill(1);
    this.#changed = new Uint8Array(probes);
    this.#bounces = bounces;
    this.#generations = new Uint8Array(bounces ? probes : 0);
    this.#queued = new Int32Array(bounces + 1);
    this.pending = probes;
    const capacity = Math.ceil(probes / 2);
    this.#result = { count: 0, changed: 0, complete: false, rays: 0, rangeCount: 0,
      starts: new Uint16Array(capacity), counts: new Uint16Array(capacity) };
  }

  valid(probe: number): boolean {
    if (!Number.isInteger(probe) || probe < 0 || probe >= this.#dirty.length) fail('GI probe index is outside the grid');
    return this.#dirty[probe] === 0;
  }

  begin(probe: number, ray: Float64Array): void {
    const o = this.#offset = probe * 6;
    this.#probe = probe;
    this.#cut[probe] = this.#open[probe] = 0;
    this.#emitters[probe * 2] = this.#emitters[probe * 2 + 1] = 0;
    for (let a = 0; a < 3; a++) {
      this.#paths[o + a] = this.#paths[o + a + 3] = ray[a];
      this.#surfaces[o + a] = Infinity;
      this.#surfaces[o + a + 3] = -Infinity;
    }
  }

  // The trace uses unboxed arrays throughout, including the shadow origins and normalized primary distances.
  segment(ray: Float64Array, sample?: Float64Array): void {
    let length = sample ? sample[3] * ray[6] : ray[6];
    if (!sample) {
      // A shadow segment leaves the scene box through the far face it reaches first. An origin already past that
      // face, as one lifted off the top of the scene, leaves at once. Overshoot far beyond the rounding of the exit.
      const scene = this.#scene;
      let exit = Infinity, face = 0;
      for (let a = 0; a < 3; a++) {
        const d = ray[3 + a];
        if (d === 0) continue;
        const far = d > 0 ? a + 3 : a, t = (scene[far] - ray[a]) / d;
        if (t < exit) { exit = t; face = far; }
      }
      exit = exit > 0 ? exit + exit * OVERSHOOT : 0;
      if (exit < length) {
        length = exit;
        this.#cut[this.#probe] |= 1 << face;
      }
    }
    const b = this.#paths;
    for (let a = 0; a < 3; a++) {
      const o = this.#offset + a;
      const start = ray[a], d = ray[3 + a];
      // A zero direction component stays constant.
      const end = d === 0 ? start : start + d * length;
      b[o] = Math.min(b[o], start, end);
      b[o + 3] = Math.max(b[o + 3], start, end);
    }
  }

  /** The current probe's ray left the scene. */
  miss(): void {
    this.#open[this.#probe] = 1;
  }

  /** The current probe's ray hit a side of mesh m that emits and reflects. */
  hit(mesh: number): void {
    this.#emitters[this.#probe * 2 + (mesh >> 5)] |= 1 << (mesh & 31);
  }

  /** Mesh m's emission changed: only probes with a ray that hit it saw it. */
  emission(mesh: number): void {
    const word = mesh >> 5, bit = 1 << (mesh & 31);
    for (let p = 0; p < this.#dirty.length; p++) if (!this.#dirty[p] && (this.#emitters[p * 2 + word] & bit) !== 0) this.#mark(p);
  }

  /** The sky changed: only probes with a ray that left the scene saw it. */
  sky(): void {
    for (let p = 0; p < this.#dirty.length; p++) if (!this.#dirty[p] && this.#open[p]) this.#mark(p);
  }

  surface(position: Float64Array): void {
    for (let a = 0; a < 3; a++) {
      const o = this.#offset + a;
      this.#surfaces[o] = Math.min(this.#surfaces[o], position[a]);
      this.#surfaces[o + 3] = Math.max(this.#surfaces[o + 3], position[a]);
    }
  }

  mesh(local: Float64Array, poses: Float64Array, slot: number): void {
    // Transform the root box with the same rigid pose as the ray traversal. Include round-off in
    // both the inverse transform and reconstruction of the endpoint, even for grazing contacts.
    const box = this.#box;
    for (let a = 0; a < 3; a++) {
      let lo = poses[slot + a], hi = lo, magnitude = Math.abs(lo);
      for (let k = 0; k < 3; k++) {
        const r = poses[slot + 3 + 3 * a + k];
        const p = r * local[k], q = r * local[k + 3];
        lo += Math.min(p, q); hi += Math.max(p, q);
        magnitude += Math.max(Math.abs(local[k]), Math.abs(local[k + 3]));
      }
      const pad = 1e-12 * Math.max(1, magnitude, this.#grid.maxRayDistance);
      box[a] = lo - pad;
      box[a + 3] = hi + pad;
    }
    // Grow the scene box around the pose. The first call per mesh seeds it while every probe is still pending.
    const scene = this.#scene;
    let grown = 0;
    for (let a = 0; a < 3; a++) {
      if (box[a] < scene[a]) { scene[a] = box[a]; grown |= 1 << a; }
      if (box[a + 3] > scene[a + 3]) { scene[a + 3] = box[a + 3]; grown |= 1 << (a + 3); }
    }
    if (grown !== 0) {
      for (let p = 0; p < this.#dirty.length; p++) if (!this.#dirty[p] && (this.#cut[p] & grown) !== 0) this.#mark(p);
    }
    this.#invalidate(this.#paths);
  }

  /** Takes the light record rather than its range: a double argument is boxed by a call V8 does not inline. */
  light(light: { readonly vector: readonly number[]; readonly range: number; readonly intensity: number }): void {
    if (!(light.intensity > 0)) return;
    for (let a = 0; a < 3; a++) {
      this.#box[a] = light.vector[a] - light.range;
      this.#box[a + 3] = light.vector[a] + light.range;
    }
    this.#invalidate(this.#surfaces);
  }

  #invalidate(bounds: Float64Array): void {
    const b = this.#box;
    for (let p = 0, o = 0; p < this.#dirty.length; p++, o += 6) {
      if (this.#dirty[p] || bounds[o] > bounds[o + 3]) continue;
      if (bounds[o] > b[3] || bounds[o + 3] < b[0] || bounds[o + 1] > b[4] ||
          bounds[o + 4] < b[1] || bounds[o + 2] > b[5] || bounds[o + 5] < b[2]) continue;
      this.#mark(p);
    }
  }

  #mark(p: number): void {
    this.#dirty[p] = 1;
    this.pending++;
    if (this.#dark) {
      this.#grid.irradiance.fill(0, p * 18, p * 18 + 18);
      this.#changed[p] = 1;
    }
  }

  /** Gathers still owed, one per probe and generation. */
  get gathers(): number {
    return this.#queued[0];
  }

  /**
   * A probe's direct layer was solved. Its own generations all depend on it. Its neighbours' gathers read its first
   * source, and at every generation its distance moments.
   */
  solved(probe: number, source: boolean, visibility: boolean): void {
    const all = (1 << this.#bounces) - 1;
    this.#flag(probe, all);
    if (visibility) this.propagate(probe, all);
    else if (source) this.propagate(probe, 1);
  }

  /**
   * Probe q's source for the given generations changed. A gather reads the eight probes around each bounce point, so
   * re-queue every clean probe whose bounce points lie within one cell of q, with a margin for the gather's offset.
   */
  propagate(q: number, generations: number): void {
    const grid = this.#grid, size = grid.size, box = this.#box;
    for (let a = 0, rest = q; a < 3; a++) {
      const index = rest % size[a];
      rest = (rest - index) / size[a];
      const lo = grid.bounds.min[a], spacing = (grid.bounds.max[a] - lo) / (size[a] - 1), at = lo + index * spacing;
      box[a] = at - spacing * 1.01;
      box[a + 3] = at + spacing * 1.01;
    }
    const s = this.#surfaces;
    for (let p = 0, o = 0; p < this.#dirty.length; p++, o += 6) {
      if (this.#dirty[p] || s[o] > s[o + 3]) continue;
      if (s[o] > box[3] || s[o + 3] < box[0] || s[o + 1] > box[4] || s[o + 4] < box[1] || s[o + 2] > box[5] || s[o + 5] < box[2]) continue;
      this.#flag(p, generations);
    }
  }

  /** The gather of the last generation changed the published value. */
  touched(probe: number): void {
    this.#changed[probe] = 1;
  }

  #flag(probe: number, generations: number): void {
    const added = generations & ~this.#generations[probe];
    if (added === 0) return;
    this.#generations[probe] |= added;
    for (let k = 1; k <= this.#bounces; k++) {
      if ((added >> (k - 1)) & 1) { this.#queued[k]++; this.#queued[0]++; }
    }
  }

  /**
   * Spends what the direct solves left of the budget on gathers, the lowest generation first, once no direct solve is
   * pending: a generation reads the sources of the one before, so it waits for them.
   */
  regather(budget: number, gather: (probe: number, generation: number) => void): void {
    const n = this.#generations.length, queued = this.#queued;
    let done = 0;
    while (this.#result.count + done < budget && this.pending === 0 && queued[0] > 0) {
      let k = 1;
      while (queued[k] === 0) k++;
      const bit = 1 << (k - 1);
      while (!(this.#generations[this.#gatherCursor] & bit)) this.#gatherCursor = (this.#gatherCursor + 1) % n;
      const p = this.#gatherCursor;
      this.#generations[p] &= ~bit;
      queued[k]--; queued[0]--;
      gather(p, k);
      done++;
    }
    this.#result.count += done;
  }

  solve(budget: number, solve: (probe: number) => void): void {
    const n = this.#dirty.length, count = Math.min(budget, this.pending);
    for (let i = 0; i < count; i++) {
      while (!this.#dirty[this.#cursor]) this.#cursor = (this.#cursor + 1) % n;
      const p = this.#cursor;
      solve(p);
      this.#dirty[p] = 0;
      this.#changed[p] = 1;
      this.#cursor = (p + 1) % n;
    }
    this.pending -= count;
    this.#result.count = count;
  }

  publish(rays: number, count = this.#result.count): DynamicDiffuseGiUpdate {
    const r = this.#result;
    r.count = count;
    r.rays = rays;
    r.complete = this.pending === 0 && this.#queued[0] === 0;
    r.changed = r.rangeCount = 0;
    for (let p = 0; p < this.#changed.length;) {
      if (!this.#changed[p]) { p++; continue; }
      const start = p;
      do { this.#changed[p++] = 0; } while (p < this.#changed.length && this.#changed[p]);
      r.starts[r.rangeCount] = start;
      r.counts[r.rangeCount++] = p - start;
      r.changed += p - start;
    }
    return r;
  }

  baked(): void {
    this.#cursor = this.pending = this.#gatherCursor = 0;
    this.#generations.fill(0);
    this.#queued.fill(0);
    this.#dirty.fill(0);
    this.#changed.fill(0);
  }

  // A solver that runs elsewhere (gi/pool.ts and gi/worker.ts) moves a solve's records between two schedules and
  // finishes probes outside solve().

  /**
   * Copies what the last solve of a probe recorded, RECORD_WORDS numbers from `offset`: its path box, its surface
   * box, its cut faces, whether a ray left the scene, and its two emitter words.
   */
  save(probe: number, out: Float64Array, offset: number): void {
    const o = probe * 6;
    for (let k = 0; k < 6; k++) { out[offset + k] = this.#paths[o + k]; out[offset + 6 + k] = this.#surfaces[o + k]; }
    out[offset + 12] = this.#cut[probe];
    out[offset + 13] = this.#open[probe];
    out[offset + 14] = this.#emitters[probe * 2];
    out[offset + 15] = this.#emitters[probe * 2 + 1];
  }

  /** Takes the records save wrote for a probe solved elsewhere, then finishes the probe. */
  load(probe: number, input: Float64Array, offset: number): void {
    const o = probe * 6;
    for (let k = 0; k < 6; k++) { this.#paths[o + k] = input[offset + k]; this.#surfaces[o + k] = input[offset + 6 + k]; }
    this.#cut[probe] = input[offset + 12];
    this.#open[probe] = input[offset + 13];
    this.#emitters[probe * 2] = input[offset + 14];
    this.#emitters[probe * 2 + 1] = input[offset + 15];
    this.finish(probe);
  }

  /** A probe solved outside solve() is valid again, and its values are to be uploaded. */
  finish(probe: number): void {
    if (this.#dirty[probe]) { this.#dirty[probe] = 0; this.pending--; }
    this.#changed[probe] = 1;
  }

  /**
   * Queues a valid probe for a solve again: as a change that reaches it does when `stale` (under 'dark' its irradiance
   * goes black), or keeping its values when they are current and only the solver moved.
   */
  invalidate(probe: number, stale: boolean): void {
    if (this.#dirty[probe]) return;
    if (stale) { this.#mark(probe); return; }
    this.#dirty[probe] = 1;
    this.pending++;
  }

  /** First pending gather generation, or zero when no gather remains. */
  nextGeneration(): number {
    for (let k = 1; k <= this.#bounces; k++) if (this.#queued[k] > 0) return k;
    return 0;
  }

  /** Select a batch in probe order without clearing work until the results arrive. */
  select(generation: number, budget: number, out: Int32Array): number {
    const n = this.#dirty.length, mask = generation === 0 ? 1 : 1 << (generation - 1);
    const queued = generation === 0 ? this.#dirty : this.#generations;
    let p = generation === 0 ? this.#cursor : this.#gatherCursor;
    let count = 0;
    for (let visited = 0; visited < n && count < budget; visited++) {
      if (queued[p] & mask) out[count++] = p;
      p = (p + 1) % n;
    }
    if (generation === 0) this.#cursor = p;
    else this.#gatherCursor = p;
    return count;
  }

  finishGather(probe: number, generation: number): void {
    this.#generations[probe] &= ~(1 << (generation - 1));
    this.#queued[generation]--;
    this.#queued[0]--;
  }
}

/** Numbers per probe in ProbeSchedule.save and load. */
export const RECORD_WORDS = 16;

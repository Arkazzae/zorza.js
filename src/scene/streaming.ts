// World streaming (plan-0.6.0, "World streaming"): which detail level of each caller-defined region is loaded and
// drawn, decided once per frame from the camera. The game describes the regions (a box and a count of levels, 0 the
// finest), how to load a level (StreamSource: a pack read, a mesh generated) and how a loaded level reaches the scene
// (StreamTarget: a scene edit that swaps it in, between frames, or releases it). Its policy names the level each region
// should have; the streamer does the rest:
//
//   - Order: a visible region with nothing drawn first, then visible regions by distance, then the regions the camera
//     approaches by the time it takes to reach them, then the others by distance.
//   - Budgets: loads running at once, loads started per update, and bytes handed to the target per update (one region
//     goes in each update whatever its size, so a large one is never starved).
//   - Cancelling: a load whose level the policy no longer wants is aborted (its AbortSignal fires) and its result,
//     should it still arrive, is dropped; so is a loaded level waiting for its turn, and a swap or release the target
//     has not published yet (its signal fires too; one the target publishes anyway counts as published).
//   - Coverage: a region keeps drawing its level until the target has published its replacement, which replaces it in
//     the same step; nothing is hidden while a finer or coarser level loads.
//   - Failure: a load or a swap that fails leaves the drawn level as it was and is tried again after a delay that
//     doubles with each failure in a row.
//
// The scene side comes with scene edits (RFC 22, docs/design/24-world-streaming.md): a target that stages the swaps of
// an update as one edit (each new level added under a group of its own, the old levels' groups released, shared
// textures claimed) and publishes it between frames. Until edits have a public surface, this module has none either.
//
// Time comes from update()'s step, never from timers. update() allocates nothing while the regions it would load or swap
// stay the same; starting a load or a swap creates its promise.

import { fail } from '../core/assert.ts';
import type { Camera } from './camera.ts';

export interface StreamRegionDesc {
  /** For messages. */
  readonly name: string;
  /** The region's world box: its minimum and maximum corners (x, y, z). */
  readonly min: ArrayLike<number>;
  readonly max: ArrayLike<number>;
  /** Detail levels, 0 the finest (default 1, at most 255). */
  readonly levels?: number;
}

/** What the streamer knows of one region in this update, for the policy. The same object each call: read it there. */
export interface StreamRegionView {
  readonly region: number;
  readonly levels: number;
  /** The box meets the camera's view volume. */
  readonly visible: boolean;
  /** From the camera to the box (0 inside it). */
  readonly distance: number;
  /** Output pixels the box's bounding sphere spans in a viewport of the update's height (Infinity around the camera). */
  readonly height: number;
  /** Metres per second the camera closes on the box's centre (negative: it moves away), over the last update's step. */
  readonly approach: number;
  /** The level drawn, −1 for none. */
  readonly drawn: number;
  /** The level being loaded or swapped in, −1 for none. */
  readonly pending: number;
}

/** The level a region should draw: 0 to levels − 1, or −1 for none (its level is released). */
export type StreamPolicy = (view: StreamRegionView) => number;

/** How a level is loaded. `C` is whatever the target takes: scene content, a pack's content, a generated mesh. */
export interface StreamSource<C> {
  /** Loads level `level` of a region. Should stop early once `signal` aborts; a result after that is dropped. */
  load(region: number, level: number, signal: AbortSignal): Promise<C>;
  /** The bytes `content` uploads to the GPU, for the per-update budget. */
  uploadBytes(content: C): number;
}

/**
 * How a loaded level reaches the scene. Each call resolves once its step is published, and rejects if it fails. When
 * `signal` aborts first, the target should give the step up and reject; a step it publishes anyway should resolve.
 */
export interface StreamTarget<C> {
  /** Draws `content` as the region's level `level` in place of `previous` (−1: none), in one published step. */
  show(region: number, level: number, content: C, previous: number, signal: AbortSignal): Promise<void>;
  /** Stops drawing the region's level `level` and frees what only it used. */
  hide(region: number, level: number, signal: AbortSignal): Promise<void>;
}

export interface StreamOptions<C> {
  readonly regions: readonly StreamRegionDesc[];
  readonly source: StreamSource<C>;
  readonly target: StreamTarget<C>;
  readonly policy: StreamPolicy;
  /** Loads running at once (default 4). */
  readonly maxLoads?: number;
  /** Loads started per update (default 2). */
  readonly startsPerUpdate?: number;
  /** Bytes handed to the target per update (default 8 MiB). The first region of an update goes whatever its size. */
  readonly uploadBytesPerUpdate?: number;
  /** Seconds before a failed region is tried again, doubled for each further failure in a row (default 0.5). */
  readonly retryDelay?: number;
  /** The longest wait between tries, in seconds (default 8). */
  readonly retryMax?: number;
  /** After the target published a region's new level (−1: hidden). */
  readonly onChange?: (region: number, level: number, previous: number) => void;
  /** After a load or a swap failed; the region is tried again later. */
  readonly onError?: (region: number, level: number, error: unknown) => void;
}

export interface StreamStats {
  /** Regions drawing a level, loading one, holding a loaded one for its turn, and in a swap or release. */
  drawn: number;
  loading: number;
  waiting: number;
  publishing: number;
  /** Totals since creation. */
  loadsStarted: number;
  /** Loads, and loaded levels waiting for their turn, given up. */
  loadsCancelled: number;
  /** Swaps and releases given up before they published. */
  publishesCancelled: number;
  /** Results that arrived for a load already cancelled, and were dropped. */
  lateResults: number;
  failures: number;
  published: number;
  bytesHandedOver: number;
  /** The most bytes handed to the target in one update. */
  worstUpdateBytes: number;
  /**
   * Bytes of the levels drawn now, and the most at any time, as the source's uploadBytes counts them (a texture two
   * regions share counts in each).
   */
  drawnBytes: number;
  peakDrawnBytes: number;
}

export interface WorldStreamer {
  /**
   * Once per frame, after the camera is updated (updateCamera): the viewport's height in output pixels and the seconds
   * since the last update (the first update's step only sets the clock).
   */
  update(camera: Camera, viewportHeight: number, dt: number): void;
  /** The level region `region` draws (−1: none). */
  drawn(region: number): number;
  /** The level being loaded or swapped in for `region` (−1: none). */
  pending(region: number): number;
  /** The region named `name`. */
  region(name: string): number;
  readonly stats: StreamStats;
  /** Aborts the loads and the swaps and releases not yet published; the levels drawn stay drawn. */
  destroy(): void;
}

const IDLE = 0, LOADING = 1, WAITING = 2, SHOWING = 3, HIDING = 4;
const ACT_CANCEL = 0, ACT_ABANDON = 1, ACT_LOAD = 2, ACT_SHOW = 3, ACT_HIDE = 4;

/** The streamer of `options.regions`; nothing loads until the first update. */
export function createWorldStreamer<C>(options: StreamOptions<C>): WorldStreamer {
  const { source, target, policy } = options;
  if (options === null || typeof options !== 'object') fail('createWorldStreamer: expected options');
  if (typeof source?.load !== 'function' || typeof source.uploadBytes !== 'function') fail('createWorldStreamer: source needs load and uploadBytes');
  if (typeof target?.show !== 'function' || typeof target.hide !== 'function') fail('createWorldStreamer: target needs show and hide');
  if (typeof policy !== 'function') fail('createWorldStreamer: policy must be a function');
  const maxLoads = count(options.maxLoads ?? 4, 'maxLoads', 1);
  const startsPerUpdate = count(options.startsPerUpdate ?? 2, 'startsPerUpdate', 1);
  const budget = positive(options.uploadBytesPerUpdate ?? 8 * 1024 * 1024, 'uploadBytesPerUpdate');
  const retryDelay = positive(options.retryDelay ?? 0.5, 'retryDelay'), retryMax = positive(options.retryMax ?? 8, 'retryMax');

  const regions = options.regions;
  if (!Array.isArray(regions)) fail('createWorldStreamer: regions must be an array');
  const n = regions.length;
  const box = new Float64Array(n * 6), centre = new Float64Array(n * 3), radius = new Float64Array(n), levels = new Uint8Array(n);
  const names = new Map<string, number>();
  regions.forEach((r, i) => {
    const where = `createWorldStreamer: regions[${i}]`;
    if (r === null || typeof r !== 'object' || typeof r.name !== 'string') fail(`${where} needs a name`);
    if (names.has(r.name)) fail(`${where}: the name '${r.name}' is also regions[${names.get(r.name)}]'s`);
    names.set(r.name, i);
    for (let c = 0; c < 3; c++) {
      const lo = r.min?.[c], hi = r.max?.[c];
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(lo! <= hi!)) fail(`${where} ('${r.name}'): min and max must be finite corners with min ≤ max on each axis`);
      box[i * 6 + c] = lo!; box[i * 6 + 3 + c] = hi!;
      centre[i * 3 + c] = (lo! + hi!) / 2;
    }
    radius[i] = Math.hypot(box[i * 6 + 3] - box[i * 6], box[i * 6 + 4] - box[i * 6 + 1], box[i * 6 + 5] - box[i * 6 + 2]) / 2;
    levels[i] = count(r.levels ?? 1, `regions[${i}].levels`, 1, 255);
  });

  const drawn = new Int16Array(n).fill(-1), job = new Uint8Array(n), jobLevel = new Int16Array(n).fill(-1);
  const generation = new Uint32Array(n), failures = new Uint16Array(n), retryAt = new Float64Array(n);
  const want = new Int16Array(n).fill(-1), key = new Float64Array(n), order = new Int32Array(n);
  const controllers: (AbortController | null)[] = new Array(n).fill(null);
  const loaded: (C | undefined)[] = new Array(n).fill(undefined);
  const loadedBytes = new Float64Array(n), drawnBytes = new Float64Array(n);
  const view = { region: 0, levels: 1, visible: false, distance: 0, height: 0, approach: 0, drawn: -1, pending: -1 };
  const stats: StreamStats = {
    drawn: 0, loading: 0, waiting: 0, publishing: 0,
    loadsStarted: 0, loadsCancelled: 0, publishesCancelled: 0, lateResults: 0, failures: 0, published: 0, bytesHandedOver: 0, worstUpdateBytes: 0,
    drawnBytes: 0, peakDrawnBytes: 0,
  };
  // The camera's last position and velocity, and the streamer's clock (in an array: a double kept in a closure's
  // variable is boxed again at every write, 16 bytes an update).
  const last = new Float64Array(3), velocity = new Float64Array(3), clock = new Float64Array(1);
  let started = false;
  let destroyed = false, loadingCount = 0;

  const failed = (i: number, level: number, error: unknown): void => {
    failures[i] = Math.min(failures[i] + 1, 30);
    retryAt[i] = clock[0] + Math.min(retryMax, retryDelay * 2 ** (failures[i] - 1));
    stats.failures++;
    options.onError?.(i, level, error);
  };

  /**
   * Every action update() takes: cancel (a load or a level waiting for its turn), abandon (a swap or release not yet
   * published), load, show and hide. All in one function, larger than V8 inlines (460 bytes of bytecode): what the actions
   * make (abort controllers, promises and their callbacks) must not enter update's optimised code, which would hold
   * references to them that die at the next collection, and that throws the code away; the loop then runs unoptimised
   * for a while, allocating. test/scene/streaming-alloc-probe.ts measures the frames right after a collection.
   */
  const act = (op: number, i: number, level: number): void => {
    if (op === ACT_CANCEL) {
      if (job[i] === LOADING) {
        controllers[i]!.abort();
        controllers[i] = null;
        loadingCount--;
      }
      loaded[i] = undefined;
      generation[i]++;
      job[i] = IDLE;
      jobLevel[i] = -1;
      stats.loadsCancelled++;
    } else if (op === ACT_ABANDON) {
      // The region stays in its swap or release until the target settles it.
      const controller = controllers[i];
      if (controller !== null && !controller.signal.aborted) controller.abort();
    } else if (op === ACT_LOAD) {
      const g = ++generation[i], controller = new AbortController();
      controllers[i] = controller;
      job[i] = LOADING;
      jobLevel[i] = level;
      loadingCount++;
      stats.loadsStarted++;
      let promise: Promise<C>;
      try {
        promise = Promise.resolve(source.load(i, level, controller.signal));
      } catch (e) {
        promise = Promise.reject(e);
      }
      promise.then(
        (content) => {
          if (destroyed || generation[i] !== g) { stats.lateResults++; return; }
          controllers[i] = null;
          loadingCount--;
          let bytes: number;
          try {
            bytes = source.uploadBytes(content);
            if (!(bytes >= 0 && bytes < Infinity)) throw new Error(`uploadBytes gave ${bytes}`);
          } catch (e) {
            job[i] = IDLE;
            jobLevel[i] = -1;
            failed(i, level, e);
            return;
          }
          loaded[i] = content;
          loadedBytes[i] = bytes;
          job[i] = WAITING;
        },
        (error) => {
          if (destroyed || generation[i] !== g) return;
          controllers[i] = null;
          loadingCount--;
          job[i] = IDLE;
          jobLevel[i] = -1;
          failed(i, level, error);
        },
      );
    } else {
      const showing = op === ACT_SHOW;
      const to = showing ? jobLevel[i] : drawn[i], previous = drawn[i], content = loaded[i], bytes = showing ? loadedBytes[i] : 0;
      const controller = new AbortController();
      controllers[i] = controller;
      loaded[i] = undefined;
      job[i] = showing ? SHOWING : HIDING;
      jobLevel[i] = showing ? to : -1;
      let promise: Promise<void>;
      try {
        promise = Promise.resolve(showing ? target.show(i, to, content as C, previous, controller.signal) : target.hide(i, to, controller.signal));
      } catch (e) {
        promise = Promise.reject(e);
      }
      // What the target published applies, whether or not it was given up meanwhile. Nothing else starts for the
      // region until the step settles.
      promise.then(
        () => {
          drawn[i] = showing ? to : -1;
          stats.drawnBytes += bytes - drawnBytes[i];
          drawnBytes[i] = bytes;
          if (stats.drawnBytes > stats.peakDrawnBytes) stats.peakDrawnBytes = stats.drawnBytes;
          controllers[i] = null;
          job[i] = IDLE;
          jobLevel[i] = -1;
          failures[i] = 0;
          stats.published++;
          if (!destroyed) options.onChange?.(i, drawn[i], previous);
        },
        (error) => {
          controllers[i] = null;
          job[i] = IDLE;
          jobLevel[i] = -1;
          if (controller.signal.aborted) stats.publishesCancelled++;
          else if (!destroyed) failed(i, to, error);
        },
      );
    }
  };

  /** Insertion sort of order[0..m) by key, ascending (the lists are short and mostly sorted from the last update). */
  const sortByKey = (m: number): void => {
    for (let a = 1; a < m; a++) {
      const v = order[a], k = key[v];
      let b = a - 1;
      while (b >= 0 && key[order[b]] > k) { order[b + 1] = order[b]; b--; }
      order[b + 1] = v;
    }
  };

  return {
    update(camera, viewportHeight, dt) {
      if (destroyed) fail('streamer.update: the streamer was destroyed');
      if (!(viewportHeight > 0)) fail(`streamer.update: viewportHeight ${viewportHeight} is not a positive number of pixels`);
      if (!(dt >= 0 && dt < Infinity)) fail(`streamer.update: dt ${dt} is not a step of zero or more seconds`);
      const p = camera.position, px = p[0], py = p[1], pz = p[2];
      if (started && dt > 0) {
        velocity[0] = (px - last[0]) / dt; velocity[1] = (py - last[1]) / dt; velocity[2] = (pz - last[2]) / dt;
        clock[0] += dt;
      }
      started = true;
      last[0] = px; last[1] = py; last[2] = pz;
      const time = clock[0];
      const planes = camera.planes, ortho = camera.projection === 'orthographic';
      const scale = ortho ? (viewportHeight * 2) / camera.height : viewportHeight / Math.tan(camera.fovY * 0.5);

      // What each region should draw, and how urgent it is.
      for (let i = 0; i < n; i++) {
        const b = i * 6;
        let visible = true;
        for (let k = 0; k < 6 && visible; k++) {
          const a = planes[k * 4], bb = planes[k * 4 + 1], c = planes[k * 4 + 2], d = planes[k * 4 + 3];
          // The box corner furthest along the plane's normal.
          visible = a * (a >= 0 ? box[b + 3] : box[b]) + bb * (bb >= 0 ? box[b + 4] : box[b + 1]) + c * (c >= 0 ? box[b + 5] : box[b + 2]) + d >= 0;
        }
        const ox = Math.max(box[b] - px, 0, px - box[b + 3]), oy = Math.max(box[b + 1] - py, 0, py - box[b + 4]), oz = Math.max(box[b + 2] - pz, 0, pz - box[b + 5]);
        const distance = Math.sqrt(ox * ox + oy * oy + oz * oz);
        const cx = centre[i * 3] - px, cy = centre[i * 3 + 1] - py, cz = centre[i * 3 + 2] - pz, d2 = cx * cx + cy * cy + cz * cz, r = radius[i];
        const toCentre = Math.sqrt(d2);
        const approach = toCentre > 0 ? (velocity[0] * cx + velocity[1] * cy + velocity[2] * cz) / toCentre : 0;
        view.region = i; view.levels = levels[i]; view.visible = visible; view.distance = distance;
        view.height = ortho ? scale * r : d2 <= r * r ? Number.POSITIVE_INFINITY : (scale * r) / Math.sqrt(d2 - r * r);
        view.approach = approach; view.drawn = drawn[i]; view.pending = jobLevel[i];
        const w = policy(view);
        if (!(Number.isInteger(w) && w >= -1 && w < levels[i])) {
          fail(`streamer.update: the policy gave ${String(w)} for region ${i} ('${regions[i].name}'), which has levels 0 to ${levels[i] - 1} (or −1 for none)`);
        }
        want[i] = w;
        // A visible hole first, then visible regions by distance, approaching ones by the time to reach them, the rest.
        key[i] = visible
          ? (drawn[i] < 0 ? 0 : 1e9) + distance
          : approach > 0 ? 2e9 + Math.min(distance / approach, 1e8) : 3e9 + distance;
      }

      // Drop what is no longer wanted; release what should draw nothing.
      for (let i = 0; i < n; i++) {
        const w = want[i], s = job[i];
        if ((s === LOADING || s === WAITING) && jobLevel[i] !== w) act(ACT_CANCEL, i, -1);
        else if ((s === SHOWING && jobLevel[i] !== w) || (s === HIDING && w !== -1)) act(ACT_ABANDON, i, -1);
        if (job[i] === IDLE && w === -1 && drawn[i] >= 0 && time >= retryAt[i]) act(ACT_HIDE, i, -1);
      }

      // Start loads, most urgent first.
      let m = 0;
      for (let i = 0; i < n; i++) if (job[i] === IDLE && want[i] >= 0 && want[i] !== drawn[i] && time >= retryAt[i]) order[m++] = i;
      sortByKey(m);
      for (let k = 0, started = 0; k < m && started < startsPerUpdate && loadingCount < maxLoads; k++, started++) act(ACT_LOAD, order[k], want[order[k]]);

      // Hand loaded levels to the target, most urgent first, within the byte budget.
      m = 0;
      for (let i = 0; i < n; i++) if (job[i] === WAITING) order[m++] = i;
      sortByKey(m);
      let spent = 0;
      for (let k = 0; k < m; k++) {
        const i = order[k], bytes = loadedBytes[i];
        if (spent > 0 && spent + bytes > budget) break;
        spent += bytes;
        act(ACT_SHOW, i, -1);
      }
      stats.bytesHandedOver += spent;
      if (spent > stats.worstUpdateBytes) stats.worstUpdateBytes = spent;

      let drawnCount = 0, waiting = 0, publishing = 0;
      for (let i = 0; i < n; i++) {
        if (drawn[i] >= 0) drawnCount++;
        if (job[i] === WAITING) waiting++;
        else if (job[i] === SHOWING || job[i] === HIDING) publishing++;
      }
      stats.drawn = drawnCount; stats.loading = loadingCount; stats.waiting = waiting; stats.publishing = publishing;
    },
    drawn: (i) => drawn[index(i, n)],
    pending: (i) => jobLevel[index(i, n)],
    region(name) {
      const i = names.get(name);
      if (i === undefined) fail(`streamer.region: no region is named '${name}'`);
      return i;
    },
    stats,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (let i = 0; i < n; i++) {
        controllers[i]?.abort();
        controllers[i] = null;
        loaded[i] = undefined;
      }
    },
  };
}

function index(i: number, n: number): number {
  if (!(Number.isInteger(i) && i >= 0 && i < n)) fail(`streamer: no region ${i} (there are ${n})`);
  return i;
}

function count(v: number, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!(Number.isInteger(v) && v >= min && v <= max)) fail(`createWorldStreamer: ${name} must be a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ''}, not ${v}`);
  return v;
}

function positive(v: number, name: string): number {
  if (!(v > 0 && v < Infinity)) fail(`createWorldStreamer: ${name} must be a positive number, not ${v}`);
  return v;
}

/**
 * A policy of distance rings: the finest level within `ranges[0]` of the box, level k within `ranges[k]`, nothing
 * beyond the last. A region keeps a level it draws or loads until it is `keep` times that level's range away (default
 * 1.25), so a camera on a ring's edge does not reload it back and forth.
 */
export function distancePolicy(ranges: readonly number[], keep = 1.25): StreamPolicy {
  if (!Array.isArray(ranges) || ranges.length === 0) fail('distancePolicy: ranges needs one distance per level');
  ranges.forEach((r, k) => {
    if (!(r > 0 && r < Infinity) || (k > 0 && !(r > ranges[k - 1]))) fail(`distancePolicy: ranges[${k}] is ${r}; ranges must be positive, finite and ascending`);
  });
  if (!(keep >= 1 && keep < Infinity)) fail(`distancePolicy: keep is ${keep}, not 1 or more`);
  const far = Float64Array.from(ranges);
  return (v) => {
    const held = v.pending >= 0 ? v.pending : v.drawn, top = Math.min(far.length, v.levels) - 1;
    let level = 0;
    while (level <= top && v.distance > far[level]) level++;
    if (level > top) level = -1;
    // Hysteresis: stay at the held level while within keep × its range, unless a finer one is wanted.
    if (held >= 0 && held <= top && (level === -1 || level > held) && v.distance <= far[held] * keep) return held;
    return level;
  };
}

export interface HeightThresholds {
  /** Heights in output pixels, one per transition, strictly descending: below switchDown[k], level k gives way to k + 1. */
  readonly switchDown: readonly number[];
  /** One per transition, each above its switchDown: above switchUp[k], level k + 1 gives way back to k. */
  readonly switchUp: readonly number[];
  /** Below this height (pixels) the region draws nothing; it is loaded again above `loadAbove` (defaults 0: never released). */
  readonly releaseBelow?: number;
  readonly loadAbove?: number;
}

/**
 * A policy of screen-space detail: the level from the height in output pixels the region's bounding sphere spans, with
 * a hysteresis band per transition as in screen-space LOD (a level changes only past its threshold, not back and forth
 * on it), and optionally none below `releaseBelow` pixels until it is back above `loadAbove`.
 */
export function heightPolicy(t: HeightThresholds): StreamPolicy {
  if (t === null || typeof t !== 'object' || !Array.isArray(t.switchDown) || !Array.isArray(t.switchUp)) fail('heightPolicy: expected { switchDown, switchUp }');
  const n = t.switchDown.length;
  if (t.switchUp.length !== n) fail(`heightPolicy: switchUp has ${t.switchUp.length} heights for ${n} transitions in switchDown`);
  for (let k = 0; k < n; k++) {
    const d = t.switchDown[k], u = t.switchUp[k];
    if (!(d > 0 && d < Infinity)) fail(`heightPolicy: switchDown[${k}] is ${d}, not a positive number of pixels`);
    if (!(u > d && u < Infinity)) fail(`heightPolicy: switchUp[${k}] is ${u}, not above switchDown[${k}] (${d})`);
    if (k > 0 && !(d < t.switchDown[k - 1] && u < t.switchUp[k - 1])) fail(`heightPolicy: the thresholds of transition ${k} are not below those of transition ${k - 1}`);
  }
  const releaseBelow = t.releaseBelow ?? 0, loadAbove = t.loadAbove ?? releaseBelow;
  if (!(releaseBelow >= 0 && loadAbove >= releaseBelow && loadAbove < Infinity)) fail(`heightPolicy: loadAbove (${loadAbove}) must be at or above releaseBelow (${releaseBelow})`);
  const down = Float64Array.from(t.switchDown), up = Float64Array.from(t.switchUp);
  return (v) => {
    const held = v.pending >= 0 ? v.pending : v.drawn, last = Math.min(n, v.levels - 1), h = v.height;
    if (held < 0 ? h <= loadAbove && loadAbove > 0 : h < releaseBelow) return -1;
    let level = held < 0 ? 0 : Math.min(held, last);
    if (level < last && h < down[level]) {
      do level++; while (level < last && h < down[level]);
    } else if (held >= 0) {
      while (level > 0 && h > up[level - 1]) level--;
    }
    return level;
  };
}

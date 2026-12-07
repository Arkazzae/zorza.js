// Dynamic resolution controller. Pure logic on numbers (tested against
// synthetic traces in test/render/dynres.test.ts); the renderer feeds it and
// applies the scale as a viewport sub-rectangle of targets allocated at the
// largest scale, so a scale change never reallocates anything.
//
// GPU mode (timestamp queries): every readback carries the scale its frame was
// rendered at; samples from before the last change are ignored, so readback
// latency cannot make the controller act twice on stale data. GPU cost is
// modelled as proportional to pixel count (scale²): the controller aims at
// AIM × target, steps down after OVER_RUN consecutive over-budget samples and
// up only after UNDER_RUN consecutive samples below LOW × target. The band
// [LOW, 1] × target is the hysteresis. A scale that was over budget is not
// tried again for BLOCK_SAMPLES samples, which bounds any residual cycling
// when the cost does not follow the model, unless the current measurement
// predicts it at LOW × target or less (stricter than the AIM used to step up),
// so a load that went away is followed back to full resolution at once.
//
// Frame-time fallback (no timestamps): the wall-clock interval only shows
// missed display refreshes, never headroom. A frame longer than 1.5 × max(target,
// display period) is a miss; misses step the scale down; after a clean stretch
// the controller probes upward and backs off exponentially if the probe causes
// misses. Misses are judged as a rate, because a busy machine drops the odd
// frame without any GPU overload. The display period is the shortest interval seen, capped at 60 Hz so
// a run that misses from its first frame is still recognised (a display slower
// than 60 Hz is treated as permanently missing and settles at minScale).

/** Smallest fixed render scale a game may request with dynamic resolution off. */
export const MIN_FIXED_SCALE = 0.25;

/** The render scale with dynamic resolution off: `renderScale` (1 when not positive) within [MIN_FIXED_SCALE, maxScale]. */
export function fixedRenderScale(renderScale: number, maxScale: number): number {
  return Math.min(maxScale, Math.max(MIN_FIXED_SCALE, renderScale > 0 ? renderScale : 1));
}

/** Allocated size for a canvas: canvas × maxScale, rounded up, at least 1. */
export function allocatedSize(canvas: number, maxScale: number): number {
  return Math.max(1, Math.ceil(canvas * maxScale - 1e-6));
}

/** The rendered size of a canvas side at `scale` (the renderer clamps it to the allocation). */
export function renderedSize(canvas: number, scale: number): number {
  return scale >= 1 ? canvas : Math.round(canvas * scale);
}

export interface DynResConfig {
  minScale: number;
  maxScale: number;
  /** GPU budget in ms (GPU mode). */
  targetMs: number;
}

export interface DynResState {
  scale: number;
  /** EMA of GPU samples taken at the current scale. */
  smoothedMs: number;
  /** GPU samples at the current scale since the last change. */
  samples: number;
  over: number;
  under: number;
  /** Lowest scale that was measured over budget recently; upward steps stay below it while blockFor > 0. */
  blockedAbove: number;
  blockFor: number;
  /** Scale changes so far. */
  changes: number;
  /** Lowest scale used so far. */
  minSeen: number;
  // Frame-time fallback.
  periodMs: number;
  missEma: number;
  sinceChange: number;
  /** Frames a scale that failed is blocked for (doubles with every failure, up to PROBE_MAX). */
  probeWait: number;
  clean: number;
  /** Frames since the last upward probe; −1 when no probe is being judged. */
  probe: number;
  /** Scale the current probe started from. */
  probeFrom: number;
}

/** Scale quantum: changes are whole steps so sampling patterns do not crawl every frame. */
export const DYNRES_STEP = 0.025;
const LOW = 0.8;
const AIM = 0.9;
const SETTLE = 2;
const OVER_RUN = 3;
const UNDER_RUN = 30;
const MAX_UP = 0.1;
const BLOCK_SAMPLES = 600;
// Fallback tuning (frames).
const MISS_FACTOR = 1.5;
/** Miss-rate EMA weight (≈ 20 frames), and the rates that mean overload / headroom. */
const MISS_ALPHA = 0.05;
const MISS_HIGH = 0.3;
const MISS_CLEAN = 0.1;
const PROBE_START = 120;
const PROBE_MAX = 3600;
const PROBE_JUDGE = 60;
const FALLBACK_DOWN = 0.1;
const SLOWEST_PERIOD_MS = 1000 / 60;

export function createDynRes(scale: number): DynResState {
  return {
    scale, smoothedMs: 0, samples: 0, over: 0, under: 0, blockedAbove: Infinity, blockFor: 0, changes: 0, minSeen: scale,
    periodMs: 0, missEma: 0, sinceChange: 0, probeWait: PROBE_START, clean: 0, probe: -1, probeFrom: scale,
  };
}

function quantize(v: number): number {
  return Math.floor(v / DYNRES_STEP + 1e-6) * DYNRES_STEP;
}

function clampScale(v: number, cfg: DynResConfig): number {
  return v < cfg.minScale ? cfg.minScale : v > cfg.maxScale ? cfg.maxScale : v;
}

function setScale(st: DynResState, next: number): boolean {
  if (next === st.scale) return false;
  st.scale = next;
  st.samples = 0; st.smoothedMs = 0; st.over = 0; st.under = 0;
  st.sinceChange = 0; st.missEma = 0; st.clean = 0;
  st.changes++;
  if (next < st.minSeen) st.minSeen = next;
  return true;
}

/** Puts the scale back inside the bounds (bounds changed, or the controller was just enabled). */
export function clampDynRes(st: DynResState, cfg: DynResConfig): boolean {
  return setScale(st, clampScale(st.scale, cfg));
}

/** One GPU frame time measured for a frame rendered at `sampleScale`. Returns true when the scale changed. */
export function dynResSample(st: DynResState, cfg: DynResConfig, gpuMs: number, sampleScale: number): boolean {
  if (!(gpuMs > 0) || sampleScale !== st.scale) return false;
  if (st.blockFor > 0 && --st.blockFor === 0) st.blockedAbove = Infinity;
  st.samples++;
  st.smoothedMs = st.samples === 1 ? gpuMs : st.smoothedMs + (gpuMs - st.smoothedMs) * 0.2;
  const t = cfg.targetMs;
  st.over = gpuMs > t ? st.over + 1 : 0;
  st.under = gpuMs < t * LOW ? st.under + 1 : 0;
  if (st.samples <= SETTLE) return false;
  let next = st.scale;
  if (st.over >= OVER_RUN && st.smoothedMs > t) {
    next = quantize(st.scale * Math.sqrt((t * AIM) / st.smoothedMs));
    if (next >= st.scale) next = st.scale - DYNRES_STEP;
    next = clampScale(next, cfg);
    if (next < st.scale) { st.blockedAbove = st.scale; st.blockFor = BLOCK_SAMPLES; }
  } else if (st.under >= UNDER_RUN && st.smoothedMs < t * LOW && st.scale < cfg.maxScale) {
    const ratio = st.blockedAbove / st.scale;
    if (st.blockFor > 0 && st.smoothedMs * ratio * ratio <= t * LOW) { st.blockFor = 0; st.blockedAbove = Infinity; }
    const desired = Math.min(st.scale * Math.sqrt((t * AIM) / st.smoothedMs), st.scale + MAX_UP);
    next = clampScale(quantize(desired), cfg);
    if (next >= st.blockedAbove) next = clampScale(quantize(st.blockedAbove - DYNRES_STEP * 0.5), cfg);
    if (next <= st.scale) { st.under = 0; return false; }
  }
  return setScale(st, next);
}

/** Fallback: one wall-clock frame interval. Returns true when the scale changed. */
export function dynResFrame(st: DynResState, cfg: DynResConfig, frameMs: number): boolean {
  if (!(frameMs > 0)) return false;
  // Display period: the shortest interval seen (never assumed slower than 60 Hz).
  if (st.periodMs === 0 || frameMs < st.periodMs) st.periodMs = Math.min(frameMs, SLOWEST_PERIOD_MS);
  const miss = frameMs > Math.max(cfg.targetMs, st.periodMs) * MISS_FACTOR ? 1 : 0;
  st.missEma += (miss - st.missEma) * MISS_ALPHA;
  st.sinceChange++;
  if (st.blockFor > 0 && --st.blockFor === 0) st.blockedAbove = Infinity;
  if (st.probe >= 0) st.probe++;
  if (st.missEma > MISS_HIGH && st.sinceChange > 10) {
    // Over budget. A probe that failed goes back to where it came from and blocks the probed
    // scale for longer each time; anything else steps down and blocks briefly.
    const failedProbe = st.probe >= 0 && st.probe <= PROBE_JUDGE;
    st.blockedAbove = st.scale;
    let next: number;
    if (failedProbe) {
      next = st.probeFrom;
      st.blockFor = st.probeWait;
      st.probeWait = Math.min(PROBE_MAX, st.probeWait * 2);
    } else {
      next = clampScale(quantize(st.scale - FALLBACK_DOWN + DYNRES_STEP * 0.5), cfg);
      st.blockFor = PROBE_START;
    }
    st.probe = -1;
    return setScale(st, next);
  }
  if (st.probe > PROBE_JUDGE) { st.probe = -1; st.probeWait = Math.max(PROBE_START, st.probeWait >> 1); }
  st.clean = st.missEma < MISS_CLEAN ? st.clean + 1 : 0;
  if (st.probe < 0 && st.clean >= PROBE_START && st.scale < cfg.maxScale) {
    let next = clampScale(quantize(st.scale + 2 * DYNRES_STEP + DYNRES_STEP * 0.5), cfg);
    if (next >= st.blockedAbove) next = clampScale(quantize(st.blockedAbove - DYNRES_STEP * 0.5), cfg);
    if (next <= st.scale) { st.clean = 0; return false; }
    const from = st.scale;
    if (setScale(st, next)) { st.probe = 0; st.probeFrom = from; return true; }
  }
  return false;
}

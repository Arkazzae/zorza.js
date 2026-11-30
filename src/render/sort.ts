// Per-frame draw sorting: 32-bit keys with a u32 payload, sorted by a stable
// LSD radix sort over preallocated arrays (no comparator callbacks, no
// allocation). Digits whose histogram has a single bucket are skipped, so an
// all-opaque frame with few distinct materials sorts in one or two passes.
//
// Key layout (high bits first):
//   bits 30–31  class: 0 opaque, 1 mask, 2 blend
//   opaque/mask: bits 26–29 pipeline variant, 16–25 material bind group, 0–15 geometry
//   blend:       bits 0–29 inverted quantised view distance (far first)

export const KEY_PIPELINE_BITS = 4;
export const KEY_BIND_GROUP_BITS = 10;
export const KEY_GEOMETRY_BITS = 16;
export const BLEND_DEPTH_BITS = 30;
const BLEND_DEPTH_MAX = (1 << BLEND_DEPTH_BITS) - 1;

export function stateKey(alphaClass: number, pipeline: number, bindGroup: number, geometry: number): number {
  return ((alphaClass << 30) | (pipeline << 26) | (bindGroup << 16) | geometry) >>> 0;
}

/** Back-to-front key for blended draws; `distance` in metres, clamped to [0, maxDistance]. */
export function blendKey(distance: number, maxDistance: number): number {
  const t = distance <= 0 ? 0 : distance >= maxDistance ? 1 : distance / maxDistance;
  return ((2 << 30) | (BLEND_DEPTH_MAX - Math.floor(t * BLEND_DEPTH_MAX))) >>> 0;
}

export function keyClass(key: number): number {
  return key >>> 30;
}

export interface KeySorter {
  readonly capacity: number;
  readonly keys: Uint32Array;
  readonly values: Uint32Array;
  readonly tmpKeys: Uint32Array;
  readonly tmpValues: Uint32Array;
  readonly histogram: Uint32Array;
}

export function createKeySorter(capacity: number): KeySorter {
  const n = Math.max(1, capacity);
  return {
    capacity: n,
    keys: new Uint32Array(n), values: new Uint32Array(n),
    tmpKeys: new Uint32Array(n), tmpValues: new Uint32Array(n),
    histogram: new Uint32Array(4 * 256),
  };
}

/** Sorts keys[0..n) ascending, carrying values; stable. Result is in keys/values. */
export function sortKeys(s: KeySorter, n: number): void {
  if (n < 2) return;
  const h = s.histogram;
  h.fill(0);
  const k0 = s.keys;
  for (let i = 0; i < n; i++) {
    const k = k0[i];
    h[k & 255]++;
    h[256 + ((k >>> 8) & 255)]++;
    h[512 + ((k >>> 16) & 255)]++;
    h[768 + (k >>> 24)]++;
  }
  let srcK = s.keys, srcV = s.values, dstK = s.tmpKeys, dstV = s.tmpValues;
  for (let pass = 0; pass < 4; pass++) {
    const base = pass * 256;
    const shift = pass * 8;
    // Skip the digit when every key has the same value for it.
    if (h[base + ((srcK[0] >>> shift) & 255)] === n) continue;
    let sum = 0;
    for (let b = 0; b < 256; b++) {
      const c = h[base + b];
      h[base + b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const k = srcK[i];
      const dst = h[base + ((k >>> shift) & 255)]++;
      dstK[dst] = k;
      dstV[dst] = srcV[i];
    }
    const tk = srcK; srcK = dstK; dstK = tk;
    const tv = srcV; srcV = dstV; dstV = tv;
  }
  if (srcK !== s.keys) {
    for (let i = 0; i < n; i++) { s.keys[i] = srcK[i]; s.values[i] = srcV[i]; }
  }
}

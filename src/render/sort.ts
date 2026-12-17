// Per-frame draw sorting: 32-bit keys with a u32 payload, sorted by a stable
// LSD radix sort over preallocated arrays (no comparator callbacks, no
// allocation). Digits whose histogram has a single bucket are skipped, so an
// all-opaque frame with few distinct materials sorts in one or two passes.
//
// Key layout (high bits first):
//   bits 30–31  class: 0 opaque, 1 mask, 2 blend, 3 solids that cast no shadow (ARCHITECTURE §20)
//   classes 0, 1 and 3: bits 26–29 pipeline code, 16–25 material bind group, 0–15 geometry
//   blend:       bits 0–29 the float32 squared view distance (or orthographic depth), inverted (far first)
// The pipeline code of an engine item is its base variant (0–11); codes 12–14 are reserved for custom
// definitions by layout (§20, step 1) and code 15 is the engine's glass, which takes class 3 when it is
// opaque or masked. So the solids sort as: casters (classes 0 and 1), then class 3 with the glass last:
// the dynamic shadow loops stop at the first class-3 key, and the main pass's part A at the first glass key.

import { F32_BITS } from '../gpu/resources.ts';

export const KEY_PIPELINE_BITS = 4;
export const KEY_BIND_GROUP_BITS = 10;
export const KEY_GEOMETRY_BITS = 16;
const KEY_PIPELINE_SHIFT = KEY_GEOMETRY_BITS + KEY_BIND_GROUP_BITS;
const KEY_CLASS_SHIFT = KEY_PIPELINE_SHIFT + KEY_PIPELINE_BITS;
export const BLEND_DEPTH_BITS = KEY_CLASS_SHIFT;
const BLEND_DEPTH_MAX = (1 << BLEND_DEPTH_BITS) - 1;
/** Blended items (materials.ts ALPHA_BLEND), additive ones included: drawn far to near. */
export const CLASS_BLEND = 2;
/** Solids that cast no shadow: after every caster in the sorted list (custom non-casting definitions, the engine's glass). */
export const CLASS_NO_CAST = 3;
/** The pipeline code of the engine's glass (class CLASS_NO_CAST): code and bind group decide its pipeline, as base variant and bind group do for other items. */
export const CODE_GLASS = 15;
/** The smallest key of class CLASS_NO_CAST: every key below it is a caster's (opaque or mask). */
export const NO_CAST_KEY = (CLASS_NO_CAST << KEY_CLASS_SHIFT) >>> 0;
/** The smallest key of the engine's glass: the last solids, drawn in part B of a split main pass (forward-pass.ts). */
export const GLASS_KEY = ((CLASS_NO_CAST << KEY_CLASS_SHIFT) | (CODE_GLASS << KEY_PIPELINE_SHIFT)) >>> 0;

/**
 * Carry the bits as int32 between calls. A positive uint32 with bit 31 set can otherwise allocate a boxed
 * number on V8 when it crosses a call boundary without inlining. Store in Uint32Array before sorting.
 */
export function signedStateKey(alphaClass: number, pipeline: number, bindGroup: number, geometry: number): number {
  return (alphaClass << KEY_CLASS_SHIFT) | (pipeline << KEY_PIPELINE_SHIFT) | (bindGroup << KEY_GEOMETRY_BITS) | geometry;
}

export function stateKey(alphaClass: number, pipeline: number, bindGroup: number, geometry: number): number {
  return signedStateKey(alphaClass, pipeline, bindGroup, geometry) >>> 0;
}

/**
 * The key of an item of alpha class `alpha` (ALPHA_* of materials.ts) drawn with base variant `base`: stateKey of
 * them, except that opaque and mask glass (`glass`: its material's feature word has FEATURE_GLASS) take class
 * CLASS_NO_CAST and code CODE_GLASS, its bind group then deciding alpha mode and cull. Blended glass keeps class 2:
 * it is drawn far to near with the other blended items, and the blend list holds no keys.
 */
export function signedItemKey(alpha: number, base: number, bindGroup: number, geometry: number, glass: boolean): number {
  if (glass && alpha !== CLASS_BLEND) { alpha = CLASS_NO_CAST; base = CODE_GLASS; }
  return signedStateKey(alpha, base, bindGroup, geometry);
}

export function itemKey(alpha: number, base: number, bindGroup: number, geometry: number, glass: boolean): number {
  return signedItemKey(alpha, base, bindGroup, geometry, glass) >>> 0;
}

/**
 * Back-to-front keys for blended draws. Write the squared distance from the eye, or under an orthographic view the
 * depth along its axis clamped at 0, into F32[0] (gpu/resources.ts); the key is BLEND_KEY | blendDepth(). The depth
 * bits are the float32's pattern below the sign, its lowest bit dropped and inverted: the pattern of a non-negative
 * float orders as the number does, so the key needs no range and keeps a relative step of 2⁻²² of the squared
 * distance at every distance. Infinity sorts as the farthest and NaN beyond it; a sign bit (−0, a NaN that carries
 * one) is ignored. Reading the bits through the scratch allocates nothing, and blendDepth's result is a small integer.
 */
export const BLEND_KEY = CLASS_BLEND << KEY_CLASS_SHIFT;

export function blendDepth(): number {
  return ~(F32_BITS[0] >>> 1) & BLEND_DEPTH_MAX;
}

export function keyClass(key: number): number {
  return key >>> KEY_CLASS_SHIFT;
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

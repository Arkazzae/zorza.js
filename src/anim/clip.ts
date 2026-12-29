// Runtime clips: immutable and shared by every instance of a skeleton.
//
// Two encodings, one sampler interface:
//   sampled   the glTF tracks as packed ('sampled-f32'): shared time tracks,
//             step / linear (slerp) / cubic-spline channels
//   reduced   the packer's keyframe-reduced, quantised form ('reduced-q16'):
//             per-channel keys on a frame grid, linear (nlerp) or step
// At load every constant channel is folded into a per-clip base pose (rest
// pose + constants), so a sample copies the base pose and evaluates only the
// animated channels.
//
// Cursors: each instance keeps one key index per time track (sampled) or per
// channel (reduced). Playback moves a few keys at most per frame, so seeking
// walks from the previous key (O(1)); a jump (loop wrap, seek, big dt) falls
// back to a binary search after three steps.

import { fail } from '../core/assert.ts';
import type { ClipData, ReducedClipData } from '../asset/pack-reader.ts';
import type { Skeleton } from './skeleton.ts';
import type { Pose } from './pose.ts';

export const PATH_TRANSLATION = 0;
export const PATH_ROTATION = 1;
export const PATH_SCALE = 2;
/** Morph weights (glTF "weights"; pack-format CLIP_PATH_WEIGHTS): the channel's joint field is its first weight. */
export const PATH_WEIGHTS = 3;
/**
 * Material channels (pack-format CLIP_PATH_TEXTURE_*, 4–6): a texture transform's offset, rotation or scale, sampled
 * by src/anim/material-tracks.ts. A joint clip leaves them out.
 */
export const PATH_MATERIAL_FIRST = 4;
export const INTERP_STEP = 0;
export const INTERP_LINEAR = 1;
export const INTERP_CUBIC = 2;
export const ENCODING_SAMPLED = 0;
export const ENCODING_REDUCED = 1;

/** Below this angle between keys (dot > cos), slerp equals nlerp to ~1e-7 rad, so nlerp is used. */
const SLERP_DOT = 0.9995;
/** Channels whose keys all agree within this (relative above 1) are folded into the base pose. */
const CONSTANT_EPS = 1e-6;
const QUAT48_RANGE = Math.SQRT1_2;
/** 'reduced-q16' channel kinds (pack-format REDUCED_KIND_*). */
const REDUCED_STEP = 1;
const REDUCED_CONSTANT = 2;
const QUAT48_SCALE = (2 * QUAT48_RANGE) / 32767;
const UNORM16 = 1 / 65535;
// Times travel to the hot functions in these arrays rather than as arguments:
// a double passed to a call V8 does not inline is boxed (allocated).
const NOW = new Float64Array(1);
const SEEK = new Float64Array(1);

export interface AnimClip {
  readonly name: string;
  readonly duration: number;
  readonly jointCount: number;
  readonly encoding: number;
  /** The keys are differences from a pose rather than a pose (ClipOptions.additive). */
  readonly additive: boolean;
  /** Rest pose, or for an additive clip the neutral difference, with every constant channel folded in. */
  readonly baseT: Float32Array;
  readonly baseR: Float32Array;
  readonly baseS: Float32Array;
  /** Animated channels only. */
  readonly channelCount: number;
  readonly chJoint: Uint16Array;
  readonly chPath: Uint8Array;
  /** INTERP_* (reduced clips: step or linear). */
  readonly chInterp: Uint8Array;
  /** Cursor slot of the channel: its time track (sampled) or the channel itself (reduced). */
  readonly chCursor: Uint32Array;
  /** Sampled: first value float in `data`. Reduced: first key. */
  readonly chFirst: Uint32Array;
  /** Reduced: keys of the channel. */
  readonly chKeys: Uint32Array;
  /** Cursors an instance keeps for this clip (createCursors). */
  readonly cursorCount: number;
  /** Sampled: time tracks that carry animated channels. */
  readonly activeTracks: Uint32Array;
  readonly trackFirst: Uint32Array;
  readonly trackKeys: Uint32Array;
  readonly data: Float32Array;
  /** Sampled: per-call scratch (key, factor, key interval) per track; JS is single-threaded. */
  readonly trackK: Int32Array;
  readonly trackA: Float64Array;
  readonly trackD: Float64Array;
  /** Reduced: frame grid, keys and ranges (6 per animated channel). */
  readonly frameRate: number;
  readonly frameCount: number;
  readonly keyFrames: Uint16Array;
  readonly keyValues: Uint16Array;
  readonly ranges: Float32Array;
  /** 1 for joints with at least one animated channel. */
  readonly animated: Uint8Array;
  /** Linear rotations use nlerp (reduced clips, and sampled clips dequantised from them). */
  readonly nlerp: boolean;
  /** Mutable scratch for single-channel sampling. */
  readonly scratch: Float64Array;
  /**
   * Morph weights (sampled clips of skeletons with weights; Skeleton.weightCount): the rest weights with every
   * constant weights channel folded in, and the animated weights channels. Weights and joint transforms use separate
   * channels. A weight channel drives wCount consecutive weights from
   * wWeight, with wCount values per key (×3 for cubicspline) from data[wFirst], on time track wTrack.
   */
  readonly baseW: Float32Array;
  readonly weightChannelCount: number;
  readonly wWeight: Uint16Array;
  readonly wCount: Uint16Array;
  readonly wInterp: Uint8Array;
  readonly wTrack: Uint32Array;
  readonly wFirst: Uint32Array;
  /** 1 for weights an animated channel drives. */
  readonly weightAnimated: Uint8Array;
}

function valueSize(path: number): number {
  return path === PATH_ROTATION ? 4 : 3;
}

function writeBase(base: Float32Array, j: number, size: number, v: ArrayLike<number>, o: number): void {
  if (size === 4) {
    const x = v[o], y = v[o + 1], z = v[o + 2], w = v[o + 3];
    const l = Math.sqrt(x * x + y * y + z * z + w * w);
    const il = l > 0 ? 1 / l : 0;
    base[j * 4] = x * il; base[j * 4 + 1] = y * il; base[j * 4 + 2] = z * il; base[j * 4 + 3] = l > 0 ? w * il : 1;
  } else {
    base[j * 3] = v[o]; base[j * 3 + 1] = v[o + 1]; base[j * 3 + 2] = v[o + 2];
  }
}

function baseArray(clip: { baseT: Float32Array; baseR: Float32Array; baseS: Float32Array }, path: number): Float32Array {
  return path === PATH_TRANSLATION ? clip.baseT : path === PATH_ROTATION ? clip.baseR : clip.baseS;
}

const EMPTY_U8 = new Uint8Array(0);
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_U32 = new Uint32Array(0);
const EMPTY_F32 = new Float32Array(0);

export interface ClipOptions {
  /**
   * The keys are differences, made beforehand, to be added to another pose: a move, a turn applied after the base
   * rotation, a scale factor and a morph weight offset. A joint, path or weight without a channel is then no
   * difference (0, identity, scale 1, 0) instead of the rest pose. Such a clip plays on additive graph layers, where
   * nothing is subtracted from it (`reference: 'none'`, its default). The packer's compressor drops a channel that
   * holds the rest value throughout; a difference equal to a rest value that is not neutral is lost that way, so pack
   * such a clip uncompressed.
   */
  readonly additive?: boolean;
}

/** A runtime clip from the pack reader's ClipData or ReducedClipData. Load time. */
export function createClip(skel: Skeleton, data: ClipData | ReducedClipData, options?: ClipOptions): AnimClip {
  return 'keyFrames' in data ? createReducedClip(skel, data, options) : createSampledClip(skel, data, options);
}

/** The pose a clip starts from before its channels: the rest pose, or the neutral difference of an additive clip. */
function basePose(skel: Skeleton, name: string, options: ClipOptions | undefined): {
  additive: boolean; baseT: Float32Array; baseR: Float32Array; baseS: Float32Array; baseW: Float32Array;
} {
  const additive = options?.additive ?? false;
  if (typeof additive !== 'boolean') fail(`clip '${name}': additive must be true or false`);
  if (!additive) {
    return { additive, baseT: Float32Array.from(skel.restT), baseR: Float32Array.from(skel.restR), baseS: Float32Array.from(skel.restS), baseW: Float32Array.from(skel.restW) };
  }
  const baseR = new Float32Array(skel.jointCount * 4);
  for (let j = 0; j < skel.jointCount; j++) baseR[j * 4 + 3] = 1;
  return { additive, baseT: new Float32Array(skel.jointCount * 3), baseR, baseS: new Float32Array(skel.jointCount * 3).fill(1), baseW: new Float32Array(skel.weightCount) };
}

function checkJoints(skel: Skeleton, name: string, joints: ArrayLike<number>, paths?: ArrayLike<number>, counts?: ArrayLike<number>): void {
  for (let c = 0; c < joints.length; c++) {
    if (paths !== undefined && paths[c] === PATH_WEIGHTS) {
      const count = counts !== undefined ? counts[c] : 0;
      if (!(count >= 1 && joints[c] + count <= skel.weightCount)) {
        fail(`clip '${name}': channel ${c} drives morph weights ${joints[c]}…${joints[c] + count - 1} of ${skel.weightCount}`);
      }
      continue;
    }
    if (paths !== undefined && paths[c] >= PATH_MATERIAL_FIRST) continue;
    if (joints[c] >= skel.jointCount) fail(`clip '${name}': channel ${c} targets joint ${joints[c]} of ${skel.jointCount}`);
  }
}

/** The weights channels of a sampled clip: constant ones folded into baseW, animated ones listed (load time). */
function weightChannels(skel: Skeleton, data: ClipData, baseW: Float32Array, tracks: Set<number>): {
  wWeight: Uint16Array; wCount: Uint16Array; wInterp: Uint8Array; wTrack: Uint32Array; wFirst: Uint32Array; weightAnimated: Uint8Array;
} {
  const d = data.data, counts = data.channelWeights;
  const list: number[] = [];
  const weightAnimated = new Uint8Array(skel.weightCount);
  if (counts !== undefined) {
    for (let c = 0; c < data.channelJoint.length; c++) {
      if (data.channelPath[c] !== PATH_WEIGHTS) continue;
      const count = counts[c], interp = data.channelInterpolation[c], track = data.channelTrack[c];
      const keys = data.trackKeyCount[track], first = data.channelFirstValue[c];
      const stride = interp === INTERP_CUBIC ? count * 3 : count, at = interp === INTERP_CUBIC ? count : 0;
      if (keys === 0) continue;
      let constant = true;
      for (let k = 1; k < keys && constant; k++) {
        for (let i = 0; i < count && constant; i++) if (differs(d[first + at + i], d[first + k * stride + at + i])) constant = false;
      }
      if (constant && interp === INTERP_CUBIC) {
        for (let k = 0; k < keys && constant; k++) {
          for (let i = 0; i < count; i++) if (Math.abs(d[first + k * stride + i]) > 1e-9 || Math.abs(d[first + k * stride + 2 * count + i]) > 1e-9) constant = false;
        }
      }
      if (constant) { for (let i = 0; i < count; i++) baseW[data.channelJoint[c] + i] = d[first + at + i]; continue; }
      list.push(c);
      tracks.add(track);
      for (let i = 0; i < count; i++) weightAnimated[data.channelJoint[c] + i] = 1;
    }
  }
  const m = list.length;
  const out = {
    wWeight: new Uint16Array(m), wCount: new Uint16Array(m), wInterp: new Uint8Array(m), wTrack: new Uint32Array(m), wFirst: new Uint32Array(m),
    weightAnimated,
  };
  list.forEach((c, i) => {
    out.wWeight[i] = data.channelJoint[c];
    out.wCount[i] = counts![c];
    out.wInterp[i] = data.channelInterpolation[c];
    out.wTrack[i] = data.channelTrack[c];
    out.wFirst[i] = data.channelFirstValue[c];
  });
  return out;
}

export function createSampledClip(skel: Skeleton, data: ClipData, options?: ClipOptions): AnimClip {
  const n = skel.jointCount;
  checkJoints(skel, data.name, data.channelJoint, data.channelPath, data.channelWeights);
  const { additive, baseT, baseR, baseS, baseW } = basePose(skel, data.name, options);
  const animatedList: number[] = [];
  const d = data.data;
  for (let c = 0; c < data.channelJoint.length; c++) {
    if (data.channelPath[c] === PATH_WEIGHTS || data.channelPath[c] >= PATH_MATERIAL_FIRST) continue;
    const path = data.channelPath[c], interp = data.channelInterpolation[c], size = valueSize(path);
    const track = data.channelTrack[c], keys = data.trackKeyCount[track], first = data.channelFirstValue[c];
    const stride = interp === INTERP_CUBIC ? size * 3 : size;
    const at = interp === INTERP_CUBIC ? size : 0; // value offset inside a key
    let constant = true;
    for (let k = 1; k < keys && constant; k++) {
      let same = 0, flipped = 0;
      for (let i = 0; i < size; i++) {
        // Exported constant channels differ by float noise (≤ 4e-7 seen); 1e-6 is far below any visible change.
        const a = d[first + at + i], b = d[first + k * stride + at + i], eps = CONSTANT_EPS * (Math.abs(a) > 1 ? Math.abs(a) : 1);
        if (Math.abs(a - b) <= eps) same++;
        if (Math.abs(a + b) <= eps) flipped++;
      }
      constant = same === size || (size === 4 && flipped === 4);
    }
    if (constant && interp === INTERP_CUBIC) {
      for (let k = 0; k < keys && constant; k++) {
        for (let i = 0; i < size; i++) {
          if (Math.abs(d[first + k * stride + i]) > 1e-9 || Math.abs(d[first + k * stride + 2 * size + i]) > 1e-9) constant = false;
        }
      }
    }
    if (keys === 0) continue;
    if (constant) writeBase(baseArray({ baseT, baseR, baseS }, path), data.channelJoint[c], size, d, first + at);
    else animatedList.push(c);
  }
  const m = animatedList.length;
  const chJoint = new Uint16Array(m), chPath = new Uint8Array(m), chInterp = new Uint8Array(m);
  const chCursor = new Uint32Array(m), chFirst = new Uint32Array(m);
  const animated = new Uint8Array(n);
  const tracks = new Set<number>();
  animatedList.forEach((c, i) => {
    chJoint[i] = data.channelJoint[c];
    chPath[i] = data.channelPath[c];
    chInterp[i] = data.channelInterpolation[c];
    chCursor[i] = data.channelTrack[c];
    chFirst[i] = data.channelFirstValue[c];
    animated[chJoint[i]] = 1;
    tracks.add(data.channelTrack[c]);
  });
  const w = weightChannels(skel, data, baseW, tracks);
  const trackCount = data.trackKeyCount.length;
  let duration = data.duration;
  if (!(duration >= 0)) duration = 0;
  return {
    name: data.name, duration, jointCount: n, encoding: ENCODING_SAMPLED, additive,
    baseT, baseR, baseS,
    channelCount: m, chJoint, chPath, chInterp, chCursor, chFirst, chKeys: EMPTY_U32,
    cursorCount: trackCount,
    activeTracks: Uint32Array.from([...tracks].sort((a, b) => a - b)),
    trackFirst: Uint32Array.from(data.trackFirstTime), trackKeys: Uint32Array.from(data.trackKeyCount), data: d,
    trackK: new Int32Array(trackCount), trackA: new Float64Array(trackCount), trackD: new Float64Array(trackCount),
    frameRate: 0, frameCount: 0, keyFrames: EMPTY_U16, keyValues: EMPTY_U16, ranges: EMPTY_F32,
    animated, scratch: new Float64Array(12), nlerp: data.rotationNlerp === true,
    baseW, weightChannelCount: w.wWeight.length, ...w,
  };
}

export function createReducedClip(skel: Skeleton, data: ReducedClipData, options?: ClipOptions): AnimClip {
  const n = skel.jointCount;
  checkJoints(skel, data.name, data.channelJoint);
  const { additive, baseT, baseR, baseS, baseW } = basePose(skel, data.name, options);
  const animatedList: number[] = [];
  const v = [0, 0, 0, 0];
  for (let c = 0; c < data.channelJoint.length; c++) {
    const path = data.channelPath[c];
    if (data.channelKind[c] === REDUCED_CONSTANT) {
      writeBase(baseArray({ baseT, baseR, baseS }, path), data.channelJoint[c], valueSize(path), data.channelRange, c * 6);
      continue;
    }
    if (data.channelKeyCount[c] >= 2) { animatedList.push(c); continue; }
    decodeKey(data.keyValues, data.channelFirstKey[c] * 3, path, data.channelRange, c * 6, v);
    writeBase(baseArray({ baseT, baseR, baseS }, path), data.channelJoint[c], valueSize(path), v, 0);
  }
  const m = animatedList.length;
  const chJoint = new Uint16Array(m), chPath = new Uint8Array(m), chInterp = new Uint8Array(m);
  const chCursor = new Uint32Array(m), chFirst = new Uint32Array(m), chKeys = new Uint32Array(m);
  const ranges = new Float32Array(m * 6);
  const animated = new Uint8Array(n);
  animatedList.forEach((c, i) => {
    chJoint[i] = data.channelJoint[c];
    chPath[i] = data.channelPath[c];
    chInterp[i] = data.channelKind[c] === REDUCED_STEP ? INTERP_STEP : INTERP_LINEAR;
    chCursor[i] = i;
    chFirst[i] = data.channelFirstKey[c];
    chKeys[i] = data.channelKeyCount[c];
    ranges.set(data.channelRange.subarray(c * 6, c * 6 + 6), i * 6);
    animated[chJoint[i]] = 1;
  });
  return {
    name: data.name, duration: Math.max(0, data.duration), jointCount: n, encoding: ENCODING_REDUCED, additive,
    baseT, baseR, baseS,
    channelCount: m, chJoint, chPath, chInterp, chCursor, chFirst, chKeys,
    cursorCount: m,
    activeTracks: EMPTY_U32, trackFirst: EMPTY_U32, trackKeys: EMPTY_U32, data: EMPTY_F32,
    trackK: new Int32Array(0), trackA: new Float64Array(0), trackD: new Float64Array(0),
    frameRate: data.frameRate, frameCount: data.frameCount, keyFrames: data.keyFrames, keyValues: data.keyValues, ranges,
    animated, scratch: new Float64Array(12), nlerp: true,
    // 'reduced-q16' clips never carry weights channels (pack-format CLIP_PATH_WEIGHTS).
    baseW, weightChannelCount: 0, wWeight: EMPTY_U16, wCount: EMPTY_U16, wInterp: EMPTY_U8,
    wTrack: EMPTY_U32, wFirst: EMPTY_U32, weightAnimated: new Uint8Array(skel.weightCount),
  };
}

/** Dequantises one reduced key (3 words at keyValues[k]) into out[0..3]. */
export function decodeKey(
  keyValues: Uint16Array, k: number, path: number, ranges: Float32Array, ro: number, out: { [i: number]: number }, oo = 0,
): void {
  const w0 = keyValues[k], w1 = keyValues[k + 1], w2 = keyValues[k + 2];
  if (path === PATH_ROTATION) {
    const i = (w0 >> 15) | ((w1 >> 15) << 1);
    const a = (w0 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
    const b = (w1 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
    const c = (w2 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
    const d2 = 1 - a * a - b * b - c * c;
    const d = d2 > 0 ? Math.sqrt(d2) : 0;
    if (i === 0) { out[oo] = d; out[oo + 1] = a; out[oo + 2] = b; out[oo + 3] = c; }
    else if (i === 1) { out[oo] = a; out[oo + 1] = d; out[oo + 2] = b; out[oo + 3] = c; }
    else if (i === 2) { out[oo] = a; out[oo + 1] = b; out[oo + 2] = d; out[oo + 3] = c; }
    else { out[oo] = a; out[oo + 1] = b; out[oo + 2] = c; out[oo + 3] = d; }
  } else {
    out[oo] = ranges[ro] + ranges[ro + 3] * (w0 * UNORM16);
    out[oo + 1] = ranges[ro + 1] + ranges[ro + 4] * (w1 * UNORM16);
    out[oo + 2] = ranges[ro + 2] + ranges[ro + 5] * (w2 * UNORM16);
  }
}

/**
 * Sets out[j] = 1 for every joint `clip` moves and leaves the other entries,
 * so one array can collect several clips: joints with an animated channel,
 * and joints a constant channel holds away from the rest pose (for an additive
 * clip, away from no difference). A channel that
 * never leaves it does not count (the packer drops those from
 * reduced clips). As a graph layer's mask (LayerDesc.mask) it makes the layer
 * own exactly the joints its clip animates, so several clips play on one
 * skeleton at once. Load time.
 */
export function clipMask(skel: Skeleton, clip: AnimClip, out: Float32Array = new Float32Array(skel.jointCount + skel.weightCount)): Float32Array {
  const n = skel.jointCount;
  if (clip.jointCount !== n) fail(`clipMask: clip '${clip.name}' was built for another skeleton (${clip.jointCount} joints, not ${n})`);
  if (out.length !== n + skel.weightCount) fail(`clipMask: the mask has ${out.length} entries for ${n} joints and ${skel.weightCount} morph weights`);
  // Morph weights after the joints: those a channel animates or a constant one holds away from rest.
  const add = clip.additive;
  for (let i = 0; i < skel.weightCount; i++) if (clip.weightAnimated[i] === 1 || differs(clip.baseW[i], add ? 0 : skel.restW[i])) out[n + i] = 1;
  const bt = clip.baseT, br = clip.baseR, bs = clip.baseS, rt = skel.restT, rr = skel.restR, rs = skel.restS;
  for (let j = 0; j < n; j++) {
    let moves = clip.animated[j] === 1;
    for (let i = j * 3; i < j * 3 + 3 && !moves; i++) moves = differs(bt[i], add ? 0 : rt[i]) || differs(bs[i], add ? 1 : rs[i]);
    if (!moves) {
      // q and −q are the same rotation.
      let same = true, flipped = true;
      for (let i = j * 4; i < j * 4 + 4; i++) {
        const r = add ? Number(i === j * 4 + 3) : rr[i];
        if (differs(br[i], r)) same = false;
        if (differs(br[i], -r)) flipped = false;
      }
      moves = !same && !flipped;
    }
    if (moves) out[j] = 1;
  }
  return out;
}

/** Further apart than the constant-channel tolerance (relative above 1). */
function differs(a: number, b: number): boolean {
  return Math.abs(a - b) > CONSTANT_EPS * (Math.abs(a) > 1 ? Math.abs(a) : 1);
}

/** One cursor per time track (sampled) or animated channel (reduced), all at key 0. */
export function createCursors(clip: AnimClip): Uint32Array {
  return new Uint32Array(Math.max(1, clip.cursorCount));
}

/** Largest k in [lo, hi] with times[f + k] <= ts[ti], or lo when none is. */
function searchF32(times: Float32Array, f: number, ts: ArrayLike<number>, ti: number, lo: number, hi: number): number {
  const t = ts[ti];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[f + mid] <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function searchU16(frames: Uint16Array, f: number, ts: ArrayLike<number>, ti: number, lo: number, hi: number): number {
  const t = ts[ti];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[f + mid] <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Key k in [0, n − 2] with times[k] ≤ t < times[k + 1] (clamped at both
 * ends), walking from cursor k. n ≥ 2.
 */
export function seekF32(times: Float32Array, f: number, n: number, k: number, t: number): number {
  SEEK[0] = t;
  return seekF32At(times, f, n, k, SEEK, 0);
}

export function seekU16(frames: Uint16Array, f: number, n: number, k: number, t: number): number {
  SEEK[0] = t;
  return seekU16At(frames, f, n, k, SEEK, 0);
}

/** seekF32 with the time read from ts[ti]. */
function seekF32At(times: Float32Array, f: number, n: number, k: number, ts: Float64Array, ti: number): number {
  const t = ts[ti];
  const last = n - 2;
  if (k > last) k = last;
  if (t >= times[f + k + 1]) {
    if (k === last) return last;
    for (let i = 0; i < 3; i++) {
      k++;
      if (k === last || t < times[f + k + 1]) return k;
    }
    return searchF32(times, f, ts, ti, k + 1, last);
  }
  if (t < times[f + k]) {
    if (k === 0) return 0;
    for (let i = 0; i < 3; i++) {
      k--;
      if (k === 0 || t >= times[f + k]) return k;
    }
    return searchF32(times, f, ts, ti, 0, k - 1);
  }
  return k;
}

function seekU16At(frames: Uint16Array, f: number, n: number, k: number, ts: Float64Array, ti: number): number {
  const t = ts[ti];
  const last = n - 2;
  if (k > last) k = last;
  if (t >= frames[f + k + 1]) {
    if (k === last) return last;
    for (let i = 0; i < 3; i++) {
      k++;
      if (k === last || t < frames[f + k + 1]) return k;
    }
    return searchU16(frames, f, ts, ti, k + 1, last);
  }
  if (t < frames[f + k]) {
    if (k === 0) return 0;
    for (let i = 0; i < 3; i++) {
      k--;
      if (k === 0 || t >= frames[f + k]) return k;
    }
    return searchU16(frames, f, ts, ti, 0, k - 1);
  }
  return k;
}

/**
 * Samples `clip` at `time` (clamped to [0, duration]) into `out`: the base
 * pose for every joint, then every animated channel whose joint has a
 * non-zero mask weight (mask null = all). Cursors advance in place.
 */
export function sampleClip(clip: AnimClip, cursors: Uint32Array, time: number, out: Pose, mask: Float32Array | null): void {
  SEEK[0] = time;
  sampleClipAt(clip, cursors, SEEK, 0, out, mask);
}

/** sampleClip with the time read from times[ti] (no boxed double argument). */
export function sampleClipAt(clip: AnimClip, cursors: Uint32Array, times: ArrayLike<number>, ti: number, out: Pose, mask: Float32Array | null): void {
  out.t.set(clip.baseT);
  out.r.set(clip.baseR);
  out.s.set(clip.baseS);
  if (out.w.length !== 0) out.w.set(clip.baseW);
  if (clip.channelCount === 0 && clip.weightChannelCount === 0) return;
  const time = times[ti];
  NOW[0] = time < 0 ? 0 : time > clip.duration ? clip.duration : time;
  if (clip.encoding === ENCODING_REDUCED) sampleReduced(clip, cursors, out, mask);
  else {
    sampleSampled(clip, cursors, out, mask);
    if (clip.weightChannelCount !== 0) sampleWeights(clip, out, mask);
  }
}

/**
 * The animated weights channels into out.w, from the key and factor sampleSampled found for their tracks; a
 * weight whose mask entry (jointCount + weight) is 0 or missing keeps the base. Step, linear, and cubic-spline
 * (Hermite with the key interval, as glTF defines) interpolation, as for translations.
 */
function sampleWeights(clip: AnimClip, out: Pose, mask: Float32Array | null): void {
  const d = clip.data, ow = out.w, first = clip.jointCount, trackK = clip.trackK, trackA = clip.trackA, trackD = clip.trackD;
  for (let c = 0, m = clip.weightChannelCount; c < m; c++) {
    const tr = clip.wTrack[c], n = clip.wCount[c], w0 = clip.wWeight[c], interp = clip.wInterp[c];
    const k = trackK[tr], a = trackA[tr];
    for (let i = 0; i < n; i++) {
      const wi = w0 + i;
      if (mask !== null && !(first + wi < mask.length && mask[first + wi] > 0)) continue;
      if (interp === INTERP_CUBIC) {
        // Key layout: n in-tangents, n values, n out-tangents.
        const k0 = clip.wFirst[c] + k * 3 * n, k1 = k0 + 3 * n;
        const td = trackD[tr], s2 = a * a, s3 = s2 * a;
        const h00 = 2 * s3 - 3 * s2 + 1, h10 = (s3 - 2 * s2 + a) * td, h01 = -2 * s3 + 3 * s2, h11 = (s3 - s2) * td;
        ow[wi] = h00 * d[k0 + n + i] + h10 * d[k0 + 2 * n + i] + h01 * d[k1 + n + i] + h11 * d[k1 + i];
        continue;
      }
      const k0 = clip.wFirst[c] + k * n + i;
      if (interp === INTERP_STEP) { ow[wi] = a >= 1 ? d[k0 + n] : d[k0]; continue; }
      ow[wi] = d[k0] + (d[k0 + n] - d[k0]) * a;
    }
  }
}

function sampleSampled(clip: AnimClip, cursors: Uint32Array, out: Pose, mask: Float32Array | null): void {
  const time = NOW[0];
  const d = clip.data, trackK = clip.trackK, trackA = clip.trackA, trackD = clip.trackD;
  const active = clip.activeTracks;
  for (let i = 0; i < active.length; i++) {
    // JavaScript callers can supply a clip without going through createClip.
    const index = active[i];
    if (typeof index !== 'number') continue;
    const tr = index >>> 0;
    if (tr !== index || tr >= clip.cursorCount) continue;
    const n = clip.trackKeys[tr], f = clip.trackFirst[tr];
    if (n < 2) { trackK[tr] = 0; trackA[tr] = 0; trackD[tr] = 0; continue; }
    let k = cursors[tr];
    if (!(k <= n - 2 && d[f + k] <= time && (time < d[f + k + 1] || k === n - 2))) {
      k = seekF32At(d, f, n, k, NOW, 0);
      cursors[tr] = k;
    }
    const t0 = d[f + k], t1 = d[f + k + 1];
    trackK[tr] = k;
    trackD[tr] = t1 - t0;
    trackA[tr] = time <= t0 ? 0 : time >= t1 || t1 <= t0 ? 1 : (time - t0) / (t1 - t0);
  }
  const ot = out.t, or = out.r, os = out.s, slerp = !clip.nlerp;
  const chJoint = clip.chJoint, chPath = clip.chPath, chInterp = clip.chInterp, chCursor = clip.chCursor, chFirst = clip.chFirst;
  for (let c = 0, m = clip.channelCount; c < m; c++) {
    const j = chJoint[c];
    if (mask !== null && !(mask[j] > 0)) continue;
    const tr = chCursor[c];
    const k = trackK[tr], a = trackA[tr];
    const path = chPath[c], interp = chInterp[c];
    if (path === PATH_ROTATION) {
      const o = j * 4;
      if (interp === INTERP_CUBIC) {
        // Key layout: in-tangent, value, out-tangent (4 floats each).
        const k0 = chFirst[c] + k * 12, k1 = k0 + 12;
        const td = trackD[tr], s2 = a * a, s3 = s2 * a;
        const h00 = 2 * s3 - 3 * s2 + 1, h10 = (s3 - 2 * s2 + a) * td, h01 = -2 * s3 + 3 * s2, h11 = (s3 - s2) * td;
        const x = h00 * d[k0 + 4] + h10 * d[k0 + 8] + h01 * d[k1 + 4] + h11 * d[k1];
        const y = h00 * d[k0 + 5] + h10 * d[k0 + 9] + h01 * d[k1 + 5] + h11 * d[k1 + 1];
        const z = h00 * d[k0 + 6] + h10 * d[k0 + 10] + h01 * d[k1 + 6] + h11 * d[k1 + 2];
        const w = h00 * d[k0 + 7] + h10 * d[k0 + 11] + h01 * d[k1 + 7] + h11 * d[k1 + 3];
        const l = x * x + y * y + z * z + w * w;
        const il = l > 0 ? 1 / Math.sqrt(l) : 0;
        or[o] = x * il; or[o + 1] = y * il; or[o + 2] = z * il; or[o + 3] = l > 0 ? w * il : 1;
        continue;
      }
      const k0 = chFirst[c] + k * 4;
      const ax = d[k0], ay = d[k0 + 1], az = d[k0 + 2], aw = d[k0 + 3];
      if (interp === INTERP_STEP || a <= 0) {
        if (interp === INTERP_STEP && a >= 1) { or[o] = d[k0 + 4]; or[o + 1] = d[k0 + 5]; or[o + 2] = d[k0 + 6]; or[o + 3] = d[k0 + 7]; }
        else { or[o] = ax; or[o + 1] = ay; or[o + 2] = az; or[o + 3] = aw; }
        continue;
      }
      let bx = d[k0 + 4], by = d[k0 + 5], bz = d[k0 + 6], bw = d[k0 + 7];
      let dot = ax * bx + ay * by + az * bz + aw * bw;
      if (dot < 0) { dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw; }
      let s0 = 1 - a, s1 = a;
      if (slerp && dot < SLERP_DOT) {
        const omega = Math.acos(dot), so = 1 / Math.sin(omega);
        s0 = Math.sin((1 - a) * omega) * so;
        s1 = Math.sin(a * omega) * so;
      }
      const x = s0 * ax + s1 * bx, y = s0 * ay + s1 * by, z = s0 * az + s1 * bz, w = s0 * aw + s1 * bw;
      const il = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
      or[o] = x * il; or[o + 1] = y * il; or[o + 2] = z * il; or[o + 3] = w * il;
      continue;
    }
    const target = path === PATH_TRANSLATION ? ot : os;
    const o = j * 3;
    if (interp === INTERP_CUBIC) {
      const k0 = chFirst[c] + k * 9, k1 = k0 + 9;
      const td = trackD[tr], s2 = a * a, s3 = s2 * a;
      const h00 = 2 * s3 - 3 * s2 + 1, h10 = (s3 - 2 * s2 + a) * td, h01 = -2 * s3 + 3 * s2, h11 = (s3 - s2) * td;
      target[o] = h00 * d[k0 + 3] + h10 * d[k0 + 6] + h01 * d[k1 + 3] + h11 * d[k1];
      target[o + 1] = h00 * d[k0 + 4] + h10 * d[k0 + 7] + h01 * d[k1 + 4] + h11 * d[k1 + 1];
      target[o + 2] = h00 * d[k0 + 5] + h10 * d[k0 + 8] + h01 * d[k1 + 5] + h11 * d[k1 + 2];
      continue;
    }
    const k0 = chFirst[c] + k * 3;
    if (interp === INTERP_STEP) {
      const kk = a >= 1 ? k0 + 3 : k0;
      target[o] = d[kk]; target[o + 1] = d[kk + 1]; target[o + 2] = d[kk + 2];
      continue;
    }
    const x0 = d[k0], y0 = d[k0 + 1], z0 = d[k0 + 2];
    target[o] = x0 + (d[k0 + 3] - x0) * a;
    target[o + 1] = y0 + (d[k0 + 4] - y0) * a;
    target[o + 2] = z0 + (d[k0 + 5] - z0) * a;
  }
}

function sampleReduced(clip: AnimClip, cursors: Uint32Array, out: Pose, mask: Float32Array | null): void {
  const last = clip.frameCount - 1;
  let fr = NOW[0] * clip.frameRate;
  if (fr > last) fr = last;
  SEEK[0] = fr;
  const frames = clip.keyFrames, values = clip.keyValues, ranges = clip.ranges;
  const ot = out.t, or = out.r, os = out.s;
  const chJoint = clip.chJoint, chPath = clip.chPath, chInterp = clip.chInterp, chFirst = clip.chFirst, chKeys = clip.chKeys;
  for (let c = 0, m = clip.channelCount; c < m; c++) {
    const j = chJoint[c];
    if (mask !== null && !(mask[j] > 0)) continue;
    const first = chFirst[c], n = chKeys[c];
    let k = cursors[c];
    if (!(k <= n - 2 && frames[first + k] <= fr && (fr < frames[first + k + 1] || k === n - 2))) {
      k = seekU16At(frames, first, n, k, SEEK, 0);
      cursors[c] = k;
    }
    const f0 = frames[first + k], f1 = frames[first + k + 1];
    let a = fr <= f0 ? 0 : fr >= f1 ? 1 : (fr - f0) / (f1 - f0);
    if (chInterp[c] === INTERP_STEP) a = a >= 1 ? 1 : 0;
    const v = (first + k) * 3;
    if (chPath[c] === PATH_ROTATION) {
      let w0 = values[v], w1 = values[v + 1], w2 = values[v + 2];
      let i = (w0 >> 15) | ((w1 >> 15) << 1);
      let p = (w0 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
      let q = (w1 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
      let r = (w2 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
      let s2 = 1 - p * p - q * q - r * r;
      let s = s2 > 0 ? Math.sqrt(s2) : 0;
      let ax: number, ay: number, az: number, aw: number;
      if (i === 0) { ax = s; ay = p; az = q; aw = r; }
      else if (i === 1) { ax = p; ay = s; az = q; aw = r; }
      else if (i === 2) { ax = p; ay = q; az = s; aw = r; }
      else { ax = p; ay = q; az = r; aw = s; }
      const o = j * 4;
      if (a <= 0) { or[o] = ax; or[o + 1] = ay; or[o + 2] = az; or[o + 3] = aw; continue; }
      w0 = values[v + 3]; w1 = values[v + 4]; w2 = values[v + 5];
      i = (w0 >> 15) | ((w1 >> 15) << 1);
      p = (w0 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
      q = (w1 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
      r = (w2 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
      s2 = 1 - p * p - q * q - r * r;
      s = s2 > 0 ? Math.sqrt(s2) : 0;
      let bx: number, by: number, bz: number, bw: number;
      if (i === 0) { bx = s; by = p; bz = q; bw = r; }
      else if (i === 1) { bx = p; by = s; bz = q; bw = r; }
      else if (i === 2) { bx = p; by = q; bz = s; bw = r; }
      else { bx = p; by = q; bz = r; bw = s; }
      if (a >= 1) { or[o] = bx; or[o + 1] = by; or[o + 2] = bz; or[o + 3] = bw; continue; }
      const kb = ax * bx + ay * by + az * bz + aw * bw < 0 ? -a : a, ka = 1 - a;
      const x = ax * ka + bx * kb, y = ay * ka + by * kb, z = az * ka + bz * kb, w = aw * ka + bw * kb;
      const il = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
      or[o] = x * il; or[o + 1] = y * il; or[o + 2] = z * il; or[o + 3] = w * il;
      continue;
    }
    const target = chPath[c] === PATH_TRANSLATION ? ot : os;
    const o = j * 3, ro = c * 6;
    const ox = ranges[ro], oy = ranges[ro + 1], oz = ranges[ro + 2];
    const sx = ranges[ro + 3] * UNORM16, sy = ranges[ro + 4] * UNORM16, sz = ranges[ro + 5] * UNORM16;
    const x0 = values[v], y0 = values[v + 1], z0 = values[v + 2];
    if (a <= 0) {
      target[o] = ox + sx * x0; target[o + 1] = oy + sy * y0; target[o + 2] = oz + sz * z0;
      continue;
    }
    target[o] = ox + sx * (x0 + (values[v + 3] - x0) * a);
    target[o + 1] = oy + sy * (y0 + (values[v + 4] - y0) * a);
    target[o + 2] = oz + sz * (z0 + (values[v + 5] - z0) * a);
  }
}

/**
 * Value of one joint channel at `time` without cursors (binary search), into
 * out[o..]: 3 floats for translation/scale, 4 for rotation. Joints the clip
 * does not animate give the base pose. For root motion and reference poses.
 */
export function sampleJointChannel(clip: AnimClip, joint: number, path: number, time: number, out: { [i: number]: number }, o: number): void {
  SEEK[0] = time;
  sampleJointChannelAt(clip, joint, path, SEEK, 0, out, o);
}

/** sampleJointChannel with the time read from times[ti]. */
export function sampleJointChannelAt(clip: AnimClip, joint: number, path: number, times: ArrayLike<number>, ti: number, out: { [i: number]: number }, o: number): void {
  const time = times[ti];
  const size = valueSize(path);
  const base = baseArray(clip, path);
  for (let i = 0; i < size; i++) out[o + i] = base[joint * size + i];
  if (!clip.animated[joint]) return;
  const t = time < 0 ? 0 : time > clip.duration ? clip.duration : time;
  for (let c = 0; c < clip.channelCount; c++) {
    if (clip.chJoint[c] !== joint || clip.chPath[c] !== path) continue;
    const tmp = clip.scratch;
    if (clip.encoding === ENCODING_REDUCED) {
      const n = clip.chKeys[c], first = clip.chFirst[c];
      const fr = Math.min(t * clip.frameRate, clip.frameCount - 1);
      tmp[9] = fr;
      const k = searchU16(clip.keyFrames, first, tmp, 9, 0, n - 2);
      const f0 = clip.keyFrames[first + k], f1 = clip.keyFrames[first + k + 1];
      let a = fr <= f0 ? 0 : fr >= f1 ? 1 : (fr - f0) / (f1 - f0);
      if (clip.chInterp[c] === INTERP_STEP) a = a >= 1 ? 1 : 0;
      decodeKey(clip.keyValues, (first + k) * 3, path, clip.ranges, c * 6, tmp, 0);
      decodeKey(clip.keyValues, (first + k + 1) * 3, path, clip.ranges, c * 6, tmp, 4);
      tmp[8] = a;
      mixInto(out, o, tmp, size, false);
      return;
    }
    const tr = clip.chCursor[c], n = clip.trackKeys[tr], f = clip.trackFirst[tr], d = clip.data;
    tmp[9] = t;
    const k = n < 2 ? 0 : searchF32(d, f, tmp, 9, 0, n - 2);
    const t0 = d[f + k], t1 = n < 2 ? t0 : d[f + k + 1];
    const a = n < 2 || t <= t0 ? 0 : t >= t1 || t1 <= t0 ? 1 : (t - t0) / (t1 - t0);
    const interp = clip.chInterp[c];
    if (interp === INTERP_CUBIC) {
      const k0 = clip.chFirst[c] + k * size * 3, k1 = k0 + size * 3, td = t1 - t0, s2 = a * a, s3 = s2 * a;
      const h00 = 2 * s3 - 3 * s2 + 1, h10 = (s3 - 2 * s2 + a) * td, h01 = -2 * s3 + 3 * s2, h11 = (s3 - s2) * td;
      let l = 0;
      for (let i = 0; i < size; i++) {
        const v = h00 * d[k0 + size + i] + h10 * d[k0 + 2 * size + i] + h01 * d[k1 + size + i] + h11 * d[k1 + i];
        out[o + i] = v;
        l += v * v;
      }
      if (size === 4 && l > 0) { const il = 1 / Math.sqrt(l); for (let i = 0; i < 4; i++) out[o + i] *= il; }
      return;
    }
    const k0 = clip.chFirst[c] + k * size;
    for (let i = 0; i < size; i++) { tmp[i] = d[k0 + i]; tmp[4 + i] = d[k0 + size + i]; }
    tmp[8] = interp === INTERP_STEP ? (a >= 1 ? 1 : 0) : a;
    mixInto(out, o, tmp, size, size === 4 && interp === INTERP_LINEAR && !clip.nlerp);
    return;
  }
}

/** out = mix(v[0..4), v[4..8), v[8]) for 3-vectors or quaternions (shortest path; slerp when `slerp`, else nlerp). */
function mixInto(out: { [i: number]: number }, o: number, v: Float64Array, size: number, slerp: boolean): void {
  const a = v, ao = 0, b = v, bo = 4, t = v[8];
  if (size === 3) {
    for (let i = 0; i < 3; i++) out[o + i] = a[ao + i] + (b[bo + i] - a[ao + i]) * t;
    return;
  }
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3];
  let bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) { dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  let s0 = 1 - t, s1 = t;
  if (slerp && dot < SLERP_DOT) {
    const omega = Math.acos(Math.min(1, dot)), so = 1 / Math.sin(omega);
    s0 = Math.sin((1 - t) * omega) * so;
    s1 = Math.sin(t * omega) * so;
  }
  const x = s0 * ax + s1 * bx, y = s0 * ay + s1 * by, z = s0 * az + s1 * bz, w = s0 * aw + s1 * bw;
  const l = Math.sqrt(x * x + y * y + z * z + w * w);
  const il = l > 0 ? 1 / l : 0;
  out[o] = x * il; out[o + 1] = y * il; out[o + 2] = z * il; out[o + 3] = l > 0 ? w * il : 1;
}

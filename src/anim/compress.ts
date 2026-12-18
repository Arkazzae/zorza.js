// Clip compression for the packer ('sampled-f32' → 'reduced-q16'), pure and
// deterministic so it also runs at load time (and in tests).
//
//   1. Resample every channel the source animates on a uniform frame grid
//      (the source key rate when its keys are uniform) with the runtime sampler,
//      so the reference is exactly what the uncompressed clip plays.
//   2. Per channel, with a local tolerance τ derived from the model-space
//      tolerance and the joint's lever arm (rotation, scale: tol / reach;
//      translation: tol): drop it when it never leaves the rest pose by more
//      than τ, store one key when it never leaves its midpoint by more than τ,
//      otherwise keep the fewest frames such that linear (nlerp) interpolation
//      of the *quantised* kept keys stays within τ of every source frame.
//   3. Decode the result with the runtime sampler, run the hierarchy and
//      measure, at every frame and every half frame, the model-space distance
//      of every joint and of three points `shellDistance` around it (so a
//      joint's own rotation counts even at leaves). Joints over the tolerance
//      tighten τ of every channel on their ancestor chain; repeat.
// The error therefore accumulates through the real hierarchy, as the runtime
// sees it, instead of being bounded per channel.
//
// Quantisation: rotations smallest-three in 48 bits, translations and scales
// 16 bits per component over the channel's range. Key times are u16 frames.
//
// This module imports the pure pack-format quantisers so packer and reader
// agree bit for bit; it is a load-time/tool module, not part of the frame path.

import { EngineError } from '../core/assert.ts';
import {
  REDUCED_KIND_CONSTANT, REDUCED_KIND_LINEAR, REDUCED_KIND_STEP, clipSectionLayout, dequantizeQuat48, dequantizeUnorm16, encodeReducedClipSection,
  quantizeQuat48, quantizeUnorm16, reducedClipSectionLayout, type ReducedClipFields,
} from '../asset/pack-format.ts';
import type { ClipData } from '../asset/pack-reader.ts';
import { createSkeleton, type Skeleton, type SkeletonInput } from './skeleton.ts';
import { createPose, type Pose } from './pose.ts';
import { createCursors, createReducedClip, createSampledClip, sampleClip, INTERP_STEP, PATH_ROTATION } from './clip.ts';
import { computeModel } from './skinning.ts';

export interface CompressOptions {
  /** Largest model-space error of any joint or shell point, in metres (default 0.0002 = 0.2 mm). */
  tolerance?: number;
  /** Radius of the points measured around each joint, in metres (default 0.03). */
  shellDistance?: number;
  /** Key grid in frames per second (default: the source key rate when uniform, else 30). */
  frameRate?: number;
  /** Tightening rounds before giving up (default 40). */
  maxIterations?: number;
}

export interface CompressionReport {
  name: string;
  frameRate: number;
  frameCount: number;
  /** Source channels, and how they were stored. */
  channels: number;
  dropped: number;
  constant: number;
  animated: number;
  keys: number;
  /** Section bytes before (sampled-f32) and after (reduced-q16), uncompressed by deflate. */
  rawBytes: number;
  bytes: number;
  /** Largest model-space error (m) over joints, shell points, frames and half frames, and where. */
  maxError: number;
  maxErrorJoint: string;
  maxErrorTime: number;
  /** Largest error per joint (m). */
  jointError: Float32Array;
  tolerance: number;
  iterations: number;
  /** True when the tolerance was met. */
  withinTolerance: boolean;
}

export interface CompressedClip {
  fields: ReducedClipFields;
  bytes: Uint8Array;
  report: CompressionReport;
}

interface Channel {
  joint: number;
  path: number;
  step: boolean;
  size: number;
  /** Source values per frame (size per frame). */
  values: Float64Array;
  /** Translation/scale quantisation range. */
  offset: Float64Array;
  scale: Float64Array;
  /** Quantised words and their dequantised values per frame. */
  words: Uint16Array;
  dq: Float64Array;
  /** Lever arm used to turn the model-space tolerance into a channel tolerance. */
  lever: number;
  /** Tolerance multiplier, tightened by the error loop. */
  factor: number;
  /** Result: −1 dropped, 1 constant (constValue / constWords), 2 keyed (frames). */
  mode: number;
  constValue: Float64Array;
  frames: number[];
}

function detectFrameRate(clip: ClipData): number {
  const d = clip.data;
  let best = 0;
  for (let t = 0; t < clip.trackKeyCount.length; t++) {
    const n = clip.trackKeyCount[t], f = clip.trackFirstTime[t];
    if (n < 3) continue;
    let minStep = Infinity;
    for (let k = 1; k < n; k++) { const s = d[f + k] - d[f + k - 1]; if (s > 1e-6 && s < minStep) minStep = s; }
    if (!(minStep < Infinity)) continue;
    const rate = Math.round(1 / minStep);
    if (!(rate > 0 && rate <= 1000)) return 0;
    for (let k = 0; k < n; k++) {
      const x = d[f + k] * rate;
      if (Math.abs(x - Math.round(x)) > 1e-2) return 0;
    }
    if (best !== 0 && best !== rate) return Math.max(best, rate) % Math.min(best, rate) === 0 ? Math.max(best, rate) : 0;
    best = rate;
  }
  return best;
}

const F32 = new Float32Array(1), F32_BITS = new Uint32Array(F32.buffer);

/** The next float32 above a positive finite one. */
function nextFloat32(x: number): number {
  F32[0] = x;
  F32_BITS[0]++;
  return F32[0];
}

/**
 * Rotation angle between two unit quaternions from the chord (|a − b| or |a + b|):
 * 4·asin(chord / 2). Stable for tiny angles, unlike acos of the dot product,
 * which f32-rounded inputs push past 1.
 */
function angleBetween(ax: number, ay: number, az: number, aw: number, bx: number, by: number, bz: number, bw: number): number {
  const m = (ax - bx) * (ax - bx) + (ay - by) * (ay - by) + (az - bz) * (az - bz) + (aw - bw) * (aw - bw);
  const p = (ax + bx) * (ax + bx) + (ay + by) * (ay + by) + (az + bz) * (az + bz) + (aw + bw) * (aw + bw);
  const c = Math.sqrt(m < p ? m : p) * 0.5;
  return 4 * Math.asin(c > 1 ? 1 : c);
}

/** Distance between values (rotation: angle; translation: euclidean; scale: largest component). */
function valueDistance(path: number, a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number): number {
  if (path === PATH_ROTATION) return angleBetween(a[ao], a[ao + 1], a[ao + 2], a[ao + 3], b[bo], b[bo + 1], b[bo + 2], b[bo + 3]);
  const x = a[ao] - b[bo], y = a[ao + 1] - b[bo + 1], z = a[ao + 2] - b[bo + 2];
  if (path === 0) return Math.sqrt(x * x + y * y + z * z);
  return Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
}

const mix = new Float64Array(4);

/** Linear (nlerp for rotations) between dq values of frames a and b at u, into mix. */
function interpolate(ch: Channel, a: number, b: number, u: number): void {
  const s = ch.size, dq = ch.dq, ao = a * s, bo = b * s;
  if (s === 3) {
    for (let i = 0; i < 3; i++) mix[i] = dq[ao + i] + (dq[bo + i] - dq[ao + i]) * u;
    return;
  }
  const d = dq[ao] * dq[bo] + dq[ao + 1] * dq[bo + 1] + dq[ao + 2] * dq[bo + 2] + dq[ao + 3] * dq[bo + 3];
  const k = d < 0 ? -u : u, ka = 1 - u;
  let l = 0;
  for (let i = 0; i < 4; i++) { mix[i] = dq[ao + i] * ka + dq[bo + i] * k; l += mix[i] * mix[i]; }
  const il = 1 / Math.sqrt(l);
  for (let i = 0; i < 4; i++) mix[i] *= il;
}

/** Keyed frames such that interpolating the quantised keys stays within tau of every source frame. */
function reduceFrames(ch: Channel, frameCount: number, tau: number): number[] {
  const s = ch.size;
  const frames = [0];
  if (ch.step) {
    let held = 0;
    for (let f = 1; f < frameCount; f++) {
      if (valueDistance(ch.path, ch.dq, held * s, ch.values, f * s) > tau) {
        frames.push(f);
        held = f;
      }
    }
    return frames;
  }
  let a = 0;
  while (a < frameCount - 1) {
    let b = a + 1;
    while (b + 1 < frameCount) {
      const c = b + 1;
      let ok = true;
      for (let f = a + 1; f < c && ok; f++) {
        interpolate(ch, a, c, (f - a) / (c - a));
        if (valueDistance(ch.path, mix, 0, ch.values, f * s) > tau) ok = false;
      }
      if (!ok) break;
      b = c;
    }
    frames.push(b);
    a = b;
  }
  return frames;
}

/** Classifies and reduces one channel for its current tolerance. */
function encodeChannel(ch: Channel, skel: Skeleton, frameCount: number, tolerance: number): void {
  const tau = (tolerance * ch.factor) / ch.lever;
  const s = ch.size, v = ch.values;
  const rest = ch.path === 0 ? skel.restT : ch.path === PATH_ROTATION ? skel.restR : skel.restS;
  let restDist = 0;
  for (let f = 0; f < frameCount; f++) restDist = Math.max(restDist, valueDistance(ch.path, v, f * s, rest, ch.joint * s));
  if (restDist <= tau) { ch.mode = -1; return; }
  // Constant: the midpoint (translation/scale) or the normalised mean (rotation), stored as f32.
  const c = ch.constValue;
  if (s === 3) {
    for (let i = 0; i < 3; i++) {
      let lo = Infinity, hi = -Infinity;
      for (let f = 0; f < frameCount; f++) { lo = Math.min(lo, v[f * 3 + i]); hi = Math.max(hi, v[f * 3 + i]); }
      c[i] = Math.fround((lo + hi) / 2);
    }
  } else {
    let x = 0, y = 0, z = 0, w = 0;
    for (let f = 0; f < frameCount; f++) {
      const o = f * 4, sg = v[o] * v[0] + v[o + 1] * v[1] + v[o + 2] * v[2] + v[o + 3] * v[3] < 0 ? -1 : 1;
      x += v[o] * sg; y += v[o + 1] * sg; z += v[o + 2] * sg; w += v[o + 3] * sg;
    }
    const l = Math.hypot(x, y, z, w);
    c[0] = Math.fround(x / l); c[1] = Math.fround(y / l); c[2] = Math.fround(z / l); c[3] = Math.fround(w / l);
  }
  let constDist = 0;
  for (let f = 0; f < frameCount; f++) constDist = Math.max(constDist, valueDistance(ch.path, v, f * s, c, 0));
  if (constDist <= tau) { ch.mode = 1; return; }
  ch.mode = 2;
  ch.frames = reduceFrames(ch, frameCount, tau);
  // A held STEP key can fit even when the midpoint or mean did not.
  // Keep the exact value tested by the reducer in the constant channel.
  if (ch.frames.length === 1) {
    ch.mode = 1;
    for (let i = 0; i < s; i++) c[i] = ch.dq[i];
  }
}

/** Quantised words and dequantised values of every frame for an animated channel. */
function quantizeChannel(ch: Channel, frameCount: number): void {
  const s = ch.size, v = ch.values;
  if (s === 4) {
    for (let f = 0; f < frameCount; f++) {
      quantizeQuat48(v[f * 4], v[f * 4 + 1], v[f * 4 + 2], v[f * 4 + 3], ch.words, f * 3);
      dequantizeQuat48(ch.words[f * 3], ch.words[f * 3 + 1], ch.words[f * 3 + 2], ch.dq, f * 4);
    }
    return;
  }
  for (let i = 0; i < 3; i++) {
    let lo = Infinity, hi = -Infinity;
    for (let f = 0; f < frameCount; f++) { lo = Math.min(lo, v[f * 3 + i]); hi = Math.max(hi, v[f * 3 + i]); }
    ch.offset[i] = Math.fround(lo);
    ch.scale[i] = Math.fround(hi - Math.fround(lo));
    // The stored scale is f32; make sure the top of the range is still reachable.
    if (ch.offset[i] + ch.scale[i] < hi) ch.scale[i] = Math.fround(ch.scale[i] * (1 + 1e-7) + 1e-9);
  }
  for (let f = 0; f < frameCount; f++) {
    for (let i = 0; i < 3; i++) {
      const q = quantizeUnorm16(v[f * 3 + i], ch.offset[i], ch.scale[i]);
      ch.words[f * 3 + i] = q;
      ch.dq[f * 3 + i] = Math.fround(dequantizeUnorm16(q, ch.offset[i], ch.scale[i]));
    }
  }
}

function buildFields(channels: Channel[], frameRate: number, frameCount: number): ReducedClipFields {
  const kept = channels.filter((c) => c.mode > 0);
  let keyCount = 0;
  for (const c of kept) keyCount += c.mode === 1 ? 0 : c.frames.length;
  const n = kept.length;
  const f: ReducedClipFields = {
    frameRate, frameCount,
    channelJoint: new Uint16Array(n), channelPath: new Uint8Array(n), channelKind: new Uint8Array(n),
    channelKeyCount: new Uint32Array(n), channelFirstKey: new Uint32Array(n), channelRange: new Float32Array(6 * n),
    keyFrames: new Uint16Array(keyCount), keyValues: new Uint16Array(3 * keyCount),
  };
  let k = 0;
  kept.forEach((c, i) => {
    f.channelJoint[i] = c.joint;
    f.channelPath[i] = c.path;
    f.channelKind[i] = c.mode === 1 ? REDUCED_KIND_CONSTANT : c.step ? REDUCED_KIND_STEP : REDUCED_KIND_LINEAR;
    f.channelFirstKey[i] = k;
    if (c.mode === 1) {
      f.channelKeyCount[i] = 0;
      for (let a = 0; a < c.size; a++) f.channelRange[i * 6 + a] = c.constValue[a];
      return;
    }
    f.channelKeyCount[i] = c.frames.length;
    if (c.size === 3) for (let a = 0; a < 3; a++) { f.channelRange[i * 6 + a] = c.offset[a]; f.channelRange[i * 6 + 3 + a] = c.scale[a]; }
    for (const fr of c.frames) {
      f.keyFrames[k] = fr;
      f.keyValues[k * 3] = c.words[fr * 3]; f.keyValues[k * 3 + 1] = c.words[fr * 3 + 1]; f.keyValues[k * 3 + 2] = c.words[fr * 3 + 2];
      k++;
    }
  });
  return f;
}

/** Model-space positions of every joint and its three shell points: 12 floats per joint. */
function measurePoints(skel: Skeleton, model: Float64Array, shell: number, out: Float64Array, o: number): void {
  for (let j = 0; j < skel.jointCount; j++) {
    const m = j * 12, p = o + j * 12;
    const x = model[m + 3], y = model[m + 7], z = model[m + 11];
    out[p] = x; out[p + 1] = y; out[p + 2] = z;
    for (let axis = 0; axis < 3; axis++) {
      const cx = model[m + axis], cy = model[m + 4 + axis], cz = model[m + 8 + axis];
      const l = Math.hypot(cx, cy, cz);
      const k = l > 0 ? shell / l : 0;
      out[p + 3 + axis * 3] = x + cx * k; out[p + 4 + axis * 3] = y + cy * k; out[p + 5 + axis * 3] = z + cz * k;
    }
  }
}

/**
 * Compresses one sampled clip for `skeleton` (the pack reader's SkeletonData,
 * or any SkeletonInput). Returns the 'reduced-q16' fields, the encoded section
 * and a report with sizes and the measured error. A candidate that exceeds
 * the requested tolerance is returned with `report.withinTolerance` set to false.
 */
export function compressClip(skeleton: SkeletonInput | Skeleton, clip: ClipData, options: CompressOptions = {}): CompressedClip {
  const skel = 'restT' in skeleton ? skeleton : createSkeleton(skeleton);
  const n = skel.jointCount;
  const tolerance = options.tolerance ?? 0.0002;
  const shell = options.shellDistance ?? 0.03;
  const duration = Math.max(0, clip.duration);
  let frameRate = options.frameRate ?? detectFrameRate(clip);
  if (!(frameRate > 0)) frameRate = 30;
  let frameCount = Math.max(1, Math.round(duration * frameRate) + 1);
  if (frameCount > 65536) throw new EngineError(`clip '${clip.name}': ${frameCount} frames exceed the u16 key grid; lower frameRate`);
  if (frameCount > 1 && Math.abs((frameCount - 1) / frameRate - duration) > 1e-6) frameRate = (frameCount - 1) / duration;
  frameRate = Math.fround(frameRate);
  if (frameCount > 1) {
    // Keep the last frame exactly at the duration with the f32 rate the section stores.
    while ((frameCount - 1) / frameRate > duration + 1e-6 && frameCount > 2) frameCount--;
    // The runtime clamps time to the duration and takes the frame as time · rate (sampleReduced). That
    // product must reach the last frame: a step channel shows a key only from its own frame on, so one
    // that changes on the last frame would never show its last value, and a clip held at its end would
    // hold the wrong pose. Durations come from f32 key times and the rate is stored as f32, which leaves
    // the product a hair short about every other time; the rate then goes up by single f32 steps.
    while (duration * frameRate < frameCount - 1) frameRate = nextFloat32(frameRate);
  }

  const src = createSampledClip(skel, clip);
  const cursors = createCursors(src);
  // Reference: local values per frame, and measured points at frames and half frames.
  const evalCount = frameCount > 1 ? 2 * frameCount - 1 : 1;
  // A 1 µs nudge: source key times are f32, so a key meant for a frame is often
  // stored a hair after it, and a step channel would otherwise change a frame late.
  const evalTime = (e: number): number => Math.min(duration, e / (2 * frameRate) + 1e-6);
  const pose = createPose(n);
  const model = new Float64Array(12 * n);
  const ref = new Float64Array(evalCount * n * 12);
  const local: Pose[] = [];
  for (let e = 0; e < evalCount; e++) {
    sampleClip(src, cursors, evalTime(e), pose, null);
    if (e % 2 === 0) {
      const p = createPose(n);
      p.t.set(pose.t); p.r.set(pose.r); p.s.set(pose.s);
      local.push(p);
    }
    computeModel(skel, pose, model);
    measurePoints(skel, model, shell, ref, e * n * 12);
  }

  // Channels the source animates (each joint/path once), sorted by joint then path.
  const seen = new Set<number>();
  const list: { joint: number; path: number; step: boolean }[] = [];
  for (let c = 0; c < clip.channelJoint.length; c++) {
    const key = clip.channelJoint[c] * 4 + clip.channelPath[c];
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ joint: clip.channelJoint[c], path: clip.channelPath[c], step: clip.channelInterpolation[c] === INTERP_STEP });
  }
  list.sort((a, b) => a.joint - b.joint || a.path - b.path);
  const channels: Channel[] = list.map(({ joint, path, step }) => {
    const size = path === PATH_ROTATION ? 4 : 3;
    const values = new Float64Array(frameCount * size);
    for (let f = 0; f < frameCount; f++) {
      const p = local[f], arr = path === 0 ? p.t : path === PATH_ROTATION ? p.r : p.s;
      for (let i = 0; i < size; i++) values[f * size + i] = arr[joint * size + i];
    }
    // Unit length in f64, and consecutive keys in one hemisphere so interpolation never takes the long way.
    if (size === 4) {
      for (let f = 0; f < frameCount; f++) {
        const o = f * 4, l = Math.hypot(values[o], values[o + 1], values[o + 2], values[o + 3]);
        for (let i = 0; i < 4; i++) values[o + i] /= l;
      }
      for (let f = 1; f < frameCount; f++) {
        const o = f * 4, q = o - 4;
        if (values[o] * values[q] + values[o + 1] * values[q + 1] + values[o + 2] * values[q + 2] + values[o + 3] * values[q + 3] < 0) {
          for (let i = 0; i < 4; i++) values[o + i] = -values[o + i];
        }
      }
    }
    const ch: Channel = {
      joint, path, step, size, values,
      offset: new Float64Array(3), scale: new Float64Array(3),
      words: new Uint16Array(frameCount * 3), dq: new Float64Array(frameCount * size),
      lever: path === 0 ? 1 : Math.max(shell, skel.reach[joint] + shell),
      factor: 1, mode: 0, constValue: new Float64Array(4), frames: [],
    };
    quantizeChannel(ch, frameCount);
    return ch;
  });

  // Error loop.
  const maxIterations = options.maxIterations ?? 40;
  const jointError = new Float32Array(n);
  let fields: ReducedClipFields | null = null;
  let iterations = 0, maxError = 0, maxJoint = 0, maxTime = 0;
  const parents = skel.parents;
  const channelsOf: number[][] = Array.from({ length: n }, () => []);
  channels.forEach((c, i) => channelsOf[c.joint].push(i));
  for (;;) {
    iterations++;
    for (const ch of channels) encodeChannel(ch, skel, frameCount, tolerance);
    fields = buildFields(channels, frameRate, frameCount);
    const decoded = createReducedClip(skel, { ...fields, name: clip.name, skeleton: 0, duration });
    const dc = createCursors(decoded);
    jointError.fill(0);
    maxError = 0;
    for (let e = 0; e < evalCount; e++) {
      sampleClip(decoded, dc, evalTime(e), pose, null);
      computeModel(skel, pose, model);
      const ro = e * n * 12;
      for (let j = 0; j < n; j++) {
        const m = j * 12;
        const x = model[m + 3], y = model[m + 7], z = model[m + 11];
        let err = Math.hypot(x - ref[ro + j * 12], y - ref[ro + j * 12 + 1], z - ref[ro + j * 12 + 2]);
        for (let axis = 0; axis < 3; axis++) {
          const cx = model[m + axis], cy = model[m + 4 + axis], cz = model[m + 8 + axis];
          const l = Math.hypot(cx, cy, cz), k = l > 0 ? shell / l : 0;
          const p = ro + j * 12 + 3 + axis * 3;
          err = Math.max(err, Math.hypot(x + cx * k - ref[p], y + cy * k - ref[p + 1], z + cz * k - ref[p + 2]));
        }
        if (err > jointError[j]) jointError[j] = err;
        if (err > maxError) { maxError = err; maxJoint = j; maxTime = evalTime(e); }
      }
    }
    if (maxError <= tolerance || iterations >= maxIterations) break;
    // Tighten every channel on the chain of each joint over the tolerance.
    const tighten = new Uint8Array(n);
    for (let j = 0; j < n; j++) {
      if (!(jointError[j] > tolerance)) continue;
      for (let a = j; a >= 0; a = parents[a]) tighten[a] = 1;
    }
    for (let j = 0; j < n; j++) if (tighten[j]) for (const i of channelsOf[j]) channels[i].factor *= 0.6;
  }
  const f = fields as ReducedClipFields;
  const bytes = encodeReducedClipSection(f);
  const rawBytes = clipSectionLayout(clip.trackKeyCount.length, clip.channelJoint.length).dataByteOffset + clip.data.length * 4;
  return {
    fields: f, bytes,
    report: {
      name: clip.name, frameRate, frameCount,
      channels: channels.length,
      dropped: channels.filter((c) => c.mode === -1).length,
      constant: channels.filter((c) => c.mode === 1).length,
      animated: channels.filter((c) => c.mode === 2).length,
      keys: f.keyFrames.length,
      rawBytes, bytes: bytes.length,
      maxError, maxErrorJoint: skel.names[maxJoint], maxErrorTime: maxTime, jointError,
      tolerance, iterations, withinTolerance: maxError <= tolerance,
    },
  };
}

export { reducedClipSectionLayout };

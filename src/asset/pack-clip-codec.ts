// The 'reduced-q16' clip codec of the pack format, re-exported by pack-format.ts. The packer's clip compressor
// (src/anim/compress.ts) encodes with it and the reader decodes with it, bit for bit alike.

import { alignUp, PackError } from './pack-codec.ts';
import type { NumericOut } from './pack-codec.ts';

// ---------------------------------------------------------------------------
// 'reduced-q16' clips: keyframe-reduced, quantised tracks (written by the
// packer's clip compressor, src/anim/compress.ts). Every stored channel has
// its own keys on a uniform frame grid (key time = frame / frameRate), so a
// per-channel cursor advances in O(1). Channels the compressor found equal to
// the rest pose are not stored; constant channels store their value as f32 in
// the channel range and have no keys.

export const CLIP_ENCODING_REDUCED_Q16 = 'reduced-q16';
/** Channel kinds: linear (nlerp for rotations) or step between kept keys, or constant (no keys). */
export const REDUCED_KIND_LINEAR = 0;
export const REDUCED_KIND_STEP = 1;
export const REDUCED_KIND_CONSTANT = 2;
/** Rotations are stored as the three smallest components in 15 bits each, over ±1/√2. */
export const QUAT48_STEPS = 32767;
const QUAT48_RANGE = Math.SQRT1_2;
const QUAT48_SCALE = (2 * QUAT48_RANGE) / QUAT48_STEPS;

export interface ReducedClipFields {
  /** Frames per second of the key grid. */
  frameRate: number;
  /** Frames 0 … frameCount − 1; the last one is at the clip duration. */
  frameCount: number;
  channelJoint: Uint16Array;
  /** 0 translation, 1 rotation, 2 scale. */
  channelPath: Uint8Array;
  /** REDUCED_KIND_LINEAR, REDUCED_KIND_STEP or REDUCED_KIND_CONSTANT. */
  channelKind: Uint8Array;
  /** Keys of each channel (≥ 2 for linear and step, 0 for constant); keys of a channel are consecutive. */
  channelKeyCount: Uint32Array;
  channelFirstKey: Uint32Array;
  /**
   * 6 floats per channel. Keyed translation/scale: offset xyz then scale xyz,
   * value = offset + scale · q / 65535 (rotations: unused, 0). Constant: the
   * value itself (xyz, or xyzw for rotations).
   */
  channelRange: Float32Array;
  /** Frame index of every key, strictly increasing within a channel. */
  keyFrames: Uint16Array;
  /** Three words per key: unorm16 xyz over the channel range, or a smallest-three rotation (quantizeQuat48). */
  keyValues: Uint16Array;
}

/**
 * 'reduced-q16' section, little-endian, byte offsets:
 *   0   u32 channelCount C, u32 keyCount K, u32 frameCount, f32 frameRate
 *   16  channels C × { u32 joint | path << 16 | kind << 24, u32 keyCount, u32 firstKey }
 *   ..  ranges C × 6 f32
 *   ..  keyFrames K × u16, padded to 4 bytes
 *   ..  keyValues 3K × u16, padded to 4 bytes
 */
export function reducedClipSectionLayout(channelCount: number, keyCount: number): {
  channels: number;
  ranges: number;
  keyFrames: number;
  keyValues: number;
  byteLength: number;
} {
  const channels = 16;
  const ranges = channels + 12 * channelCount;
  const keyFrames = ranges + 24 * channelCount;
  const keyValues = keyFrames + alignUp(2 * keyCount, 4);
  return { channels, ranges, keyFrames, keyValues, byteLength: keyValues + alignUp(6 * keyCount, 4) };
}

/**
 * Smallest-three quaternion in 48 bits: the largest component is dropped
 * (made positive by negating the quaternion), the other three are stored in
 * 15 bits each and the dropped index in bit 15 of the first two words.
 */
export function quantizeQuat48(x: number, y: number, z: number, w: number, out: NumericOut, o: number): void {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z), aw = Math.abs(w);
  let i = 0;
  let m = ax;
  if (ay > m) { m = ay; i = 1; }
  if (az > m) { m = az; i = 2; }
  if (aw > m) { m = aw; i = 3; }
  const sign = (i === 0 ? x : i === 1 ? y : i === 2 ? z : w) < 0 ? -1 : 1;
  const a = (i === 0 ? y : x) * sign;
  const b = (i <= 1 ? z : y) * sign;
  const c = (i <= 2 ? w : z) * sign;
  const d = (i === 0 ? x : i === 1 ? y : i === 2 ? z : w) * sign;
  // Of the eight floor/ceil roundings, keep the one whose decoded quaternion is
  // closest to the input (the dropped component is rebuilt from the others).
  const fa = Math.floor((a + QUAT48_RANGE) / QUAT48_SCALE);
  const fb = Math.floor((b + QUAT48_RANGE) / QUAT48_SCALE);
  const fc = Math.floor((c + QUAT48_RANGE) / QUAT48_SCALE);
  let best = -Infinity, qa = 0, qb = 0, qc = 0;
  for (let k = 0; k < 8; k++) {
    let ka = fa + (k & 1), kb = fb + ((k >> 1) & 1), kc = fc + (k >> 2);
    ka = ka < 0 ? 0 : ka > QUAT48_STEPS ? QUAT48_STEPS : ka;
    kb = kb < 0 ? 0 : kb > QUAT48_STEPS ? QUAT48_STEPS : kb;
    kc = kc < 0 ? 0 : kc > QUAT48_STEPS ? QUAT48_STEPS : kc;
    const va = ka * QUAT48_SCALE - QUAT48_RANGE, vb = kb * QUAT48_SCALE - QUAT48_RANGE, vc = kc * QUAT48_SCALE - QUAT48_RANGE;
    const d2 = 1 - va * va - vb * vb - vc * vc;
    const vd = d2 > 0 ? Math.sqrt(d2) : 0;
    const dot = va * a + vb * b + vc * c + vd * d;
    if (dot > best) { best = dot; qa = ka; qb = kb; qc = kc; }
  }
  out[o] = qa | ((i & 1) << 15);
  out[o + 1] = qb | ((i >> 1) << 15);
  out[o + 2] = qc;
}

/** Inverse of quantizeQuat48; the result is unit length with the dropped component ≥ 0. */
export function dequantizeQuat48(w0: number, w1: number, w2: number, out: NumericOut, o: number): void {
  const i = (w0 >> 15) | ((w1 >> 15) << 1);
  const a = (w0 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
  const b = (w1 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
  const c = (w2 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
  const d2 = 1 - a * a - b * b - c * c;
  const d = d2 > 0 ? Math.sqrt(d2) : 0;
  if (i === 0) { out[o] = d; out[o + 1] = a; out[o + 2] = b; out[o + 3] = c; }
  else if (i === 1) { out[o] = a; out[o + 1] = d; out[o + 2] = b; out[o + 3] = c; }
  else if (i === 2) { out[o] = a; out[o + 1] = b; out[o + 2] = d; out[o + 3] = c; }
  else { out[o] = a; out[o + 1] = b; out[o + 2] = c; out[o + 3] = d; }
}

export function encodeReducedClipSection(f: ReducedClipFields): Uint8Array {
  const c = f.channelJoint.length;
  const k = f.keyFrames.length;
  const l = reducedClipSectionLayout(c, k);
  const bytes = new Uint8Array(l.byteLength);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, c, true);
  dv.setUint32(4, k, true);
  dv.setUint32(8, f.frameCount, true);
  dv.setFloat32(12, f.frameRate, true);
  for (let i = 0; i < c; i++) {
    const o = l.channels + i * 12;
    dv.setUint32(o, f.channelJoint[i] | (f.channelPath[i] << 16) | (f.channelKind[i] << 24), true);
    dv.setUint32(o + 4, f.channelKeyCount[i], true);
    dv.setUint32(o + 8, f.channelFirstKey[i], true);
  }
  for (let i = 0; i < 6 * c; i++) dv.setFloat32(l.ranges + i * 4, f.channelRange[i], true);
  for (let i = 0; i < k; i++) dv.setUint16(l.keyFrames + i * 2, f.keyFrames[i], true);
  for (let i = 0; i < 3 * k; i++) dv.setUint16(l.keyValues + i * 2, f.keyValues[i], true);
  return bytes;
}

/**
 * Parses and validates a 'reduced-q16' section. Arrays are views into `bytes`
 * when it is 4-aligned (pack sections are 8-aligned), copies otherwise.
 */
export function decodeReducedClipSection(bytes: Uint8Array, jointCount: number, what: string): ReducedClipFields {
  const bad = (msg: string): never => {
    throw new PackError(`pack: ${what}: ${msg}`);
  };
  if (bytes.length < 16) bad('section too short');
  // Copied by the constructor, not slice(): a Node Buffer's slice() is a view and would stay misaligned.
  const src = bytes.byteOffset % 4 ? new Uint8Array(bytes) : bytes;
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const c = dv.getUint32(0, true);
  const k = dv.getUint32(4, true);
  const frameCount = dv.getUint32(8, true);
  const frameRate = dv.getFloat32(12, true);
  if (c > 1 << 20 || k > 1 << 26) bad('channel or key count out of range');
  const l = reducedClipSectionLayout(c, k);
  if (src.length !== l.byteLength) bad(`section is ${src.length} bytes, expected ${l.byteLength}`);
  if (!(frameCount >= 1 && frameCount <= 65536)) bad(`frame count ${frameCount} out of range`);
  if (!(frameRate > 0 && Number.isFinite(frameRate))) bad(`frame rate ${frameRate} is not positive`);
  const channelJoint = new Uint16Array(c);
  const channelPath = new Uint8Array(c);
  const channelKind = new Uint8Array(c);
  const channelKeyCount = new Uint32Array(c);
  const channelFirstKey = new Uint32Array(c);
  const keyFrames = new Uint16Array(src.buffer, src.byteOffset + l.keyFrames, k);
  // Channels may share keys, but not so often that reading them is out of proportion.
  let left = 4 * k;
  for (let i = 0; i < c; i++) {
    const o = l.channels + i * 12;
    const word = dv.getUint32(o, true);
    const joint = word & 0xffff;
    const path = (word >>> 16) & 0xff;
    const kind = word >>> 24;
    const count = dv.getUint32(o + 4, true);
    const first = dv.getUint32(o + 8, true);
    if (joint >= jointCount) bad(`channel ${i} targets joint ${joint} of ${jointCount}`);
    if (path > 2 || kind > 2) bad(`channel ${i} has an invalid path or kind`);
    if (kind === REDUCED_KIND_CONSTANT ? count !== 0 : count < 2) bad(`channel ${i} has ${count} keys for its kind`);
    if (first + count > k || (left -= count) < 0) bad(`channel ${i} keys run past the key table`);
    for (let j = first; j < first + count; j++) {
      if (keyFrames[j] >= frameCount) bad(`channel ${i} key frame ${keyFrames[j]} ≥ frame count ${frameCount}`);
      if (j > first && keyFrames[j] <= keyFrames[j - 1]) bad(`channel ${i} key frames do not increase`);
    }
    channelJoint[i] = joint;
    channelPath[i] = path;
    channelKind[i] = kind;
    channelKeyCount[i] = count;
    channelFirstKey[i] = first;
  }
  const channelRange = new Float32Array(src.buffer, src.byteOffset + l.ranges, 6 * c);
  for (let i = 0; i < channelRange.length; i++) if (!Number.isFinite(channelRange[i])) bad('has a non-finite range');
  return {
    frameRate,
    frameCount,
    channelJoint,
    channelPath,
    channelKind,
    channelKeyCount,
    channelFirstKey,
    channelRange,
    keyFrames,
    keyValues: new Uint16Array(src.buffer, src.byteOffset + l.keyValues, 3 * k),
  };
}

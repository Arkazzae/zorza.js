// Loudness envelopes: RMS per fixed window, for jaw animation and meters.
//
// computeRms is shared with tools/audio/envelope.ts (Node, PCM from ffmpeg),
// so an envelope computed at build time and one computed at load from the
// decoded buffer are the same numbers.

import { EngineError } from '../core/assert.ts';
import type { EnvelopeData } from './types.ts';

export const DEFAULT_ENVELOPE_RATE = 100;

export interface Envelope {
  /** Values per second of buffer time. */
  rate: number;
  values: Float32Array;
  /** Largest value, for normalisation. */
  peak: number;
}

/**
 * RMS of all channels together over consecutive windows of 1/rate seconds.
 * The last partial window is averaged over the samples it has.
 */
export function computeRms(channels: ArrayLike<ArrayLike<number>>, length: number, sampleRate: number, rate = DEFAULT_ENVELOPE_RATE): Envelope {
  const window = sampleRate / rate;
  const count = Math.max(1, Math.ceil(length / window));
  const values = new Float32Array(count);
  const nc = channels.length;
  let peak = 0;
  for (let w = 0; w < count; w++) {
    const from = Math.floor(w * window);
    const to = Math.min(length, Math.floor((w + 1) * window));
    let sum = 0;
    for (let c = 0; c < nc; c++) {
      const d = channels[c];
      for (let i = from; i < to; i++) { const s = d[i]; sum += s * s; }
    }
    const n = (to - from) * nc;
    const v = n > 0 ? Math.sqrt(sum / n) : 0;
    values[w] = v;
    if (v > peak) peak = v;
  }
  return { rate, values, peak };
}

export function envelopeFromBuffer(buffer: AudioBuffer, rate = DEFAULT_ENVELOPE_RATE): Envelope {
  const ch: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) ch.push(buffer.getChannelData(c));
  return computeRms(ch, buffer.length, buffer.sampleRate, rate);
}

/** Envelope from shipped data: an array, base64 of little-endian float32, or 'u8:' + hex bytes (0..255 → 0..1). */
export function envelopeFromData(data: EnvelopeData): Envelope {
  let values: Float32Array;
  if (typeof data.values === 'string') {
    const s = data.values;
    if (s.startsWith('u8:')) {
      const hex = s.slice(3);
      values = new Float32Array(hex.length >> 1);
      for (let i = 0; i < values.length; i++) values[i] = parseInt(hex.substr(i * 2, 2), 16) / 255;
    } else {
      const bin = atob(s);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const view = new DataView(bytes.buffer);
      values = new Float32Array(bytes.length >> 2);
      for (let i = 0; i < values.length; i++) values[i] = view.getFloat32(i * 4, true);
    }
  } else {
    values = Float32Array.from(data.values as ArrayLike<number>);
  }
  if (!(data.rate > 0)) throw new EngineError('envelope: rate must be > 0');
  let peak = 0;
  for (let i = 0; i < values.length; i++) if (values[i] > peak) peak = values[i];
  return { rate: data.rate, values, peak };
}

/** Linearly interpolated envelope value at buffer time t (0 outside). */
export function sampleEnvelope(env: Envelope, t: number): number {
  const f = t * env.rate - 0.5; // values are window centres
  const v = env.values;
  if (!(f > -0.5) || f >= v.length - 0.5) return 0;
  if (f <= 0) return v[0];
  const i = Math.floor(f);
  if (i >= v.length - 1) return v[v.length - 1];
  const a = v[i], b = v[i + 1];
  return a + (b - a) * (f - i);
}

/**
 * Mouth opening in 0..1: RMS relative to the line's peak, with a noise gate at
 * `floorDb` below the peak so breaths and room tone keep the jaw closed.
 */
export function mouthOpen(env: Envelope, t: number, floorDb = -36): number {
  if (env.peak <= 0) return 0;
  const v = sampleEnvelope(env, t) / env.peak;
  const floor = Math.pow(10, floorDb / 20);
  if (v <= floor) return 0;
  const x = (v - floor) / (1 - floor);
  return x >= 1 ? 1 : x;
}

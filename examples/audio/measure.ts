// Signal measurements for the audio check page.

export const SR = 48000;

export function db(x: number): number { return x <= 1e-15 ? -300 : 20 * Math.log10(x); }

export function rms(d: Float32Array, from: number, to: number): number {
  let s = 0;
  for (let i = from; i < to; i++) s += d[i] * d[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

/** Level of a sine in dBFS (peak amplitude), from its RMS. */
export function toneDb(d: Float32Array, from: number, to: number): number {
  return db(rms(d, from, to) * Math.SQRT2);
}

export function peak(d: Float32Array, from: number, to: number): number {
  let p = 0;
  for (let i = from; i < to; i++) { const a = Math.abs(d[i]); if (a > p) p = a; }
  return p;
}

/** Amplitude of the component at `f` Hz (single-bin DFT over the window). */
export function toneAmp(d: Float32Array, from: number, to: number, f: number): number {
  let re = 0, im = 0;
  const w = (2 * Math.PI * f) / SR;
  for (let i = from; i < to; i++) { re += d[i] * Math.cos(w * i); im -= d[i] * Math.sin(w * i); }
  return (2 * Math.hypot(re, im)) / (to - from);
}

export function firstAbove(d: Float32Array, eps = 1e-6): number {
  for (let i = 0; i < d.length; i++) if (Math.abs(d[i]) > eps) return i;
  return -1;
}

export function maxStep(d: Float32Array, from: number, to: number): number {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) { const s = Math.abs(d[i] - d[i - 1]); if (s > m) m = s; }
  return m;
}

/** Normalised correlation of d[from..to) with ref(i). */
export function correlate(d: Float32Array, from: number, to: number, ref: (i: number) => number): number {
  let xy = 0, xx = 0, yy = 0;
  for (let i = from; i < to; i++) { const x = d[i], y = ref(i); xy += x * y; xx += x * x; yy += y * y; }
  return xy / Math.sqrt(xx * yy || 1);
}

/**
 * RT60 from a decaying response by Schroeder backward integration and a
 * least-squares line through the −5 … −35 dB part (T30 × 2).
 */
export function schroederRt60(d: Float32Array, from: number, to: number): number {
  const n = to - from;
  const e = new Float64Array(n);
  let acc = 0;
  for (let i = n - 1; i >= 0; i--) { const s = d[from + i]; acc += s * s; e[i] = acc; }
  const total = e[0];
  let sx = 0, sy = 0, sxx = 0, sxy = 0, k = 0;
  for (let i = 0; i < n; i++) {
    const l = 10 * Math.log10(e[i] / total);
    if (l > -5) continue;
    if (l < -35) break;
    const t = i / SR;
    sx += t; sy += l; sxx += t * t; sxy += t * l; k++;
  }
  const slope = (k * sxy - sx * sy) / (k * sxx - sx * sx); // dB per second
  return -60 / slope;
}

/** 32-bit float WAV bytes (decodeAudioData accepts them in every engine). */
export function wavFloat(channels: Float32Array[], sampleRate = SR): ArrayBuffer {
  const nc = channels.length, len = channels[0].length;
  const data = len * nc * 4;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const tag = (o: number, s: string): void => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + data, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, nc, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nc * 4, true); v.setUint16(32, nc * 4, true); v.setUint16(34, 32, true);
  tag(36, 'data'); v.setUint32(40, data, true);
  let o = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < nc; c++) { v.setFloat32(o, channels[c][i], true); o += 4; }
  return buf;
}

/** 16-bit PCM WAV bytes. */
export function wav16(channels: Float32Array[], sampleRate = SR): ArrayBuffer {
  const nc = channels.length, len = channels[0].length;
  const data = len * nc * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const tag = (o: number, s: string): void => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + data, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nc, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nc * 2, true); v.setUint16(32, nc * 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, data, true);
  let o = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < nc; c++) { v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(channels[c][i] * 32767))), true); o += 2; }
  return buf;
}

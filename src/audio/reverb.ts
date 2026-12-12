// Shared convolution reverb with an impulse response generated in code.
//
// The tail is seeded noise under an exponential envelope that falls 60 dB in
// `decay` seconds (RT60). Damping darkens the tail over time with a one-pole
// low-pass whose cutoff falls as the tail ages; each sample is rescaled by the
// filter's noise-power gain so the broadband energy still follows the RT60
// (only the colour changes). `size` spreads a few early reflections over the
// first 5–65 ms and lengthens the build-up of the diffuse tail. Channels use
// different seeds, which decorrelates them into a wide stereo image.
//
// Bus sends feed `input`; the wet signal leaves through `output` into the
// 'reverb' bus, so snapshots and the master fader act on it too.

import { EngineError } from '../core/assert.ts';
import { Rng } from './variants.ts';
import type { ReverbParams } from './types.ts';

export const REVERB_PRESETS: Record<string, ReverbParams> = {
  'small-room': { decay: 0.45, preDelay: 0.004, damping: 0.4, size: 0.2 },
  'medium-room': { decay: 1.1, preDelay: 0.012, damping: 0.55, size: 0.45 },
  'large-room': { decay: 1.8, preDelay: 0.02, damping: 0.35, size: 0.6 },
  'stone-room': { decay: 3.2, preDelay: 0.025, damping: 0.25, size: 0.7 },
  hall: { decay: 2.6, preDelay: 0.03, damping: 0.45, size: 0.85 },
  outdoors: { decay: 0.35, preDelay: 0.0, damping: 0.7, size: 0.1 },
};

/** Fills `channels` (preallocated, same length) with an impulse response at `sampleRate`. */
export function generateImpulse(channels: Float32Array[], sampleRate: number, p: ReverbParams, seed = 1): void {
  const len = channels[0].length;
  const decay = Math.max(0.05, p.decay);
  const k = Math.log(1000) / decay;           // amplitude e^(−k t): −60 dB at RT60
  const size = clamp01(p.size), damping = clamp01(p.damping);
  const buildUp = (0.002 + 0.02 * size) * sampleRate;
  const nyquistish = 0.45 * sampleRate;
  const fStart = Math.min(16000, nyquistish), fEnd = Math.min(fStart, 16000 * Math.pow(1 - 0.92 * damping, 3) + 400);
  for (let c = 0; c < channels.length; c++) {
    const out = channels[c];
    const rng = new Rng(seed * 7919 + c * 104729 + 1);
    let y = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const age = Math.min(1, t / decay);
      const fc = fStart * Math.pow(fEnd / fStart, age);
      const a = Math.exp((-2 * Math.PI * fc) / sampleRate);
      const white = rng.next() * 2 - 1;
      y = (1 - a) * white + a * y;
      // Variance of one-pole filtered white noise is (1 − a)/(1 + a) of the input's.
      const norm = 1 / Math.sqrt((1 - a) / (1 + a));
      const env = Math.exp(-k * t) * (i < buildUp ? i / buildUp : 1);
      out[i] = y * norm * env;
    }
    // Early reflections: sparse taps, louder for small rooms, spread by size.
    const taps = 6 + Math.round(6 * size);
    const spread = (0.005 + 0.06 * size) * sampleRate;
    for (let j = 0; j < taps; j++) {
      const at = Math.floor(rng.next() * spread);
      if (at >= len) continue;
      const amp = (0.6 + 0.4 * rng.next()) * Math.exp(-k * (at / sampleRate)) * (rng.next() < 0.5 ? -1 : 1) * (1.2 - 0.6 * size);
      out[at] += amp;
    }
  }
}

function clamp01(x: number): number { return x < 0 ? 0 : x > 1 ? 1 : x; }

/** IR length for a decay: to −60 dB plus a margin, capped at 8 s. */
export function impulseLength(sampleRate: number, p: ReverbParams): number {
  return Math.ceil(Math.min(8, Math.max(0.1, p.decay * 1.15 + 0.05)) * sampleRate);
}

export function resolveReverb(r: string | ReverbParams): ReverbParams {
  if (typeof r === 'string') {
    const p = REVERB_PRESETS[r];
    if (!p) throw new EngineError(`reverb: unknown preset '${r}' (known: ${Object.keys(REVERB_PRESETS).join(', ')})`);
    return p;
  }
  return r;
}

export class Reverb {
  readonly input: GainNode;
  readonly output: GainNode;
  private readonly delay: DelayNode;
  private readonly convolver: ConvolverNode;
  private readonly ctx: BaseAudioContext;
  params: ReverbParams;
  seed: number;

  constructor(ctx: BaseAudioContext, params: ReverbParams, seed = 1) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.delay = ctx.createDelay(1);
    // Keep pending samples when a short stereo send ends before the pre-delay elapses.
    this.delay.channelCount = 2;
    this.delay.channelCountMode = 'explicit';
    this.convolver = ctx.createConvolver();
    this.output = ctx.createGain();
    this.input.connect(this.delay);
    this.delay.connect(this.convolver);
    this.convolver.connect(this.output);
    this.params = params;
    this.seed = seed;
    this.configure(params);
  }

  /** Regenerates the impulse response (load time / preset change: allocates). */
  configure(p: ReverbParams): void {
    this.params = p;
    const sr = this.ctx.sampleRate;
    const len = impulseLength(sr, p);
    const buffer = this.ctx.createBuffer(2, len, sr);
    const ch = [buffer.getChannelData(0), buffer.getChannelData(1)];
    generateImpulse(ch, sr, p, this.seed);
    this.delay.delayTime.setValueAtTime(Math.min(0.99, Math.max(0, p.preDelay)), this.ctx.currentTime);
    // normalize keeps the wet level comparable across presets.
    this.convolver.normalize = true;
    this.convolver.buffer = buffer;
  }

  dispose(): void {
    this.input.disconnect(); this.delay.disconnect(); this.convolver.disconnect(); this.output.disconnect();
  }
}

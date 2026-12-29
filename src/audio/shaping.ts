// What one playing sound goes through beyond its volume and place: a gain and a low-pass of its own, a distance curve,
// the high tones that air takes, and sends to reverbs.
//
//   … ─▶ amp ─▶ aux ─▶ [low-pass] ─▶ panner ─▶ bus
//                              └─▶ send ─▶ reverb input   (one for each reverb the channel has fed)
//
// The nodes are made the first time a channel needs them and stay: a low-pass at Nyquist and a send at 0 change
// nothing. A send is taken before the panner, so it carries the sound's distance and the gains of its bus itself; it
// does not pass the bus's filters or compressor.

import { EngineError } from '../core/assert.ts';
import { ParamTrack } from './automation.ts';
import { BUTTERWORTH_Q_DB } from './mixer.ts';
import { MAX_SENDS, SPATIAL_NONE, SPATIAL_STEREO, type Channel, type Voice } from './voice.ts';

/** Seconds a change of gain, filter or send takes: short enough to follow a game, long enough not to click. */
const RAMP = 0.02;

/**
 * Air absorption as one low-pass: the cutoff (−3 dB) in Hz at `d` metres is AIR_HZ / √d. Fitted to the attenuation
 * of ISO 9613-2, table 2 (20 °C, 70 %: about 23 dB/km at 4 kHz, 77 dB/km at 8 kHz), which grows as the square of the
 * frequency.
 */
const AIR_HZ = 50000;

/** A `distance.curve` as [metres, gain, metres, gain, …], checked. */
export function distanceCurve(name: string, curve: readonly (readonly [number, number])[]): Float64Array {
  const fail = (why: string): never => { throw new EngineError(`audio: sound '${name}': distance.curve ${why}`); };
  if (!Array.isArray(curve) || curve.length === 0) fail('needs at least one [metres, gain] point');
  const out = new Float64Array(curve.length * 2);
  for (let i = 0; i < curve.length; i++) {
    const p = curve[i];
    if (!Array.isArray(p) || p.length !== 2) fail(`point ${i} is not [metres, gain]`);
    const m = p![0], g = p![1];
    if (!Number.isFinite(m) || m < 0 || !Number.isFinite(g) || g < 0) fail(`point ${i} needs finite metres and gain of 0 or more`);
    if (i > 0 && !(m > out[i * 2 - 2])) fail(`point ${i} is not farther than the one before it`);
    out[i * 2] = m; out[i * 2 + 1] = g;
  }
  return out;
}

/** The gain of a voice's aux node: mute, its own gains and the distance gain that no PannerNode applies for it. */
export function setAux(v: Voice): void {
  const d = v.spatial === SPATIAL_STEREO ? v.spatialGain : v.spatial !== SPATIAL_NONE && v.curve !== null ? v.distanceGain : 1;
  v.aux = v.muted ? 0 : d * v.gain * v.occlusionGain * v.presence;
}

/** Writes a sounding voice's gain, low-pass and sends into its channel. */
export class Shaper {
  readonly ctx: BaseAudioContext;
  /** Reverb inputs: 0 is the shared reverb (null when it is off), the rest belong to createRooms(). */
  readonly inputs: (AudioNode | null)[] = [null];
  /** When the values take hold and the context time, in fields: a fraction passed as an argument is boxed. */
  at = 0.5;
  now = 0.5;

  constructor(ctx: BaseAudioContext) { this.ctx = ctx; }

  /**
   * `snap` sets the values at `at` (a voice that starts on the channel); else they ramp there. The voice's spatial
   * values must be current.
   */
  apply(v: Voice, ch: Channel, snap: boolean): void {
    setAux(v);
    const aux = v.aux;
    if (snap) { ch.lastAux = aux; ch.auxTrack.set(aux, this.at, this.now); }
    else if (Math.abs(ch.lastAux - aux) > 1e-5) {
      ch.lastAux = aux;
      ch.auxTrack.target = v.aux;
      this.ramp(ch.auxTrack);
    }
    this.filter(v, ch, snap);
    if (v.sendMask !== 0 || ch.sends.length !== 0) this.sends(v, ch, snap);
  }

  /** Ramps to `track.target`, written by the caller: a fraction handed to a call V8 does not inline is boxed. */
  private ramp(track: ParamTrack): void {
    track.duration = RAMP; track.at = this.at; track.now = this.now;
    // Linear for the cutoff too: sampling an exponential ramp every frame allocated a number box.
    track.rampNow('linear');
  }

  private filter(v: Voice, ch: Channel, snap: boolean): void {
    const nyquist = this.ctx.sampleRate / 2;
    let hz = Math.min(nyquist, v.lowpass, v.occlusionHz);
    if (v.air > 0 && v.spatial !== SPATIAL_NONE && v.distance > 0) hz = Math.min(hz, AIR_HZ / Math.sqrt(v.air * v.distance));
    if (ch.filter === null) {
      if (hz >= nyquist) return;
      const f = this.ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.setValueAtTime(BUTTERWORTH_Q_DB, this.now);
      ch.filterTrack = new ParamTrack(nyquist, 10);
      ch.filterTrack.bind(f.frequency, this.now);
      ch.lastHz = nyquist;
      ch.insert(f);
    }
    if (snap) { ch.lastHz = hz; ch.filterTrack!.set(hz, this.at, this.now); }
    // A tenth of a percent is far below what an ear tells apart, and a moving source would write every frame.
    else if (Math.abs(ch.lastHz - hz) > hz * 0.001) {
      ch.lastHz = hz;
      ch.filterTrack!.target = hz;
      this.ramp(ch.filterTrack!);
    }
  }

  private sends(v: Voice, ch: Channel, snap: boolean): void {
    // What the send must carry that the dry path gets after the tap: distance and cone of a PannerNode, and the bus.
    let after = 1;
    if (ch.route === 1) after = v.curve !== null ? v.coneFactor : v.spatialGain;
    if (v.bus !== null) after *= v.bus.sendGain;
    if (v.groupTrack !== null) { v.groupTrack.sample(this.now); after *= v.groupTrack.current; }
    for (let i = 0; i < MAX_SENDS; i++) {
      let level = (v.sendMask & (1 << i)) !== 0 ? v.sends[i] * after : 0;
      if (v.heard !== null && level > 0) { v.heard.split.echo(v, i); level *= v.heard.echo; }
      let s = i < ch.sends.length ? ch.sends[i] : null;
      if (s === null) {
        const input = level > 0 ? this.inputs[i] : null;
        if (!input) continue;
        s = ch.addSend(this.ctx, i, input, this.now);
      }
      if (snap) { s.last = level; s.track.set(level, this.at, this.now); }
      else if (Math.abs(s.last - level) > 1e-4) {
        s.last = level;
        s.track.target = level;
        this.ramp(s.track);
      }
    }
  }
}

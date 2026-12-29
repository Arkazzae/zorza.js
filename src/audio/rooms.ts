// Sound in rooms: several reverbs at once with a send for each sound, and walls between a sound and the listener.
//
//   const rooms = createRooms(audio);
//   rooms.add('stairs', { decay: 3.9, preDelay: 0.03, damping: 0.3, size: 0.8 });
//   rooms.send(sound, 'stairs', 0.5);
//   audio.setBusVolume('stairs', 0.4, 0.3);          // how much of it the listener hears where it stands
//   rooms.setOcclusion((from, to) => wallBetween(from, to) ? 1 : 0);
//
// Each reverb is a ConvolverNode behind a bus of its own under 'reverb', so volume, meters and snapshots work on it.
// What is behind a wall is the game's to know: the engine only asks, a few sounds a frame, and smooths the answers.

import { EngineError } from '../core/assert.ts';
import type { AudioEngine, Sound } from './audio.ts';
import { Reverb, resolveReverb } from './reverb.ts';
import type { ReverbParams } from './types.ts';
import { MAX_SENDS, SPATIAL_NONE, V_PLAYING, V_VIRTUAL, type Voice } from './voice.ts';

/** A point in world units, as `occlusion` is given it. The engine reuses the two objects: copy what you keep. */
export interface SoundOcclusionPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** How much of the way from the listener `from` to the sound `to` is blocked: 0 is free, 1 is behind a wall. */
export type SoundOcclusionQuery = (from: SoundOcclusionPoint, to: SoundOcclusionPoint) => number;

export interface SoundOcclusionOptions {
  /** Sounds asked about in one update(), in turn; a sound that starts is asked at once besides. @default 4 */
  perFrame?: number;
  /** Linear gain of a sound that is wholly blocked, 0 to 1. @default 0.35 */
  gain?: number;
  /** Low-pass cutoff in Hz of a sound that is wholly blocked, 10 to 20000. @default 900 */
  lowpass?: number;
  /** Seconds in which a change is about two thirds done (a time constant); 0 is at once. @default 0.15 */
  time?: number;
}

/** The cutoff a free sound starts from, where the low-pass of a partly blocked one begins. */
const OPEN_HZ = 20000;

/** Several reverbs and occlusion for one audio engine, made by createRooms(). */
export class RoomAcoustics {
  private readonly audio: AudioEngine;
  private readonly names: string[] = [];
  private readonly reverbs: Reverb[] = [];
  private query: SoundOcclusionQuery | null = null;
  private perFrame = 4;
  private gain = 0.35;
  private cutoff = 900;
  private time = 0.15;
  private cursor = 0;
  private readonly from = { x: 0.5, y: 0.5, z: 0.5 };
  private readonly to = { x: 0.5, y: 0.5, z: 0.5 };
  /** Seconds of the last update(), in a field: a fraction passed as an argument is boxed. */
  private dt = 0.5;

  /** @internal */
  constructor(audio: AudioEngine) {
    this.audio = audio;
    audio.addUpdater(dt => { this.dt = dt; this.update(); }, () => this.dispose());
  }

  /**
   * Adds a reverb named `name`: a preset of REVERB_PRESETS or parameters of your own. Its output plays on a new bus
   * of that name under `reverb`; `audio.setBusVolume(name, …)` sets how much of it is heard. Makes its impulse
   * response now, so call it while loading. At most 7; a second name of a bus throws.
   */
  add(name: string, reverb: string | ReverbParams): void {
    const params = resolveReverb(reverb);
    if (this.names.length >= MAX_SENDS - 1) throw new EngineError(`audio: reverb '${name}': at most ${MAX_SENDS - 1} reverbs beside the shared one`);
    for (const k of ['decay', 'preDelay', 'damping', 'size'] as const) {
      if (!(Number.isFinite(params[k]) && params[k] >= 0)) throw new EngineError(`audio: reverb '${name}': ${k} needs a number of 0 or more`);
    }
    const audio = this.audio, ctx = audio.context;
    audio.createBus(name, { parent: 'reverb' });
    const r = new Reverb(ctx, params, this.names.length + 2);
    r.output.connect(audio.mixer.require(name).input);
    this.names.push(name);
    this.reverbs.push(r);
    audio.shaper.inputs[this.names.length] = r.input;
  }

  /**
   * How much of `sound` goes to the reverb `name`, 0 and up (linear), on top of what it sends elsewhere; a change
   * ramps over 20 ms. False once the sound is over, or for a level below 0.
   */
  send(sound: Sound, name: string, level: number): boolean {
    const i = this.names.indexOf(name);
    if (i < 0) throw new EngineError(`audio: unknown reverb '${name}' (known: ${this.names.join(', ') || 'none'})`);
    const v = sound.voice;
    return v !== null && this.audio._setSend(v, i + 1, level);
  }

  /**
   * Muffles what `query` says is blocked: gain and low-pass of every spatial sound follow its answer. null takes it
   * away, and the sounds open again.
   */
  setOcclusion(query: SoundOcclusionQuery | null, options: SoundOcclusionOptions = {}): void {
    const perFrame = options.perFrame ?? 4, gain = options.gain ?? 0.35, lowpass = options.lowpass ?? 900, time = options.time ?? 0.15;
    if (!(Number.isInteger(perFrame) && perFrame >= 1)) throw new EngineError('audio: occlusion.perFrame needs a whole number of 1 or more');
    if (!(gain >= 0 && gain <= 1)) throw new EngineError('audio: occlusion.gain needs 0 to 1');
    if (!(lowpass >= 10 && lowpass <= OPEN_HZ)) throw new EngineError(`audio: occlusion.lowpass needs 10 to ${OPEN_HZ} Hz`);
    if (!(time >= 0 && time < Infinity)) throw new EngineError('audio: occlusion.time needs 0 or more seconds');
    this.query = query;
    this.perFrame = perFrame; this.gain = gain; this.cutoff = lowpass; this.time = time;
    this.audio.startHook = query === null ? null : v => { if (v.occlusion < 0 && v.spatial !== SPATIAL_NONE) this.ask(v); };
    if (query !== null) return;
    for (const v of this.audio.voices) {
      if (v.sound < 0 || v.occlusion < 0) continue;
      v.occlusion = -1; v.occlusionGain = 1; v.occlusionHz = Infinity;
      this.audio.reshape(v);
    }
  }

  /** Asks about one sound. The first answer counts at once, later ones are reached by update(). */
  private ask(v: Voice): void {
    const p = this.audio.listener.position, from = this.from, to = this.to;
    from.x = p[0]; from.y = p[1]; from.z = p[2];
    to.x = v.x; to.y = v.y; to.z = v.z;
    const answer = this.query!(from, to);
    v.occlusionTarget = answer > 0 ? answer < 1 ? answer : 1 : 0;
    if (v.occlusion >= 0) return;
    v.occlusion = v.occlusionTarget;
    this.write(v);
  }

  private write(v: Voice): void {
    const o = v.occlusion;
    v.occlusionGain = 1 + (this.gain - 1) * o;
    // By octaves, as pitch is heard.
    v.occlusionHz = o > 0 ? OPEN_HZ * Math.pow(this.cutoff / OPEN_HZ, o) : Infinity;
    if (o > 0) v.shaped = true;
  }

  private update(): void {
    if (this.query === null) return;
    const voices = this.audio.voices, n = voices.length;
    let budget = this.perFrame;
    for (let k = 0; k < n && budget > 0; k++) {
      const i = this.cursor;
      this.cursor = i + 1 === n ? 0 : i + 1;
      const v = voices[i];
      // Virtual voices too: one that a wall made inaudible must hear when the wall is gone.
      if ((v.state !== V_PLAYING && v.state !== V_VIRTUAL) || v.spatial === SPATIAL_NONE) continue;
      this.ask(v);
      budget--;
    }
    const step = this.time > 0 ? 1 - Math.exp(-(this.dt > 0 ? this.dt : 0) / this.time) : 1;
    for (let i = 0; i < n; i++) {
      const v = voices[i];
      if ((v.state !== V_PLAYING && v.state !== V_VIRTUAL) || v.occlusion < 0 || v.occlusion === v.occlusionTarget) continue;
      const rest = v.occlusionTarget - v.occlusion;
      v.occlusion = Math.abs(rest) < 0.002 ? v.occlusionTarget : v.occlusion + rest * step;
      this.write(v);
    }
  }

  private dispose(): void {
    this.query = null;
    this.audio.startHook = null;
    for (const r of this.reverbs) r.dispose();
  }
}

/** Several reverbs and occlusion for `audio`, made on the first call; later calls return the same object. */
export function createRooms(audio: AudioEngine): RoomAcoustics {
  return (audio.parts.rooms ??= new RoomAcoustics(audio)) as RoomAcoustics;
}

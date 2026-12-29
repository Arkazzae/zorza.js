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
import { MAX_LISTENERS, MAX_SENDS, SPATIAL_NONE, V_PLAYING, V_VIRTUAL, type Voice } from './voice.ts';

/** A point in world units, as `occlusion` is given it. The engine reuses the two objects: copy what you keep. */
export interface SoundOcclusionPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * How much of the way from the listener `from` to the sound `to` is blocked: 0 is free, 1 is behind a wall. `listener`
 * is the index of that listener, 0 with one.
 */
export type SoundOcclusionQuery = (from: SoundOcclusionPoint, to: SoundOcclusionPoint, listener: number) => number;

export interface SoundOcclusionOptions {
  /** Questions in one update(), the sounds in turn; a sound that starts or changes listener asks at once besides. @default 4 */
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
  /** @internal What a wholly blocked sound loses of its gain: a field, as a getter's fraction is boxed. */
  loss = 0.65;
  /** The voice whose second question did not fit in the last update(), -1 for none. */
  private owed = -1;
  /** Where the levels of listeners' rooms are going, and how fast in level a second. */
  private readonly levelTo = new Float64Array(MAX_LISTENERS * MAX_SENDS);
  private readonly levelRate = new Float64Array(MAX_LISTENERS * MAX_SENDS);
  private levelsMoving = 0;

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
   * How much of the reverb `name` the listener `listener` (0 to 3) hears, 0 and up: the room it stands in. The sends of
   * a sound that this listener hears are multiplied with it. A change ramps over `time` seconds, or 20 ms. @default 1
   */
  setListenerLevel(listener: number, name: string, level: number, time = 0): void {
    const i = this.names.indexOf(name);
    if (i < 0) throw new EngineError(`audio: unknown reverb '${name}' (known: ${this.names.join(', ') || 'none'})`);
    if (!(level >= 0 && level < Infinity)) throw new EngineError(`audio: reverb '${name}': a level of a listener needs a number of 0 or more`);
    if (!(time >= 0 && time < Infinity)) throw new EngineError(`audio: reverb '${name}': time needs 0 or more seconds`);
    const levels = this.audio.needListeners('rooms.setListenerLevel()')(listener).levels, at = listener * MAX_SENDS + i + 1;
    if (this.levelRate[at] !== 0) this.levelsMoving--;
    this.levelTo[at] = level;
    this.levelRate[at] = time > 0 ? Math.abs(level - levels[at]!) / time : 0;
    if (this.levelRate[at] === 0) levels[at] = level;
    else this.levelsMoving++;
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
    this.perFrame = perFrame; this.gain = gain; this.loss = 1 - gain; this.cutoff = lowpass; this.time = time;
    this.audio.startHook = query === null ? null : v => { if (v.occlusion < 0 && v.spatial !== SPATIAL_NONE) this.askHearer(v); };
    this.audio.walls = query === null ? null : this;
    this.owed = -1;
    // Answers of the query before say nothing about this one.
    for (const v of this.audio.voices) v.heard?.answers.fill(-1);
    if (query !== null) return;
    for (const v of this.audio.voices) {
      if (v.sound < 0 || v.occlusion < 0) continue;
      v.occlusion = -1; v.occlusionGain = 1; v.occlusionHz = Infinity;
      this.audio.reshape(v);
    }
  }

  /**
   * @internal Asks what stands between a listener and a sound. The answer of the listener that hears it counts: at once
   * when it is the first, later ones are reached by update(). Others are kept for the choice of a listener.
   */
  ask(v: Voice, listener: number): void {
    const audio = this.audio, split = audio.split;
    const p = (split === null ? audio.listener : split.listeners[listener]!).position, from = this.from, to = this.to;
    from.x = p[0]; from.y = p[1]; from.z = p[2];
    to.x = v.x; to.y = v.y; to.z = v.z;
    let answer = this.query!(from, to, listener);
    answer = answer > 0 ? answer < 1 ? answer : 1 : 0;
    const h = v.heard;
    if (h !== null) {
      h.answers[listener] = answer;
      if (h.hear !== listener) return;
    }
    v.occlusionTarget = answer;
    if (v.occlusion >= 0) return;
    v.occlusion = answer;
    this.write(v);
  }

  /** @internal Another listener hears the sound from now on. Without a glide its walls count at once. */
  take(v: Voice, listener: number, glide: boolean): void {
    const h = v.heard!;
    if (h.answers[listener]! < 0) this.ask(v, listener);
    v.occlusionTarget = h.answers[listener]!;
    if (glide && v.occlusion >= 0) return;
    v.occlusion = v.occlusionTarget;
    this.write(v);
  }

  /** Asks about the listener that hears the sound. False when nobody does. */
  private askHearer(v: Voice): boolean {
    const hear = v.heard === null ? 0 : v.heard.hear;
    if (hear < 0) return false;
    this.ask(v, hear);
    return true;
  }

  /** The listener that would hear voice `i` without its wall, asked about. False when there is none. */
  private askOther(i: number): boolean {
    const v = this.audio.voices[i]!, split = this.audio.split;
    if (split === null || (v.state !== V_PLAYING && v.state !== V_VIRTUAL) || v.spatial === SPATIAL_NONE) return false;
    const other = split.challenger(v);
    if (other < 0) return false;
    this.ask(v, other);
    return true;
  }

  private write(v: Voice): void {
    const o = v.occlusion;
    v.occlusionGain = 1 + (this.gain - 1) * o;
    // By octaves, as pitch is heard.
    v.occlusionHz = o > 0 ? OPEN_HZ * Math.pow(this.cutoff / OPEN_HZ, o) : Infinity;
    if (o > 0) v.shaped = true;
  }

  private moveLevels(): void {
    const levels = this.audio.split!.levels, dt = this.dt > 0 ? this.dt : 0;
    for (let i = 0; i < levels.length; i++) {
      const rate = this.levelRate[i]!;
      if (rate === 0) continue;
      const rest = this.levelTo[i]! - levels[i]!, step = rate * dt;
      if (Math.abs(rest) <= step) { levels[i] = this.levelTo[i]!; this.levelRate[i] = 0; this.levelsMoving--; }
      else levels[i] = levels[i]! + (rest > 0 ? step : -step);
    }
  }

  private update(): void {
    if (this.levelsMoving > 0) this.moveLevels();
    if (this.query === null) return;
    const voices = this.audio.voices, n = voices.length;
    let budget = this.perFrame;
    if (this.owed >= 0) {
      if (this.askOther(this.owed)) budget--;
      this.owed = -1;
    }
    for (let k = 0; k < n && budget > 0; k++) {
      const i = this.cursor;
      this.cursor = i + 1 === n ? 0 : i + 1;
      const v = voices[i];
      // Virtual voices too: one that a wall made inaudible must hear when the wall is gone.
      if ((v.state !== V_PLAYING && v.state !== V_VIRTUAL) || v.spatial === SPATIAL_NONE) continue;
      if (!this.askHearer(v)) continue;
      budget--;
      if (this.audio.split === null) continue;
      if (budget === 0) this.owed = i;
      else if (this.askOther(i)) budget--;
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
    this.audio.walls = null;
    for (const r of this.reverbs) r.dispose();
  }
}

/** Several reverbs and occlusion for `audio`, made on the first call; later calls return the same object. */
export function createRooms(audio: AudioEngine): RoomAcoustics {
  return (audio.parts.rooms ??= new RoomAcoustics(audio)) as RoomAcoustics;
}

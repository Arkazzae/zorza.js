// Several listeners in one engine: the players of a split screen, who share one pair of loudspeakers.
//
// A sound in the world plays once, as the listener hears it for whom it is loudest (distance × cone × walls). Another
// listener takes it over when it is louder by a margin, and the change glides.
//
// Web Audio has one AudioListener for a context. It gets the frame of the lowest listener present, the anchor; a
// PannerNode of a sound that another listener hears is placed where the anchor hears it the same way.
//
// createListeners(audio) is how a game asks for them, so that one without a split screen carries none of this. The
// engine gets a Split when a second listener, a side, a level of a reverb or a named listener is first used; before
// that it does with its one listener what it always did.

import { EngineError } from '../core/assert.ts';
import type { AudioEngine } from './audio.ts';
import { ParamTrack } from './automation.ts';
import { setAux } from './shaping.ts';
import { Listener, setAt } from './spatial.ts';
import { MAX_LISTENERS, MAX_SENDS, SPATIAL_EQUALPOWER, SPATIAL_NONE, SPATIAL_STEREO, V_FREE, V_PENDING, V_PLAYING, V_STOPPING, type Channel, type Voice } from './voice.ts';
/** A sound changes hands only for this much more loudness (1.5 dB), so that players who sway do not pass it around. */
const MARGIN = 10 ** (1.5 / 20);
/** Seconds in which a sound goes over from one listener to another. */
const GLIDE = 0.12;
/** Seconds of each step of a PannerNode's place while it goes over; a game's frame fits in it. */
const RAMP = 0.02;
/** A listener that moves farther than this from one update() to the next has jumped (a respawn, a cut): no glide. */
const JUMP = 3;

/** The walls of createRooms(), as the choice of a listener needs them. */
export interface ListenerWalls {
  /** How much of its gain a wholly blocked sound loses, 0 to 1. */
  readonly loss: number;
  /** Asks what stands between listener `listener` and the voice, and keeps the answer. */
  ask(v: Voice, listener: number): void;
  /** The voice is heard by `listener` from now on: its walls count, at once unless the change glides. */
  take(v: Voice, listener: number, glide: boolean): void;
}

function listenerIndex(index: number): number {
  if (!(Number.isInteger(index) && index >= 0 && index < MAX_LISTENERS)) throw new EngineError(`audio: a listener is 0 to ${MAX_LISTENERS - 1}, not ${index}`);
  return index;
}

/** What one voice knows about its listeners. */
export class Heard {
  readonly split: Split;
  constructor(split: Split) { this.split = split; }
  /** The listener the play named, -1 for none. */
  named = -1;
  /** The listener that hears it, -1 for nobody. */
  hear = -1;
  /** Whether a choice was made since the play started: the first one is taken at once. */
  picked = false;
  /** How far the last change has glided, 0 to 1. */
  w = 0.5;
  /** Something changed that the channel has not been told. */
  dirty = false;
  /** The listener asked about last, of those that might take the sound over. */
  turn = 0;
  /** The last answer about walls for each listener, -1 for never asked. */
  readonly answers = new Float64Array(MAX_LISTENERS);
  // The values as heard now, and as they were when the last change began. Fractions from the start: see Voice.
  gain = 0.5; distanceGain = 0.5; cone = 0.5; distance = 0.5; pan = 0.5; presence = 0.5; side = 0.5;
  fromGain = 0.5; fromDistanceGain = 0.5; fromCone = 0.5; fromDistance = 0.5; fromPan = 0.5; fromPresence = 0.5; fromSide = 0.5;
  /** The level of the send asked for by echo(). */
  echo = 0.5;
  readonly fromEcho = new Float64Array(MAX_SENDS);
  /** Position and direction as the hearing listener has them (right, up, forward). */
  readonly local = new Float64Array(6);
  readonly fromLocal = new Float64Array(6);
  /** The same for the context's listener, in the world: what the PannerNode gets, and what it got last. */
  readonly out = new Float64Array(6);
  readonly written = new Float64Array(6);

  reset(named: number): void {
    this.named = named;
    this.hear = -1;
    this.picked = false;
    this.w = 1;
    this.dirty = false;
    this.turn = 0;
    this.side = 0;
    this.presence = 1;
    this.answers.fill(-1);
  }
}

export class Split {
  private readonly engine: AudioEngine;
  /** 0 is the engine's `listener`. */
  readonly listeners: readonly Listener[];
  /** One bit for each listener present. */
  private present = 1;
  count = 1;
  /** The lowest listener present. */
  first = 0;
  /** The listener whose frame the context's AudioListener has: `first`, from the next update() on. */
  anchor = 0;
  /** The context's listener got a new pose in this update(). */
  moved = false;
  readonly side = new Float64Array(MAX_LISTENERS);
  /** How much of each reverb each listener hears: [listener × MAX_SENDS + send]. */
  readonly levels = new Float64Array(MAX_LISTENERS * MAX_SENDS).fill(1);
  /** Seconds of this update(), in a field: a fraction passed as an argument is boxed. */
  dt = 0.5;
  private readonly score = new Float64Array(MAX_LISTENERS);
  private readonly near = new Float64Array(MAX_LISTENERS);
  /** The side of each channel that has a second stereo panner, and what it was told last. */
  private readonly sides = new Map<Channel, { readonly track: ParamTrack; last: number }>();
  /** Where each listener was at the last update(), which of them have been seen there, and which jumped since. */
  private readonly was = new Float64Array(MAX_LISTENERS * 3);
  private seen = 0;
  private jumped = 0;

  constructor(engine: AudioEngine) {
    this.engine = engine;
    this.listeners = [engine.listener, new Listener(), new Listener(), new Listener()];
    for (const v of engine.voices) v.heard = this.adopt(v);
  }

  /** A voice that played before: heard by listener 0, with the values it has. */
  private adopt(v: Voice): Heard {
    const h = new Heard(this);
    h.reset(-1);
    // One that waits to start has no values yet: its first choice is still to come.
    if (v.state === V_FREE || v.state === V_PENDING || v.spatial === SPATIAL_NONE) return h;
    h.hear = 0;
    h.picked = true;
    h.gain = v.spatialGain; h.distanceGain = v.distanceGain; h.cone = v.coneFactor; h.distance = v.distance; h.pan = v.spatialPan;
    if (v.occlusion >= 0) h.answers[0] = v.occlusionTarget;
    const w = h.written, ol = Math.sqrt(v.ox * v.ox + v.oy * v.oy + v.oz * v.oz);
    w[0] = v.x; w[1] = v.y; w[2] = v.z;
    w[3] = ol ? v.ox / ol : 1; w[4] = ol ? v.oy / ol : 0; w[5] = ol ? v.oz / ol : 0;
    return h;
  }

  has(index: number): boolean { return (this.present & (1 << index)) !== 0; }

  add(index: number): void {
    if (this.has(index)) return;
    this.present |= 1 << index;
    this.seen &= ~(1 << index);
    this.count++;
    // Whoever comes back stands somewhere else: the walls of before say nothing.
    for (const v of this.engine.voices) v.heard!.answers[index] = -1;
    this.changed();
  }

  remove(index: number): boolean {
    if (!this.has(index)) return false;
    if (this.count === 1) throw new EngineError(`audio: listener ${index} is the only one, and there is always one`);
    this.present &= ~(1 << index);
    this.count--;
    this.changed();
    return true;
  }

  /** Listeners came or went, or a side changed: every channel is written again. */
  changed(): void {
    let first = 0;
    while (!this.has(first)) first++;
    this.first = first;
    this.touch();
  }

  private touch(): void {
    for (const v of this.engine.voices) v.heard!.dirty = true;
  }

  /**
   * The start of an update(): the context's listener changes its frame here, so that it and every PannerNode are
   * written with one time, and listeners that jumped are noted.
   */
  frame(): Listener {
    if (this.anchor !== this.first) { this.anchor = this.first; this.engine.listenerApplied = -1; this.touch(); }
    this.jumped = 0;
    const was = this.was;
    for (let k = 0; k < MAX_LISTENERS; k++) {
      if (!this.has(k)) continue;
      const p = this.listeners[k]!.position, x = p[0]! - was[k * 3]!, y = p[1]! - was[k * 3 + 1]!, z = p[2]! - was[k * 3 + 2]!;
      if ((this.seen & (1 << k)) !== 0 && x * x + y * y + z * z > JUMP * JUMP) this.jumped |= 1 << k;
      this.seen |= 1 << k;
      was[k * 3] = p[0]!; was[k * 3 + 1] = p[1]!; was[k * 3 + 2] = p[2]!;
    }
    return this.listeners[this.anchor]!;
  }

  /** One frame of a sound that is fading out: that of another listener would turn with the context's listener. */
  fade(v: Voice, now: number): void {
    this.step(v);
    if (v.channel !== null) this.write(v, v.channel, now);
  }

  /** Changes whenever a pose that places this voice does. */
  stamp(v: Voice): number {
    const h = v.heard!;
    return this.listeners[h.hear >= 0 ? h.hear : this.anchor]!.version + this.listeners[this.anchor]!.version;
  }

  /** One frame of a glide. */
  step(v: Voice): void {
    const h = v.heard!;
    if (h.w >= 1) return;
    const w = h.w + (this.dt > 0 ? this.dt : 0) / GLIDE;
    h.w = w < 1 && !(h.hear >= 0 && (this.jumped & (1 << h.hear)) !== 0) ? w : 1;
    h.dirty = true;
  }

  /** One frame of a sounding voice, before its channel is written: a listener that jumped is heard in this update. */
  advance(v: Voice): void {
    this.step(v);
    if (v.spatial !== SPATIAL_NONE) this.pick(v);
  }

  /** The listener of a sounding voice left and it has faded: it gives its channel up. A stream cannot, and keeps it. */
  left(v: Voice, now: number): boolean { return v.heard!.w >= 1 && now >= v.startTime && this.deaf(v); }

  /** Who hears a voice, -1 for nobody and for a sound without a place that names none. */
  hearer(v: Voice): number {
    const h = v.heard!;
    if (h.named >= 0) return this.has(h.named) ? h.named : -1;
    return v.spatial === SPATIAL_NONE ? -1 : h.hear;
  }

  /** Chooses a voice's listener and writes its spatial values as that one hears them. */
  measure(v: Voice): void {
    this.pick(v);
    this.settle(v);
  }

  /** A starting voice's PannerNode, placed for the listener that hears it, and the side of that listener. */
  bind(v: Voice, ch: Channel, t: number, now: number): void {
    const h = v.heard!;
    if (ch.route === 1) this.place(v, ch.panner!, t);
    const side = ch.route === 1 ? h.side : 0;
    if (side !== 0 || ch.shift !== null) {
      this.shift(ch);
      const s = this.sides.get(ch)!;
      s.last = side;
      s.track.set(side, t, now);
    }
    h.dirty = false;
  }

  /** Writes a sounding voice's place into its channel: a PannerNode follows its listener and the context's. */
  write(v: Voice, ch: Channel, now: number): void {
    if (v.spatial === SPATIAL_NONE) return;
    const h = v.heard!;
    const relative = this.moved && h.hear !== this.anchor;
    if (!v.posDirty && !h.dirty && !relative && v.listenerVersion === this.stamp(v)) return;
    this.engine.measureSpatial(v);
    setAux(v);
    if (v.spatial === SPATIAL_STEREO) {
      const pan = v.spatialPan;
      if (Math.abs(ch.lastPan - pan) > 1e-4) { ch.lastPan = pan; ch.panTrack.ramp(pan, 0.02, 'linear', now); }
    } else if (ch.panner !== null && (v.posDirty || h.dirty || h.hear !== this.anchor)) {
      this.place(v, ch.panner, now);
    }
    const aux = v.aux;
    if (!v.shaped && Math.abs(ch.lastAux - aux) > 1e-5) { ch.lastAux = aux; ch.auxTrack.ramp(aux, 0.02, 'linear', now); }
    const side = ch.route === 1 ? h.side : 0;
    if (side !== 0) this.shift(ch);
    const s = this.sides.get(ch);
    if (s !== undefined && Math.abs(s.last - side) > 1e-4) { s.last = side; s.track.ramp(side, 0.02, 'linear', now); }
    h.dirty = false;
    v.posDirty = false;
    v.listenerVersion = this.stamp(v);
  }

  /** Puts a second stereo panner between a channel and its destination, once. */
  private shift(ch: Channel): void {
    if (ch.shift !== null) return;
    const ctx = this.engine.lifecycle.ctx!;
    const shift = ctx.createStereoPanner();
    const track = new ParamTrack(0);
    track.bind(shift.pan, ctx.currentTime);
    this.sides.set(ch, { track, last: 0 });
    ch.out.disconnect();
    ch.out.connect(shift);
    shift.connect(ch.dest!);
    ch.shift = shift;
  }

  /** A spatial sound whose named listener is not there: nobody hears it, and it needs no channel. A stream does. */
  deaf(v: Voice): boolean {
    const h = v.heard!;
    return !v.media && v.spatial !== SPATIAL_NONE && h.named >= 0 && !this.has(h.named);
  }

  /** Chooses the listener of a voice. A voice that is fading out keeps the one it has. */
  pick(v: Voice): void {
    const h = v.heard!;
    if (v.state === V_STOPPING && h.picked) return;
    let want: number;
    if (h.named >= 0) want = this.has(h.named) ? h.named : -1;
    else if (v.spatial === SPATIAL_NONE) return;
    else if (v.head || this.count === 1) want = this.first;
    else want = this.loudest(v, h);
    const old = h.hear;
    if (want === old && h.picked) return;
    // A jump of either side takes over at once, as it moves the sounds of a single listener at once.
    const jumped = (old >= 0 && (this.jumped & (1 << old)) !== 0) || (want >= 0 && (this.jumped & (1 << want)) !== 0);
    const glide = h.picked && !jumped && v.state === V_PLAYING && v.channel !== null;
    if (glide) this.hold(v, h);
    h.w = glide ? 0 : 1;
    h.hear = want;
    h.picked = true;
    h.dirty = true;
    const walls = this.engine.walls;
    if (walls !== null && want >= 0 && v.spatial !== SPATIAL_NONE) walls.take(v, want, glide);
  }

  /** Writes score[k]: the gain at which listener k hears the voice, and near[k]: how far away it is. */
  private rate(v: Voice, k: number): void {
    this.engine.measureFrom(v, this.listeners[k]!);
    const walls = this.engine.walls, answer = v.heard!.answers[k]!;
    this.near[k] = v.distance;
    this.score[k] = walls !== null && answer > 0 ? v.spatialGain * (1 - walls.loss * answer) : v.spatialGain;
  }

  private loudest(v: Voice, h: Heard): number {
    const score = this.score, near = this.near, walls = this.engine.walls;
    for (let k = 0; k < MAX_LISTENERS; k++) if (this.has(k)) this.rate(v, k);
    const current = h.picked && h.hear >= 0 && this.has(h.hear) ? h.hear : -1;
    let asked = 0;
    for (;;) {
      let best = -1;
      for (let k = 0; k < MAX_LISTENERS; k++) {
        if (k === current || !this.has(k)) continue;
        if (best < 0 || score[k]! > score[best]! || (score[k] === score[best] && near[k]! < near[best]!)) best = k;
      }
      if (current >= 0 && !(score[best]! > score[current]! * MARGIN)) return current;
      // Nobody takes a sound over before the walls between the two have been asked about.
      if (walls === null || (asked & (1 << best)) !== 0) return best;
      asked |= 1 << best;
      walls.ask(v, best);
      this.rate(v, best);
    }
  }

  /**
   * A listener that would take the voice over if no wall stood between them, or -1: one never asked about first, else
   * the next in turn. createRooms() asks about it, so that a wall that is gone is noticed. A listener that is quieter
   * than the hearing one even without walls is never asked about.
   */
  challenger(v: Voice): number {
    const h = v.heard!, current = h.hear;
    if (h.named >= 0 || v.head || this.count < 2 || current < 0) return -1;
    this.rate(v, current);
    let found = -1, fresh = -1;
    for (let i = 1; i <= MAX_LISTENERS && fresh < 0; i++) {
      const k = (h.turn + i) % MAX_LISTENERS;
      if (k === current || !this.has(k)) continue;
      this.engine.measureFrom(v, this.listeners[k]!);
      if (!(v.spatialGain > this.score[current]! * MARGIN)) continue;
      if (h.answers[k]! < 0) fresh = k;
      else if (found < 0) found = k;
    }
    if (fresh >= 0) found = fresh;
    if (found >= 0) h.turn = found;
    this.settle(v);
    return found;
  }

  /** Keeps what is heard now, where a glide starts. */
  private hold(v: Voice, h: Heard): void {
    if (v.spatial >= SPATIAL_EQUALPOWER) {
      // Mid-glide, `local` is what place() last made.
      if (h.w >= 1) this.toLocal(v, this.listeners[h.hear >= 0 ? h.hear : this.anchor]!, h.local);
      h.fromLocal.set(h.local);
    }
    for (let i = 0; i < MAX_SENDS; i++) { this.echo(v, i); h.fromEcho[i] = h.echo; }
    h.fromGain = h.gain; h.fromDistanceGain = h.distanceGain; h.fromCone = h.cone; h.fromDistance = h.distance;
    h.fromPan = h.pan; h.fromPresence = h.presence; h.fromSide = h.side;
  }

  /** Writes the voice's spatial values as heard now. */
  settle(v: Voice): void {
    const h = v.heard!;
    if (v.spatial === SPATIAL_NONE) return;
    const deaf = h.named >= 0 && h.hear < 0, w = h.w;
    let side = h.hear >= 0 && !v.head ? this.side[h.hear]! : 0;
    // A sound whose listener left fades where it was.
    if (deaf && w < 1) {
      v.spatialGain = h.fromGain; v.distanceGain = h.fromDistanceGain; v.coneFactor = h.fromCone; v.distance = h.fromDistance;
      v.spatialPan = h.fromPan;
      side = h.fromSide;
    } else {
      this.engine.measureFrom(v, this.listeners[h.hear >= 0 ? h.hear : this.anchor]!);
      // The sound field of a player who sits to one side is narrowed towards that side.
      if (side !== 0 && v.spatial === SPATIAL_STEREO) v.spatialPan = side + v.spatialPan * (1 - Math.abs(side));
    }
    let presence = deaf ? 0 : 1;
    if (w < 1) {
      v.spatialGain = h.fromGain + (v.spatialGain - h.fromGain) * w;
      v.distanceGain = h.fromDistanceGain + (v.distanceGain - h.fromDistanceGain) * w;
      v.coneFactor = h.fromCone + (v.coneFactor - h.fromCone) * w;
      v.distance = h.fromDistance + (v.distance - h.fromDistance) * w;
      v.spatialPan = h.fromPan + (v.spatialPan - h.fromPan) * w;
      presence = h.fromPresence + (presence - h.fromPresence) * w;
      side = h.fromSide + (side - h.fromSide) * w;
    }
    h.gain = v.spatialGain; h.distanceGain = v.distanceGain; h.cone = v.coneFactor; h.distance = v.distance; h.pan = v.spatialPan;
    h.side = side; h.presence = presence;
    v.presence = presence;
  }

  /** Writes into heard.echo what the send to reverb `index` is multiplied with: the level of the listener's room. */
  echo(v: Voice, index: number): void {
    const h = v.heard!;
    const room = h.named >= 0 ? h.named : v.spatial !== SPATIAL_NONE ? h.hear : -1;
    const level = room < 0 ? 1 : this.levels[room * MAX_SENDS + index]!;
    h.echo = h.w < 1 ? h.fromEcho[index]! + (level - h.fromEcho[index]!) * h.w : level;
  }

  private toLocal(v: Voice, l: Listener, out: Float64Array): void {
    const p = l.position, r = l.right, u = l.up, f = l.forward;
    const x = v.x - p[0]!, y = v.y - p[1]!, z = v.z - p[2]!;
    const ol = Math.sqrt(v.ox * v.ox + v.oy * v.oy + v.oz * v.oz);
    const ox = ol ? v.ox / ol : 1, oy = ol ? v.oy / ol : 0, oz = ol ? v.oz / ol : 0;
    out[0] = x * r[0]! + y * r[1]! + z * r[2]!;
    out[1] = x * u[0]! + y * u[1]! + z * u[2]!;
    out[2] = x * f[0]! + y * f[1]! + z * f[2]!;
    out[3] = ox * r[0]! + oy * r[1]! + oz * r[2]!;
    out[4] = ox * u[0]! + oy * u[1]! + oz * u[2]!;
    out[5] = ox * f[0]! + oy * f[1]! + oz * f[2]!;
  }

  /** Writes a PannerNode's position and direction, at context time `t`. */
  place(v: Voice, p: PannerNode, t: number): void {
    const h = v.heard!, out = h.out;
    const hear = h.hear >= 0 ? h.hear : this.anchor;
    if (hear === this.anchor && h.w >= 1) {
      const ol = Math.sqrt(v.ox * v.ox + v.oy * v.oy + v.oz * v.oz);
      out[0] = v.x; out[1] = v.y; out[2] = v.z;
      out[3] = ol ? v.ox / ol : 1; out[4] = ol ? v.oy / ol : 0; out[5] = ol ? v.oz / ol : 0;
    } else {
      if (h.named >= 0 && h.hear < 0) h.local.set(h.fromLocal);
      else {
        this.toLocal(v, this.listeners[hear]!, h.local);
        // Round the head, not through it: a straight line between two places would pass close by and be loud.
        if (h.w < 1) { turn(h, 0); turn(h, 3); }
      }
      const a = this.listeners[this.anchor]!, l = h.local, o = a.position, r = a.right, u = a.up, f = a.forward;
      for (let i = 0; i < 3; i++) {
        out[i] = o[i]! + l[0]! * r[i]! + l[1]! * u[i]! + l[2]! * f[i]!;
        out[i + 3] = l[3]! * r[i]! + l[4]! * u[i]! + l[5]! * f[i]!;
      }
    }
    if (p.positionX) {
      const glide = h.w < 1;
      move(p.positionX, h, 0, t, glide); move(p.positionY, h, 1, t, glide); move(p.positionZ, h, 2, t, glide);
      move(p.orientationX, h, 3, t, glide); move(p.orientationY, h, 4, t, glide); move(p.orientationZ, h, 5, t, glide);
    } else {
      const legacy = p as PannerNode & { setPosition(x: number, y: number, z: number): void; setOrientation(x: number, y: number, z: number): void };
      legacy.setPosition(out[0]!, out[1]!, out[2]!);
      if (v.ox || v.oy || v.oz) legacy.setOrientation(out[3]!, out[4]!, out[5]!);
    }
    h.written.set(out);
  }
}

function move(param: AudioParam, h: Heard, i: number, t: number, glide: boolean): void {
  if (!glide) { setAt(param, h.out[i]!, t); return; }
  param.cancelScheduledValues(t);
  param.setValueAtTime(h.written[i]!, t);
  param.linearRampToValueAtTime(h.out[i]!, t + RAMP);
}

/**
 * The listeners of a split screen, made by createListeners(). Listener 0 is the one audio.setListener() moves, so a
 * game with one player needs none of this. After audio.dispose() it does nothing.
 */
export class AudioListeners {
  private readonly audio: AudioEngine;

  /** @internal */
  constructor(audio: AudioEngine) {
    this.audio = audio;
    audio.listening = index => { listenerIndex(index); return this.split(); };
  }

  /** How many listeners there are, 1 to 4. */
  get count(): number { return this.audio.split?.count ?? 1; }

  /** Whether there is a listener at `index` (0 to 3). */
  has(index: number): boolean {
    listenerIndex(index);
    return this.audio.split?.has(index) ?? index === 0;
  }

  /**
   * Places listener `index` (0 to 3): position, where it faces and its up, in world units. One that is not there yet
   * comes: a sound in the world is then heard once, by the listener it is loudest for.
   */
  set(index: number, px: number, py: number, pz: number, fx: number, fy: number, fz: number, ux: number, uy: number, uz: number): void {
    this.at(index)?.set(px, py, pz, fx, fy, fz, ux, uy, uz);
  }

  /** set() from a world-to-view matrix (column-major), e.g. camera.view. */
  setFromView(index: number, view: ArrayLike<number>): void { this.at(index)?.setFromView(view); }

  /** set() from an eye position and a target (camera.position, camera.target, camera.up). */
  setLookAt(index: number, eye: ArrayLike<number>, target: ArrayLike<number>, up: ArrayLike<number>): void {
    this.at(index)?.set(eye[0], eye[1], eye[2], target[0] - eye[0], target[1] - eye[1], target[2] - eye[2], up[0], up[1], up[2]);
  }

  /** Takes a listener away, when a player leaves. False when there was none at `index`; the only one cannot go. */
  remove(index: number): boolean {
    listenerIndex(index);
    if (this.audio.lifecycle.disposed || (this.audio.split === null && index !== 0)) return false;
    return this.split().remove(index);
  }

  /**
   * Where the player of listener `index` sits, from -1 (left) to 1 (right): the sounds that listener hears are moved to
   * that side. 0 moves nothing.
   */
  setSide(index: number, side: number): void {
    listenerIndex(index);
    if (!(side >= -1 && side <= 1)) throw new EngineError(`audio: the side of a listener is -1 to 1, not ${side}`);
    if (this.audio.lifecycle.disposed || (this.audio.split === null && side === 0)) return;
    const split = this.split();
    split.side[index] = side;
    split.changed();
  }

  /** The listener to write a pose into; null once the engine is disposed. */
  private at(index: number): Listener | null {
    if (this.audio.lifecycle.disposed) return null;
    listenerIndex(index);
    if (index === 0 && this.audio.split === null) return this.audio.listener;
    const split = this.split();
    split.add(index);
    return split.listeners[index]!;
  }

  private split(): Split {
    if (this.audio.split === null) this.audio.split = new Split(this.audio);
    return this.audio.split;
  }
}

/** The listeners of a split screen for `audio`, made on the first call; later calls return the same object. */
export function createListeners(audio: AudioEngine): AudioListeners {
  return (audio.parts.listeners ??= new AudioListeners(audio)) as AudioListeners;
}

/**
 * Turns the three numbers at `at` of `h.local` back towards those of `h.fromLocal` by what is left of the glide: the
 * direction along the great circle, the length in a straight line.
 */
function turn(h: Heard, at: number): void {
  const a = h.fromLocal, b = h.local, w = h.w;
  const ax = a[at]!, ay = a[at + 1]!, az = a[at + 2]!;
  const bx = b[at]!, by = b[at + 1]!, bz = b[at + 2]!;
  const al = Math.sqrt(ax * ax + ay * ay + az * az), bl = Math.sqrt(bx * bx + by * by + bz * bz);
  const dot = al > 1e-9 && bl > 1e-9 ? (ax * bx + ay * by + az * bz) / (al * bl) : 1;
  if (dot > 0.9995) {
    b[at] = ax + (bx - ax) * w; b[at + 1] = ay + (by - ay) * w; b[at + 2] = az + (bz - az) * w;
    return;
  }
  const length = al + (bl - al) * w;
  let x: number, y: number, z: number;
  if (dot < -0.999) {
    // Opposite ways: over the right side, or over the front for a sound that was to the right or left.
    const across = Math.abs(ax) < 0.9 * al;
    const px = across ? 1 : 0, pz = across ? 0 : 1;
    const along = (px * ax + pz * az) / (al * al);
    const qx = px - along * ax, qy = -along * ay, qz = pz - along * az;
    const ql = Math.sqrt(qx * qx + qy * qy + qz * qz);
    const c = Math.cos(Math.PI * w) / al, s = Math.sin(Math.PI * w) / ql;
    x = ax * c + qx * s; y = ay * c + qy * s; z = az * c + qz * s;
  } else {
    const angle = Math.acos(dot), sin = Math.sin(angle);
    const ka = Math.sin((1 - w) * angle) / (sin * al), kb = Math.sin(w * angle) / (sin * bl);
    x = ax * ka + bx * kb; y = ay * ka + by * kb; z = az * ka + bz * kb;
  }
  b[at] = x * length; b[at + 1] = y * length; b[at + 2] = z * length;
}

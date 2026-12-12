// Music: crossfades, intro-then-loop tracks and layered stems.
//
// Tracks play on *decks*: a few GainNodes on the music bus, built once. A new
// track starts on a free deck while the previous deck fades out (equal-power
// by default), and the old deck's voices stop once it is silent.
//
// Sample alignment uses the context clock: every voice of a track is started
// with the same `when` a short lead ahead of now, so stems stay locked to the
// sample, and the loop part of an intro-then-loop track starts exactly at the
// end of the intro (both decoded buffers; streamed sounds cannot be scheduled
// to the sample, so intros and stems require decoded sounds). A single sound
// may also carry its own loop region (loopStart/loopEnd in its definition),
// which is the most robust intro-then-loop form: one source, no seam.

import { EngineError } from '../core/assert.ts';
import { ParamTrack, type Curve } from './automation.ts';
import type { AudioEngine } from './audio.ts';

export interface MusicTrackDef {
  /** A single sound, looped (its definition may set loopStart/loopEnd). */
  sound?: string;
  /** Plays once; `loop` then starts at the intro's last sample. */
  intro?: string;
  loop?: string;
  /** Layered stems started together. */
  stems?: string[];
  /** Initial stem volumes (default 1 each). */
  stemVolumes?: number[];
  /** Deck level for this track, default 1. */
  volume?: number;
  /** Loop the single sound (default true). */
  repeat?: boolean;
}

export interface MusicPlayOptions {
  /** Crossfade from the current track, seconds (default 2). */
  crossfade?: number;
  /** Fade-in when nothing is playing (default: crossfade). */
  fadeIn?: number;
  curve?: Curve;
  /** Seconds into the track. */
  offset?: number;
}

const MAX_PARTS = 10;

class Deck {
  readonly gain: GainNode;
  readonly track: ParamTrack;
  readonly handles = new Int32Array(MAX_PARTS);
  count = 0;
  name = '';
  /** Context time after which a fading deck is silent and its voices stop. */
  releaseAt = Infinity;
  constructor(ctx: BaseAudioContext, dest: AudioNode) {
    this.gain = ctx.createGain();
    this.track = new ParamTrack(0);
    this.track.bind(this.gain.gain, ctx.currentTime);
    this.gain.connect(dest);
  }
}

export class MusicPlayer {
  private readonly engine: AudioEngine;
  private readonly tracks = new Map<string, MusicTrackDef>();
  private decks: Deck[] = [];
  private current: Deck | null = null;
  private readonly busName: string;
  private readonly lead: number;
  private readonly deckCount: number;
  private pending: { name: string; options: MusicPlayOptions } | null = null;

  constructor(engine: AudioEngine, options: { bus?: string; decks?: number; lead?: number } = {}) {
    this.engine = engine;
    this.busName = options.bus ?? 'music';
    this.lead = options.lead ?? 0.05;
    this.deckCount = options.decks ?? 3;
    engine.addUpdater((_dt, now) => this.update(now));
  }

  private ensureDecks(): void {
    if (this.decks.length) return;
    const ctx = this.engine.context;
    const bus = this.engine.mixer.require(this.busName);
    for (let i = 0; i < this.deckCount; i++) this.decks.push(new Deck(ctx, bus.input));
  }

  define(name: string, def: MusicTrackDef): void {
    const parts = (def.sound ? 1 : 0) + (def.intro ? 1 : 0) + (def.loop ? 1 : 0) + (def.stems?.length ?? 0);
    if (parts === 0) throw new EngineError(`music: track '${name}' needs sound, intro+loop or stems`);
    if (parts > MAX_PARTS) throw new EngineError(`music: track '${name}' has more than ${MAX_PARTS} parts`);
    if (def.intro && !def.loop) throw new EngineError(`music: track '${name}' has an intro but no loop`);
    for (const s of [def.sound, def.intro, def.loop, ...(def.stems ?? [])]) {
      if (s && !this.engine.has(s)) throw new EngineError(`music: track '${name}' references unknown sound '${s}'`);
    }
    for (const s of [def.intro, def.loop, ...(def.stems ?? [])]) {
      if (s && this.engine.record(s)!.stream) throw new EngineError(`music: '${s}' is streamed; intros and stems need decoded sounds for sample alignment`);
    }
    this.tracks.set(name, def);
  }

  /** Name of the track playing (or fading in), '' when none. */
  get playing(): string { return this.current ? this.current.name : this.pending ? this.pending.name : ''; }

  /** Starts a track, crossfading from the current one. Before unlock the request waits for it. */
  play(name: string, options: MusicPlayOptions = {}): boolean {
    const def = this.tracks.get(name);
    if (!def) throw new EngineError(`music: unknown track '${name}'`);
    this.ensureDecks();
    if (!this.engine.unlocked) { this.pending = { name, options }; return true; }
    const e = this.engine;
    const now = e.now;
    const cross = Math.max(0, options.crossfade ?? 2);
    const curve = options.curve ?? 'equal-power';
    const old = this.current;
    if (old && old.name === name && old.releaseAt === Infinity) return true;
    const when = now + this.lead;
    // Both sides of the crossfade share `when`, so equal-power sums to unity.
    if (old) this.fadeOutDeck(old, cross, curve, when, now);
    const deck = this.freeDeck(now);
    deck.count = 0;
    deck.name = name;
    deck.releaseAt = Infinity;
    const target = { dest: deck.gain, groupTrack: deck.track };
    const offset = options.offset ?? 0;
    if (def.sound) {
      this.add(deck, e.playInto(def.sound, { when, loop: def.repeat ?? true, offset }, target));
    } else if (def.intro) {
      const intro = e.playInto(def.intro, { when, loop: false, offset }, target);
      this.add(deck, intro);
      const end = intro ? e.endTime(intro) : when;
      const loopStart = Number.isFinite(end) && end > when ? end : when;
      this.add(deck, e.playInto(def.loop!, { when: loopStart, loop: true }, target));
    }
    if (def.stems) {
      for (let i = 0; i < def.stems.length; i++) {
        this.add(deck, e.playInto(def.stems[i], { when, loop: true, offset, volume: def.stemVolumes?.[i] ?? 1 }, target));
      }
    }
    const fadeIn = old ? cross : Math.max(0, options.fadeIn ?? cross);
    deck.track.set(0, now, now);
    deck.track.ramp(def.volume ?? 1, fadeIn, curve, when, now);
    this.current = deck;
    this.pending = null;
    return true;
  }

  /** Stores every part, refused ones as 0, so stem indices stay put. */
  private add(deck: Deck, h: number): void {
    if (deck.count < MAX_PARTS) deck.handles[deck.count++] = h;
  }

  private freeDeck(now: number): Deck {
    let best: Deck | null = null;
    for (const d of this.decks) {
      if (d === this.current) continue;
      if (d.count === 0) return d;
      if (!best || d.releaseAt < best.releaseAt) best = d;
    }
    // Every deck busy: cut the one closest to silence.
    this.stopDeck(best!, now);
    return best!;
  }

  private fadeOutDeck(d: Deck, time: number, curve: Curve, at: number, now: number): void {
    d.track.ramp(0, time, curve, at, now);
    d.releaseAt = at + time;
  }

  private stopDeck(d: Deck, _now: number): void {
    for (let i = 0; i < d.count; i++) this.engine.stop(d.handles[i], 0);
    d.count = 0;
    d.name = '';
    d.releaseAt = Infinity;
  }

  /** Fades the current track out and stops it. */
  stop(fade = 2, curve: Curve = 'equal-power'): void {
    this.pending = null;
    if (!this.current) return;
    const now = this.engine.now;
    this.fadeOutDeck(this.current, fade, curve, now, now);
    this.current = null;
  }

  /** Volume of one stem of the current track (index into def.stems). */
  setStemVolume(stem: number, volume: number, time = 1, curve: Curve = 'linear'): boolean {
    const d = this.current;
    if (!d) return false;
    const def = this.tracks.get(d.name)!;
    if (!def.stems || stem < 0 || stem >= def.stems.length) return false;
    // Stems come after the single sound / intro+loop parts.
    const base = (def.sound ? 1 : 0) + (def.intro ? 2 : 0);
    return this.engine.fade(d.handles[base + stem], volume, time, curve);
  }

  /** Track level (the deck gain), e.g. for a "music quieter in menus" effect. */
  setVolume(volume: number, time = 0.5, curve: Curve = 'linear'): void {
    if (this.current) this.current.track.ramp(volume, time, curve, this.engine.now);
  }

  /** Handles of the current track's voices (intro, loop, stems), for advanced control. */
  handles(out: Int32Array): number {
    const d = this.current;
    if (!d) return 0;
    const n = Math.min(out.length, d.count);
    for (let i = 0; i < n; i++) out[i] = d.handles[i];
    return n;
  }

  private update(now: number): void {
    if (this.pending && this.engine.unlocked) {
      const p = this.pending;
      this.pending = null;
      this.play(p.name, p.options);
    }
    for (let i = 0; i < this.decks.length; i++) {
      const d = this.decks[i];
      if (d.count > 0 && now >= d.releaseAt) this.stopDeck(d, now);
    }
  }
}

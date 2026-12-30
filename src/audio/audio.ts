// The audio engine: sound definitions, loading, voices, buses, spatial
// audio, the frame update. Music and dialogue sit on top (music.ts,
// dialogue.ts) and use the public methods, playInto() and the sound objects.
//
// Time: voice positions, fades and ducking use the context clock
// (ctx.currentTime), so they freeze with the context. Cooldowns, queue ages and
// the idle-suspend timer use the engine clock, the sum of update(dt), which
// keeps running while the context is suspended.
//
// Allocation: update() and the volume, pitch and position writes allocate
// nothing in the engine's own code; reads allocate nothing where V8 inlines the
// getter (test/audio/alloc.test.ts). Per-frame numbers go through fields, not
// arguments or return values: a fraction crossing a call V8 does not inline is
// boxed. play() allocates one AudioBufferSourceNode (Web Audio sources are
// single-use) and the Sound it returns; streamed voices reuse pooled media
// elements.

import { EngineError } from '../core/assert.ts';
import { ParamTrack, dbToGain, type Curve } from './automation.ts';
import { Lifecycle } from './context.ts';
import type { Envelope } from './envelope.ts';
import {
  AudioEvents, EVENT_NAMES, EV_ENDED, EV_ERROR, EV_EXPIRED, EV_REAL, EV_REFUSED, EV_STALLED, EV_STATE, EV_STOLEN, EV_STOPPED, EV_UNLOCKED, EV_VIRTUAL,
} from './events.ts';
import { FormatSupport, rankSources, resolveSpec, type ResolvedSource } from './formats.ts';
import { entryToDef, type LibraryEntry, type LibraryRule } from './library.ts';
import type { ListenerWalls, Split } from './listeners.ts';
import { BufferCache, CacheEntry, ENTRY_ERROR, ENTRY_READY } from './loader.ts';
import { Mixer, type Bus } from './mixer.ts';
import { Reverb, resolveReverb } from './reverb.ts';
import { Listener, coneAt, distanceModelIndex, setAt } from './spatial.ts';
import { Shaper, distanceCurve, setAux } from './shaping.ts';
import { clipFromRegion, groupVariants, parseSprite, startDuration, wholeClip, type SpriteJson, type SpriteRegion } from './sprite.ts';
import { createStats, type AudioStats } from './stats.ts';
import type {
  Alternatives, AudioOptions, BusOptions, CompressorParams, DuckingRule, EnvelopeData, LoadProgress, MediaElementLike,
  PlayOptions, ReverbParams, SnapshotDef, SoundDef, SoundEndReason, SoundState, SourceSpec,
} from './types.ts';
import { Rng, VariantPicker } from './variants.ts';
import {
  Channel, MAX_SLOTS, MediaPlayer, SPATIAL_EQUALPOWER, SPATIAL_HRTF, SPATIAL_NONE, SPATIAL_STEREO, V_FREE, V_PAUSED, V_PENDING,
  V_PLAYING, V_STOPPING, V_VIRTUAL, Voice, WAIT_LOAD, WAIT_TIME, WAIT_UNLOCK, nextGen,
} from './voice.ts';

const STEAL_OLDEST = 0, STEAL_QUIETEST = 1, STEAL_REFUSE = 2;
/** How a channel is let go: stop now, fade then stop, or leave a source that ends on its own. */
const DETACH_HARD = 0, DETACH_DECLICK = 1, DETACH_NATURAL = 2;
/** A naturally ended source may still play its last milliseconds on a live context. */
const TAIL_GUARD = 0.05;

interface SpriteRecord {
  name: string;
  sources: ResolvedSource[];
  regions: Map<string, SpriteRegion>;
}

interface VariantSrc {
  sources: ResolvedSource[] | null;
  /** Stream URLs in playable order (computed on first play). */
  streamRanked?: string[];
  sprite: SpriteRecord | null;
  region: SpriteRegion | null;
  /** A shipped envelope, as data until the envelope code is there (createDialogue brings it). */
  data: EnvelopeData | null;
  envelope: Envelope | null;
}

/** The loudness envelope code. Only lip sync needs it, so createDialogue() hands it to the engine (useEnvelopes). */
export interface EnvelopeCode {
  fromBuffer(buffer: AudioBuffer): Envelope;
  fromData(data: EnvelopeData): Envelope;
  sample(envelope: Envelope, t: number): number;
}

export class SoundRecord {
  readonly name: string;
  readonly index: number;
  readonly def: SoundDef;
  readonly stream: boolean;
  readonly busName: string;
  bus: Bus | null = null;
  /** Language codes ('' when the sound has none). */
  readonly langs: string[];
  readonly variants: VariantSrc[][];
  readonly pickers: VariantPicker[];
  /** Acquired cache entries per language (null until loaded). */
  readonly entries: (CacheEntry | null)[][];
  /** Languages this sound holds references for. */
  readonly held: boolean[];
  volume: number; rate: number; loop: boolean;
  loopStart: number | undefined; loopEnd: number | undefined;
  priority: number; maxInstances: number; steal: number; cooldown: number;
  lastPlay = -Infinity;
  queue: boolean; queueTimeout: number; virtualize: boolean;
  spatial: number; model: number; ref: number; maxDistance: number; rolloff: number;
  coneInner: number; coneOuter: number; coneOuterGain: number;
  air: number; curve: Float64Array | null;
  pitchJitter: number; volumeJitter: number; fadeOut: number;
  wantEnvelope: boolean;
  instances = 0;
  /** Number of load() calls not yet matched by unload(). */
  loadRefs = 0;

  constructor(name: string, index: number, def: SoundDef, variants: VariantSrc[][], langs: string[]) {
    this.name = name; this.index = index; this.def = def;
    this.stream = def.stream === true;
    this.busName = def.bus ?? 'effects';
    this.langs = langs;
    this.variants = variants;
    const select = def.select ?? 'random';
    this.pickers = variants.map(v => new VariantPicker(v.length, select));
    this.entries = variants.map(v => v.map(() => null));
    this.held = variants.map(() => false);
    this.volume = def.volume ?? 1;
    // development only {
    if ('rate' in def) throw new EngineError(`audio: sound '${name}' option 'rate' is now 'pitch': audio.define(name, { pitch: 1.2 })`);
    // } development only
    this.rate = def.pitch ?? 1;
    this.loop = def.loop === true;
    this.loopStart = def.loopStart; this.loopEnd = def.loopEnd;
    this.priority = clampInt(def.priority ?? 128, 0, 255);
    this.maxInstances = Math.max(1, def.maxInstances ?? 32);
    this.steal = def.steal === 'quietest' ? STEAL_QUIETEST : def.steal === 'refuse' ? STEAL_REFUSE : STEAL_OLDEST;
    this.cooldown = Math.max(0, def.cooldown ?? 0);
    const queueDefault = this.loop || this.stream;
    this.queue = (def.whenLocked ?? (queueDefault ? 'queue' : 'drop')) === 'queue';
    this.queueTimeout = def.queueTimeout ?? (queueDefault ? Infinity : 1);
    this.virtualize = def.virtualize ?? this.loop;
    const sp = def.spatial ?? 'none';
    this.spatial = sp === 'stereo' ? SPATIAL_STEREO : sp === 'equalpower' ? SPATIAL_EQUALPOWER : sp === 'hrtf' ? SPATIAL_HRTF : SPATIAL_NONE;
    const d = def.distance ?? {};
    this.model = distanceModelIndex(d.model);
    this.ref = d.ref ?? 1; this.maxDistance = d.max ?? 10000; this.rolloff = d.rolloff ?? 1;
    this.air = d.air ?? 0;
    if (!Number.isFinite(this.air) || this.air < 0) throw new EngineError(`audio: sound '${name}': distance.air needs 0 or more`);
    this.curve = d.curve === undefined ? null : distanceCurve(name, d.curve);
    if (this.curve && (d.model !== undefined || d.ref !== undefined || d.max !== undefined || d.rolloff !== undefined)) {
      throw new EngineError(`audio: sound '${name}': distance.curve stands alone, without model, ref, max or rolloff`);
    }
    this.coneInner = def.cone?.inner ?? 360; this.coneOuter = def.cone?.outer ?? 360; this.coneOuterGain = def.cone?.outerGain ?? 0;
    this.pitchJitter = def.pitchJitter ?? 0;
    this.volumeJitter = def.volumeJitter ?? 0;
    this.fadeOut = def.fadeOut ?? 0;
    this.wantEnvelope = def.envelope === true;
  }
}

/** Writes the context time a voice reaches its clip end from its anchor: Infinity for a loop, a stream or a stopped rate. */
function setEnd(v: Voice): void {
  v.endTime = v.loop || !v.buffer || !(v.rate > 0) ? Infinity : v.anchorTime + (v.clip.end - v.anchorPos) / v.rate;
}

function clampInt(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : Math.round(x);
}

/** Internal extras for music and dialogue. */
export interface PlayTarget {
  dest: AudioNode;
  groupTrack: ParamTrack | null;
}

export class AudioEngine {
  readonly stats: AudioStats = createStats();
  readonly events: AudioEvents;
  /** Listener 0: the one a game with one player has. */
  readonly listener = new Listener();
  /** @internal The listeners of a split screen (listeners.ts), once one of them is more than `listener`. */
  split: Split | null = null;
  /** @internal createListeners(): checks an index and makes `split`. */
  listening: ((index: number) => Split) | null = null;
  /** @internal createRooms(): the walls, as the choice of a listener needs them. */
  walls: ListenerWalls | null = null;
  readonly support = new FormatSupport();
  readonly lifecycle: Lifecycle;
  readonly cache: BufferCache;
  readonly rng: Rng;
  /** Engine clock: sum of update(dt). */
  clock = 0;
  language: string;
  fallbackLanguages: string[];

  /** The options createAudio() was given. */
  private readonly opts: AudioOptions;
  /** @internal The envelope code, once createDialogue() has handed it over. */
  envelopes: EnvelopeCode | null = null;
  /** @internal What createMusic() and createDialogue() made for this engine, so a second call returns it. */
  readonly parts: { music?: object; dialogue?: object; rooms?: object; listeners?: object } = {};
  private mixerRef: Mixer | null = null;
  /** @internal Gains, filters and sends of playing sounds; made with the graph. */
  shaper!: Shaper;
  /** @internal createRooms() answers occlusion here for a voice that starts. */
  startHook: ((v: Voice) => void) | null = null;
  private reverbRef: Reverb | null = null;
  /** @internal */
  readonly voices: Voice[] = [];
  private channels: Channel[] = [];
  private readonly players: MediaPlayer[] = [];
  private readonly sounds: SoundRecord[] = [];
  private readonly byName = new Map<string, SoundRecord>();
  private readonly sprites = new Map<string, SpriteRecord>();
  private readonly pendingBuses: { name: string; options: BusOptions }[] = [];
  private readonly pendingSnapshots: { name: string; def: SnapshotDef }[] = [];
  private readonly pendingDucks: DuckingRule[] = [];
  private serial = 0;
  private updates = 0;
  private updateWatch = false;
  private idleTime = 0;
  private duckDirty = false;
  private seenEvents = 0;
  private seenDropped = 0;
  private callbackCount = 0;
  private callbackCursor = 0;
  private readonly callbacks: (((sound: Sound, reason: SoundEndReason) => void) | null)[];
  private readonly callbackSounds: (Sound | null)[];
  private readonly callbackKinds: number[];
  private readonly declick: number;
  private readonly virtualThreshold: number;
  private readonly maxStreams: number;
  private readyToLoad!: Promise<void>;
  private cancelProbes: (() => void) | null = null;
  private readonly makeElement: (() => MediaElementLike) | null;
  /** @internal The version of the pose the context's AudioListener last got; -1 makes the next update() write it. */
  listenerApplied = -1;
  private cacheVersion = -1;
  private masterVolume = 1;
  private masterMuted = false;
  private hostVolume = 1;
  /** Hooks for music/dialogue, run inside update(); their ends run at dispose(). */
  private readonly updaters: ((dt: number, now: number) => void)[] = [];
  private readonly ends: (() => void)[] = [];
  private readonly finishHooks: ((v: Voice, reason: number) => void)[] = [];

  constructor(options: AudioOptions = {}) {
    this.opts = options;
    const virtualCap = Math.min(MAX_SLOTS, Math.max(1, options.maxVirtualVoices ?? 128));
    for (let i = 0; i < virtualCap; i++) this.voices.push(new Voice(i));
    this.events = new AudioEvents(256);
    // One slot per voice can finish in update(). A burst of steals between
    // updates can grow these arrays independently of the bounded raw log.
    this.callbacks = new Array(this.voices.length).fill(null);
    this.callbackSounds = new Array(this.voices.length).fill(null);
    this.callbackKinds = new Array(this.voices.length).fill(0);
    this.rng = new Rng(options.seed ?? ((Math.random() * 2 ** 32) >>> 0));
    this.language = options.language ?? 'en';
    this.fallbackLanguages = options.fallbackLanguages ?? ['en'];
    this.declick = options.declick ?? 0.005;
    this.virtualThreshold = options.virtualThreshold ?? 0.001;
    this.maxStreams = options.maxStreams ?? 4;
    const g = globalThis as { document?: { createElement(t: string): unknown } };
    this.makeElement = options.createMediaElement ?? (g.document ? () => g.document!.createElement('audio') as MediaElementLike : null);
    this.lifecycle = new Lifecycle({
      context: options.context, createContext: options.createContext, document: options.document, suspendWhenHidden: options.suspendWhenHidden,
    });
    this.lifecycle.onUnlock = () => this.onUnlock();
    this.lifecycle.onState = s => this.onState(s);
    this.lifecycle.onGesture = () => this.onGesture();
    this.lifecycle.onVisibility = h => this.onVisibility(h);
    this.cache = new BufferCache({
      context: () => this.lifecycle.ensure(),
      support: this.support,
      fetch: options.fetch ?? ((url, init) => fetch(url, init)),
      concurrency: options.loadConcurrency ?? 6,
      onDecodeError: () => { this.stats.decodeErrors++; },
      onLoadError: () => { this.stats.loadErrors++; },
      envelope: b => this.envelopes ? this.envelopes.fromBuffer(b) : null,
    });
    if (this.makeElement) {
      try { this.support.queryElement(this.makeElement()); } catch { /* no DOM */ }
    }
    if (options.context) this.graph();
  }

  // ---------------------------------------------------------------- graph

  /** The AudioContext (created on first use, suspended until a gesture). */
  get context(): BaseAudioContext { return this.graph(); }

  get mixer(): Mixer { this.graph(); return this.mixerRef!; }

  /** Context time now. */
  get now(): number { return this.lifecycle.ctx ? this.lifecycle.ctx.currentTime : 0; }

  /** A closed decoder may never reply. Keep the cancellation closure off graph()'s hot path. */
  private probe(ctx: BaseAudioContext): void {
    this.readyToLoad = new Promise(resolve => {
      this.cancelProbes = resolve;
      void this.support.probeDecoding(ctx).then(resolve);
    });
  }

  private graph(): BaseAudioContext {
    const ctx = this.lifecycle.ensure();
    if (this.mixerRef) return ctx;
    this.probe(ctx);
    const mixer = new Mixer(ctx, ctx.destination, this.opts.limiter !== false);
    this.mixerRef = mixer;
    this.shaper = new Shaper(ctx);
    const n = Math.max(1, Math.min(this.voices.length, this.opts.maxVoices ?? 48));
    for (let i = 0; i < n; i++) this.channels.push(new Channel(ctx, i));
    this.stats.channels = n;
    const reverb = this.opts.reverb === undefined ? 'medium-room' : this.opts.reverb;
    if (reverb !== null) {
      this.reverbRef = new Reverb(ctx, resolveReverb(reverb), this.opts.seed ?? 1);
      this.reverbRef.output.connect(mixer.require('reverb').input);
      mixer.attachReverb(this.reverbRef.input);
      this.shaper.inputs[0] = this.reverbRef.input;
    }
    for (const b of this.pendingBuses) this.createBusNow(b.name, b.options);
    for (const s of this.pendingSnapshots) mixer.defineSnapshot(s.name, s.def);
    for (const d of this.pendingDucks) mixer.addDucking(d);
    this.pendingBuses.length = 0; this.pendingSnapshots.length = 0; this.pendingDucks.length = 0;
    for (const r of this.sounds) r.bus = mixer.require(r.busName);
    this.applyMaster(0);
    mixer.setHost(this.hostVolume, 0);
    this.stats.sampleRate = ctx.sampleRate;
    return ctx;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Call from a user-gesture handler if the game handles input itself (the engine also listens). */
  unlock(): void {
    this.graph();
    this.lifecycle.handleGesture();
  }

  get unlocked(): boolean { return this.lifecycle.unlocked; }

  /** Suspends the context on the game's request (paused menu with no sound, etc.). */
  suspendContext(): void { this.lifecycle.suspend('user'); this.pauseStreams(); }

  resumeContext(): void { this.lifecycle.resume(); this.resumeStreams(); }

  private wakeForPlay(): void {
    this.idleTime = 0;
    this.lifecycle.resume('idle');
  }

  setMasterVolume(v: number, time = 0.02): void { this.masterVolume = Math.max(0, v); this.applyMaster(time); }
  setMuted(muted: boolean, time = 0.02): void { this.masterMuted = muted; this.applyMaster(time); }
  get muted(): boolean { return this.masterMuted; }

  /** Volume multiplier set by the host application (for example a per-user game volume), 0..1. Kept separate from master volume. */
  setHostVolume(v: number, time = 0.05): void {
    this.hostVolume = v < 0 ? 0 : v > 1 ? 1 : v;
    if (this.mixerRef) this.mixerRef.setHost(this.hostVolume, time);
  }

  private applyMaster(time: number): void {
    const m = this.mixerRef;
    if (!m) return;
    m.setVolume(m.master, this.masterVolume, time);
    m.setMuted(m.master, this.masterMuted, time);
  }

  private onUnlock(): void {
    this.stats.unlocked = true;
    const now = this.now;
    this.events.push(EV_UNLOCKED, 0, -1, now);
    for (const v of this.voices) {
      if (v.state === V_PENDING && (v.wait & WAIT_UNLOCK)) {
        v.wait &= ~WAIT_UNLOCK;
        if (v.wait === 0) this.startVoice(v, Math.max(now, v.startTime), now);
      }
    }
    for (const p of this.players) if (p.blocked && p.voice) { p.blocked = false; this.playElement(p); }
    this.refreshDucking(now);
  }

  private onState(s: string): void {
    if (s === 'running') this.resumeStreams();
    this.stats.contextState = s;
    this.events.push(EV_STATE, 0, -1, this.now);
  }

  private onGesture(): void {
    // Media elements must be started inside the gesture on some browsers
    // (iOS Safari): queued streams start here, while the context is still
    // resuming; their output flows once it runs.
    const now = this.now;
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      if (v.state === V_PENDING && (v.wait & WAIT_UNLOCK) && v.streamUrl) {
        v.wait &= ~WAIT_UNLOCK;
        if (v.wait === 0) this.startVoice(v, now, now);
      }
    }
    for (const p of this.players) if (p.voice && (p.blocked || p.el.paused) && p.voice.state === V_PLAYING) { p.blocked = false; this.playElement(p, true); }
  }

  private onVisibility(hidden: boolean): void {
    if (hidden) this.pauseStreams(); else this.resumeStreams();
  }

  private pauseStreams(): void {
    for (const p of this.players) if (p.voice && !p.el.paused) { p.el.pause(); p.pausedBySuspend = true; }
  }

  private resumeStreams(): void {
    if (this.lifecycle.suspendedBy || !this.lifecycle.running || this.lifecycle.disposed) return;
    for (const p of this.players) if (p.pausedBySuspend && p.voice) { p.pausedBySuspend = false; this.playElement(p); }
  }

  dispose(): void {
    if (this.lifecycle.disposed) return;
    const now = this.now;
    for (const v of this.voices) if (v.state !== V_FREE) this.finish(v, EV_STOPPED, now);
    this.callbacks.fill(null);
    this.callbackSounds.fill(null);
    this.callbackCount = 0;
    for (const p of this.players) { p.el.pause(); p.el.removeAttribute('src'); p.node.disconnect(); }
    for (const c of this.channels) c.dispose();
    this.reverbRef?.dispose();
    this.mixerRef?.dispose();
    this.lifecycle.dispose();
    this.cancelProbes?.();
    this.cancelProbes = null;
    for (const rec of this.sounds) {
      rec.loadRefs = 0;
      for (let li = 0; li < rec.langs.length; li++) this.dropLanguage(rec, li);
    }
    this.cache.clear();
    this.stats.buffers = this.stats.bufferBytes = this.stats.loading = 0;
    this.stats.contextState = 'closed';
    for (const end of this.ends) end();
  }

  // ---------------------------------------------------------------- definitions

  /** Defines a sound. Load time; throws on invalid definitions. */
  define(name: string, def: SoundDef): number {
    if (this.byName.has(name)) throw new EngineError(`audio: sound '${name}' already defined`);
    const toVariants = (list: Alternatives[]): VariantSrc[] => list.map(a => this.variantFrom(a, name, def.envelope));
    let langs: string[];
    let variants: VariantSrc[][];
    if (def.languages) {
      langs = Object.keys(def.languages);
      if (langs.length === 0) throw new EngineError(`audio: sound '${name}' has an empty languages map`);
      variants = langs.map(l => {
        // A language maps to its takes: 'a.mp3' is one take, ['a_01.mp3', 'a_02.mp3']
        // two, [['a.ogg', 'a.mp3']] one take in two formats.
        const v = def.languages![l];
        const list = Array.isArray(v) ? (v as Alternatives[]) : [v as Alternatives];
        return list.map(a => this.variantFrom(a, name, envelopeFor(def.envelope, l)));
      });
    } else if (def.variants) {
      if (def.variants.length === 0) throw new EngineError(`audio: sound '${name}' has no variants`);
      langs = ['']; variants = [toVariants(def.variants)];
    } else if (def.src !== undefined) {
      langs = ['']; variants = [toVariants([def.src])];
    } else {
      throw new EngineError(`audio: sound '${name}' needs src, variants or languages`);
    }
    if (def.stream) {
      for (const l of variants) for (const v of l) if (!v.sources || v.sources.some(s => !s.url)) throw new EngineError(`audio: stream '${name}' needs URL sources (no bytes or sprites)`);
    }
    const rec = new SoundRecord(name, this.sounds.length, def, variants, langs);
    if (this.mixerRef) rec.bus = this.mixerRef.require(rec.busName);
    this.sounds.push(rec);
    this.byName.set(name, rec);
    if (def.preload) void this.load(name);
    return rec.index;
  }

  private variantFrom(a: Alternatives, name: string, envelope: SoundDef['envelope']): VariantSrc {
    const list: SourceSpec[] = Array.isArray(a) ? a : [a];
    const data = envelope && typeof envelope === 'object' && 'rate' in envelope ? envelope as EnvelopeData : null;
    const env = data && this.envelopes ? this.envelopes.fromData(data) : null;
    if (list.length === 1 && typeof list[0] === 'object' && 'sprite' in list[0]) {
      const ref = list[0] as { sprite: string; region: string };
      const sprite = this.sprites.get(ref.sprite);
      if (!sprite) throw new EngineError(`audio: sound '${name}' references unknown sprite '${ref.sprite}'`);
      const region = sprite.regions.get(ref.region);
      if (!region) throw new EngineError(`audio: sprite '${ref.sprite}' has no region '${ref.region}'`);
      return { sources: null, sprite, region, data, envelope: env };
    }
    const sources: ResolvedSource[] = [];
    for (const s of list) {
      const r = resolveSpec(s);
      if (!r) throw new EngineError(`audio: sound '${name}': sprite references cannot be mixed with files`);
      sources.push(r);
    }
    if (sources.length === 0) throw new EngineError(`audio: sound '${name}' has an empty source list`);
    return { sources, sprite: null, region: null, data, envelope: env };
  }

  /**
   * Defines a sprite file and one sound per region ('name/region'), plus a
   * variant sound for each group of regions named base_01, base_02… ('name/base').
   */
  defineSprite(name: string, json: SpriteJson, def: Omit<SoundDef, 'src' | 'variants' | 'languages'> = {}, src?: Alternatives): string[] {
    const parsed = parseSprite(json, src);
    const list: SourceSpec[] = Array.isArray(parsed.src) ? parsed.src : [parsed.src];
    const sources = list.map(s => { const r = resolveSpec(s); if (!r) throw new EngineError(`audio: sprite '${name}' src must be files`); return r; });
    const regions = new Map<string, SpriteRegion>();
    for (const r of parsed.regions) regions.set(r.name, r);
    this.sprites.set(name, { name, sources, regions });
    const defined: string[] = [];
    for (const r of parsed.regions) {
      const id = `${name}/${r.name}`;
      this.define(id, { ...def, loop: def.loop ?? r.loop, src: { sprite: name, region: r.name } });
      defined.push(id);
    }
    for (const [base, members] of groupVariants(parsed.regions.map(r => r.name))) {
      if (members.length < 2 && members[0] === base) continue;
      const id = `${name}/${base}`;
      if (this.byName.has(id)) continue;
      this.define(id, { ...def, variants: members.map(m => ({ sprite: name, region: m })) });
      defined.push(id);
    }
    return defined;
  }

  /**
   * Defines one sound per library entry (see library.ts). `defaultLanguage` is
   * the language of unsuffixed files (for example 'en'). Returns the ids.
   */
  defineLibrary(entries: readonly LibraryEntry[], rules: readonly LibraryRule[] = [], options: { prefix?: string; defaultLanguage?: string } = {}): string[] {
    const ids: string[] = [];
    const prefix = options.prefix ?? '';
    for (const e of entries) {
      const def = entryToDef(e, options.defaultLanguage ?? 'en', rules);
      this.define(prefix + e.id, def);
      ids.push(prefix + e.id);
    }
    return ids;
  }

  /** Sound index for hot paths (play(index) skips the name lookup). −1 when unknown. */
  soundIndex(name: string): number { return this.byName.get(name)?.index ?? -1; }
  soundName(index: number): string { return this.sounds[index]?.name ?? ''; }
  has(name: string): boolean { return this.byName.has(name); }
  record(name: string | number): SoundRecord | undefined {
    return typeof name === 'number' ? this.sounds[name] : this.byName.get(name);
  }

  // ---------------------------------------------------------------- loading

  /** Index into rec.langs for the current language and fallbacks. */
  langIndex(rec: SoundRecord, requested?: string): number {
    if (rec.langs.length === 1) return 0;
    if (requested) { const i = rec.langs.indexOf(requested); if (i >= 0) return i; }
    let i = rec.langs.indexOf(this.language);
    if (i >= 0) return i;
    for (const f of this.fallbackLanguages) { i = rec.langs.indexOf(f); if (i >= 0) return i; }
    return 0;
  }

  private holdLanguage(rec: SoundRecord, li: number): void {
    if (rec.held[li] || rec.stream) { rec.held[li] = true; return; }
    rec.held[li] = true;
    const vs = rec.variants[li], es = rec.entries[li];
    for (let i = 0; i < vs.length; i++) {
      const src = vs[i].sprite ? vs[i].sprite!.sources : vs[i].sources!;
      es[i] = this.cache.acquire(src, rec.wantEnvelope);
    }
  }

  private dropLanguage(rec: SoundRecord, li: number): void {
    if (!rec.held[li]) return;
    rec.held[li] = false;
    const es = rec.entries[li];
    for (let i = 0; i < es.length; i++) { const e = es[i]; if (e) this.cache.release(e); es[i] = null; }
  }

  /**
   * Loads sounds (names or a single name) for the current language, plus any
   * `languages` listed (e.g. both languages for a bilingual game). Resolves
   * when every file is decoded or failed; never rejects. Calls onProgress as
   * bytes arrive and files finish.
   */
  load(names: string | readonly string[], onProgress?: (p: LoadProgress) => void, languages?: readonly string[]): Promise<LoadProgress> {
    const list = typeof names === 'string' ? [names] : names;
    const recs: SoundRecord[] = [];
    for (const n of list) {
      const rec = this.byName.get(n);
      if (!rec) throw new EngineError(`audio: load: unknown sound '${n}'`);
      recs.push(rec);
    }
    this.graph();
    for (const rec of recs) rec.loadRefs++;
    // Sources are ranked by what decodeAudioData really accepts, so wait for
    // the probes (started with the context, a few ms) before choosing files.
    return this.readyToLoad.then(() => {
      if (this.lifecycle.disposed) return this.track([]);
      const entries = new Set<CacheEntry>();
      for (const rec of recs) {
        if (rec.loadRefs === 0) continue; // unloaded meanwhile
        const want = [this.langIndex(rec)];
        if (languages && rec.langs.length > 1) for (const l of languages) { const i = rec.langs.indexOf(l); if (i >= 0 && !want.includes(i)) want.push(i); }
        for (const li of want) {
          this.holdLanguage(rec, li);
          for (const e of rec.entries[li]) if (e) entries.add(e);
        }
      }
      return this.track([...entries], onProgress);
    });
  }

  /** Loads every defined sound. */
  loadAll(onProgress?: (p: LoadProgress) => void): Promise<LoadProgress> {
    return this.load(this.sounds.map(s => s.name), onProgress);
  }

  private track(entries: CacheEntry[], onProgress?: (p: LoadProgress) => void): Promise<LoadProgress> {
    const p: LoadProgress = { done: 0, total: entries.length, bytesLoaded: 0, bytesTotal: 0, failed: 0 };
    const report = (): void => {
      let done = 0, failed = 0, bl = 0, bt = 0;
      for (const e of entries) {
        if (e.state === ENTRY_READY) done++; else if (e.state === ENTRY_ERROR) { done++; failed++; }
        bl += e.bytesLoaded; bt += e.bytesTotal;
      }
      p.done = done; p.failed = failed; p.bytesLoaded = bl; p.bytesTotal = bt;
      if (!this.lifecycle.disposed) onProgress?.(p);
    };
    if (onProgress) for (const e of entries) e.listeners.add(report);
    return Promise.all(entries.map(e => e.promise ?? Promise.resolve(e))).then(() => {
      for (const e of entries) e.listeners.delete(report);
      report();
      return p;
    });
  }

  /** Bytes as one file, for sounds whose src is a byte source (asset packs). */
  isLoaded(name: string): boolean {
    if (this.lifecycle.disposed) return false;
    const rec = this.byName.get(name);
    if (!rec) return false;
    if (rec.stream) return true;
    const li = this.langIndex(rec);
    const es = rec.entries[li];
    return es.length > 0 && es.every(e => e !== null && e.state === ENTRY_READY);
  }

  /** Releases one load() of the sounds; buffers go when nothing references them. Stops their voices when fully unloaded. */
  unload(names: string | readonly string[]): void {
    const list = typeof names === 'string' ? [names] : names;
    const now = this.now;
    for (const n of list) {
      const rec = this.byName.get(n);
      if (!rec || rec.loadRefs === 0) continue;
      if (--rec.loadRefs > 0) continue;
      for (const v of this.voices) if (v.state !== V_FREE && v.sound === rec.index) this.kill(v, EV_STOPPED, now);
      for (let li = 0; li < rec.langs.length; li++) this.dropLanguage(rec, li);
    }
  }

  /**
   * Switches language; loaded multilingual sounds load the new language and
   * release the others except those in `keep`.
   */
  setLanguage(language: string, fallback?: string[], keep: readonly string[] = []): Promise<LoadProgress> {
    this.language = language;
    if (fallback) this.fallbackLanguages = fallback;
    if (!this.lifecycle.ctx) return Promise.resolve({ done: 0, total: 0, bytesLoaded: 0, bytesTotal: 0, failed: 0 });
    return this.readyToLoad.then(() => this.lifecycle.disposed ? this.track([]) : this.switchLanguage(keep));
  }

  private switchLanguage(keep: readonly string[]): Promise<LoadProgress> {
    const entries = new Set<CacheEntry>();
    for (const rec of this.sounds) {
      if (rec.loadRefs === 0 || rec.langs.length < 2) continue;
      const li = this.langIndex(rec);
      this.holdLanguage(rec, li);
      for (const e of rec.entries[li]) if (e) entries.add(e);
      // Languages loaded explicitly through load(…, languages) stay; the previous default goes.
      for (let k = 0; k < rec.langs.length; k++) if (k !== li && !keep.includes(rec.langs[k])) this.dropLanguage(rec, k);
    }
    return this.track([...entries]);
  }

  /**
   * Defines a sound from an AudioBuffer made in code (procedural content,
   * tests): no fetch, no decode, already loaded.
   */
  registerBuffer(name: string, buffer: AudioBuffer, def: Omit<SoundDef, 'src' | 'variants' | 'languages' | 'stream'> = {}): number {
    const key = `buffer:${name}`;
    if (this.cache.entries.has(key)) throw new EngineError(`audio: buffer '${name}' already registered`);
    const e = new CacheEntry(key, []);
    e.state = ENTRY_READY;
    e.buffer = buffer;
    e.refs = 1;
    e.bytes = buffer.length * buffer.numberOfChannels * 4;
    e.wantEnvelope = def.envelope === true;
    if (e.wantEnvelope && this.envelopes) e.envelope = this.envelopes.fromBuffer(buffer);
    this.cache.entries.set(key, e);
    this.cache.version++;
    const index = this.define(name, { ...def, src: { bytes: new ArrayBuffer(0), key } });
    const rec = this.sounds[index];
    rec.loadRefs = 1;
    rec.held[0] = true;
    rec.entries[0][0] = e;
    return index;
  }

  // ---------------------------------------------------------------- voices: lookup

  /** The sound every refused play returns: dead from the start. */
  private readonly refused = new Sound(this, null, 0);

  // ---------------------------------------------------------------- play

  /** From the first play: a game that never calls update() hears sounds that never free their voices; say so once. */
  private watchUpdate(): void {
    // The timer in a method of its own: a function that makes a closure allocates its context on every call.
    if (!this.updateWatch) this.startWatch();
  }

  private startWatch(): void {
    this.updateWatch = true;
    const t = setTimeout(() => {
      if (this.updates === 0 && !this.lifecycle.disposed) {
        console.warn('zorzajs/audio: no audio.update(dt) 2 s after the first play(); call it each frame');
      }
    }, 2000);
    (t as { unref?: () => void }).unref?.();
  }

  /** @internal createDialogue() hands over the envelope code; envelopes of sounds already defined or loaded are made now. */
  useEnvelopes(code: EnvelopeCode): void {
    if (this.envelopes) return;
    this.envelopes = code;
    for (const r of this.sounds) for (const list of r.variants) for (const vs of list) if (vs.data) vs.envelope = code.fromData(vs.data);
    for (const e of this.cache.entries.values()) if (e.wantEnvelope && e.buffer && !e.envelope) e.envelope = code.fromBuffer(e.buffer);
  }

  /**
   * Plays a sound and returns it. A refused play returns a sound that is already over (`playing` false); a sound that
   * ends, is stopped or is stolen stays over, and its writes do nothing.
   */
  play(sound: string | number, o?: PlayOptions): Sound {
    // development only {
    if (o && 'rate' in o) throw new EngineError("audio: play() option 'rate' is now 'pitch': audio.play(name, { pitch: 1.2 })");
    // } development only
    return this.playInto(sound, o, null);
  }

  playInto(sound: string | number, o: PlayOptions | undefined, target: PlayTarget | null, head = false): Sound {
    this.watchUpdate();
    const rec = typeof sound === 'number' ? this.sounds[sound] : this.byName.get(sound);
    if (!rec || this.lifecycle.disposed) { this.stats.refusedPlays++; this.events.push(EV_REFUSED, 0, rec ? rec.index : -1, this.now); return this.refused; }
    if (o?.listener !== undefined) this.needListeners('play({ listener })')(o.listener);
    const ctx = this.graph();
    const now = ctx.currentTime;
    if (rec.cooldown > 0 && this.clock - rec.lastPlay < rec.cooldown) return this.refuse(rec, now);

    // Language and variant.
    let li = this.langIndex(rec, o?.language);
    if (!rec.stream && !this.languageReady(rec, li)) {
      for (let k = 0; k < rec.langs.length; k++) if (this.languageReady(rec, k)) { li = k; break; }
    }
    const nv = rec.variants[li].length;
    let vi = o?.variant !== undefined ? clampInt(o.variant, 0, nv - 1) : rec.pickers[li].pick(this.rng);
    let entry: CacheEntry | null = null;
    let wait = 0;
    if (!rec.stream) {
      entry = rec.entries[li][vi];
      if (!entry || entry.state !== ENTRY_READY) {
        // Prefer a variant that is ready.
        for (let k = 0; k < nv; k++) { const e = rec.entries[li][k]; if (e && e.state === ENTRY_READY) { vi = k; entry = e; break; } }
      }
      if (entry ? entry.state === ENTRY_ERROR : rec.loadRefs === 0) return this.refuse(rec, now);
      if (!entry || entry.state !== ENTRY_READY) wait |= WAIT_LOAD;
    }
    if (!this.lifecycle.unlocked) wait |= WAIT_UNLOCK;
    if ((wait & (WAIT_LOAD | WAIT_UNLOCK)) && !rec.queue) return this.refuse(rec, now);
    const when = o?.when !== undefined && o.when > now ? o.when : now;
    if (rec.stream && when > now) wait |= WAIT_TIME;

    // Per-sound limit.
    if (rec.instances >= rec.maxInstances) {
      if (rec.steal === STEAL_REFUSE) return this.refuse(rec, now);
      const victim = this.instanceVictim(rec);
      if (!victim) return this.refuse(rec, now);
      this.kill(victim, EV_STOLEN, now);
    }
    const priority = o?.priority !== undefined ? clampInt(o.priority, 0, 255) : rec.priority;
    let v = this.allocVoice();
    if (!v) {
      const victim = this.recordVictim(priority);
      if (!victim) return this.refuse(rec, now);
      this.kill(victim, EV_STOLEN, now);
      v = this.allocVoice()!;
    }

    // Initialise the record.
    const bus = o?.bus ? this.mixerRef!.require(o.bus) : rec.bus!;
    v.sound = rec.index;
    v.serial = ++this.serial;
    v.priority = priority;
    v.bus = bus;
    v.dest = target ? target.dest : bus.input;
    v.groupTrack = target ? target.groupTrack : null;
    v.language = rec.langs[li];
    v.variant = vi;
    v.loop = o?.loop ?? rec.loop;
    const vs = rec.variants[li][vi];
    if (rec.stream) {
      v.streamUrl = this.streamUrl(rec, vs);
      v.buffer = null;
      wholeClip(Infinity, rec.loopStart, rec.loopEnd, v.loop, v.clip);
      v.clip.end = Infinity;
    } else if (entry) {
      this.bindClip(v, rec, vs, entry);
    } else {
      v.buffer = null; v.envelope = null;
      wholeClip(0, rec.loopStart, rec.loopEnd, v.loop, v.clip);
    }
    v.baseRate = o?.pitch ?? rec.rate;
    v.detune = (o?.detune ?? 0) + this.rng.spread(rec.pitchJitter);
    v.rate = v.baseRate * Math.pow(2, v.detune / 1200);
    v.volume = (o?.volume ?? 1) * rec.volume * (rec.volumeJitter ? dbToGain(this.rng.spread(rec.volumeJitter)) : 1);
    v.fadeIn = o?.fadeIn ?? 0;
    v.fadeCurve = o?.fadeCurve ?? 'linear';
    v.gainTrack.unbind();
    // reset() on an unbound track, written out: the volume handed to a call would be boxed.
    v.gainTrack.n = 0;
    v.gainTrack.base = v.fadeIn > 0 ? 0 : v.volume;
    v.muted = false;
    v.pan = o?.pan ?? 0;
    // Streams do not virtualise: a paused element would not advance.
    v.virtualize = rec.virtualize && v.loop && !rec.stream;
    v.spatial = rec.spatial;
    v.head = head;
    v.x = o?.x ?? 0; v.y = o?.y ?? 0; v.z = o?.z ?? 0;
    v.ox = 0; v.oy = 0; v.oz = 0;
    v.model = rec.model; v.ref = rec.ref; v.maxDistance = rec.maxDistance; v.rolloff = rec.rolloff;
    v.coneInner = rec.coneInner; v.coneOuter = rec.coneOuter; v.coneOuterGain = rec.coneOuterGain;
    this.initShape(v, rec, o);
    v.posDirty = true;
    v.listenerVersion = -1;
    v.onEnd = (o?.onEnd ?? null) as Voice['onEnd'];
    v.audibility = 1;
    v.offsetRel = Math.max(0, o?.offset ?? 0);
    if (rec.stream) v.startOffset = v.offsetRel;
    else { this.pos = v.clip.start + v.offsetRel; this.clampPos(v); v.startOffset = this.pos; }
    v.queuedAt = this.clock;
    v.queueTimeout = rec.queueTimeout;
    v.startTime = when;
    v.stopAt = 0;
    v.wait = wait;
    rec.instances++;
    rec.lastPlay = this.clock;
    this.stats.plays++;
    this.wakeForPlay();

    const out = new Sound(this, v, v.serial);
    v.owner = out;
    if (wait !== 0) {
      v.state = V_PENDING;
      return out;
    }
    if (!this.startVoice(v, when, now)) return this.refused;
    return out;
  }

  /** What shaping.ts reads, as a play starts. A function of its own keeps playInto() small. */
  private initShape(v: Voice, rec: SoundRecord, o: PlayOptions | undefined): void {
    v.air = rec.air; v.curve = rec.curve;
    v.gain = o?.gain !== undefined && o.gain >= 0 && o.gain < Infinity ? o.gain : 1;
    v.lowpass = o?.lowpass !== undefined && o.lowpass > 0 ? o.lowpass : Infinity;
    v.sendMask = 0;
    v.presence = 1;
    v.heard?.reset(o?.listener ?? -1);
    v.occlusion = -1; v.occlusionTarget = 0; v.occlusionGain = 1; v.occlusionHz = Infinity;
    v.shaped = v.gain !== 1 || v.lowpass !== Infinity || (v.spatial !== SPATIAL_NONE && (v.air > 0 || v.curve !== null));
    if (o?.reverbSend !== undefined) this.writeSend(v, 0, o.reverbSend);
  }

  private languageReady(rec: SoundRecord, li: number): boolean {
    const es = rec.entries[li];
    for (const e of es) if (e && e.state === ENTRY_READY) return true;
    return false;
  }

  private streamUrl(_rec: SoundRecord, vs: VariantSrc): string {
    if (!vs.streamRanked) vs.streamRanked = rankSources(vs.sources!, this.support, 'stream').map(s => s.url);
    return vs.streamRanked[0] ?? vs.sources![0].url;
  }

  private streamAlternatives(v: Voice): string[] {
    const rec = this.sounds[v.sound];
    const vs = rec.variants[this.langIndexOf(v)][v.variant];
    return vs.streamRanked ?? [];
  }

  private bindClip(v: Voice, rec: SoundRecord, vs: VariantSrc, entry: CacheEntry): void {
    entry = entry.file ?? entry;
    v.buffer = entry.buffer;
    if (vs.region) {
      clipFromRegion(vs.region, v.clip);
      if (rec.loopStart !== undefined || rec.loopEnd !== undefined) {
        v.clip.loopStart = v.clip.start + (rec.loopStart ?? 0);
        v.clip.loopEnd = v.clip.start + (rec.loopEnd ?? vs.region.duration);
      }
    } else {
      wholeClip(entry.buffer ? entry.buffer.duration : 0, rec.loopStart, rec.loopEnd, v.loop, v.clip);
    }
    v.clip.loop = v.loop;
    if (vs.envelope) { v.envelope = vs.envelope; v.envelopeOffset = v.clip.start; }
    else { v.envelope = entry.envelope; v.envelopeOffset = 0; }
  }

  /** Wraps `pos` into the voice's loop (an intro before loopStart plays once), or holds it at the clip end. */
  private clampPos(v: Voice): void {
    const c = v.clip;
    let p = this.pos;
    if (!v.loop) { if (p >= c.end) p = c.end; }
    else if (p >= c.loopEnd) { const len = c.loopEnd - c.loopStart; p = len > 0 ? c.loopStart + (p - c.loopStart) % len : c.loopStart; }
    this.pos = p;
  }

  private refuse(rec: SoundRecord, now: number): Sound {
    this.stats.refusedPlays++;
    this.events.push(EV_REFUSED, 0, rec.index, now);
    return this.refused;
  }

  private allocVoice(): Voice | null {
    for (let i = 0; i < this.voices.length; i++) if (this.voices[i].state === V_FREE) return this.voices[i];
    return null;
  }

  private instanceVictim(rec: SoundRecord): Voice | null {
    let best: Voice | null = null;
    for (const v of this.voices) {
      if (v.state === V_FREE || v.sound !== rec.index) continue;
      if (!best) { best = v; continue; }
      // A voice already fading out goes first.
      if ((v.state === V_STOPPING) !== (best.state === V_STOPPING)) { if (v.state === V_STOPPING) best = v; continue; }
      if (rec.steal === STEAL_QUIETEST) {
        if (v.audibility < best.audibility || (v.audibility === best.audibility && v.serial < best.serial)) best = v;
      } else if (v.serial < best.serial) best = v;
    }
    return best;
  }

  /** Lowest-priority voice record to recycle when every record is in use. */
  private recordVictim(priority: number): Voice | null {
    let best: Voice | null = null;
    for (const v of this.voices) {
      if (v.state === V_FREE || v.priority > priority) continue;
      const rank = v.state === V_VIRTUAL || v.state === V_PENDING || v.state === V_PAUSED ? 0 : 1;
      if (!best) { best = v; continue; }
      const bestRank = best.state === V_VIRTUAL || best.state === V_PENDING || best.state === V_PAUSED ? 0 : 1;
      if (rank !== bestRank) { if (rank < bestRank) best = v; continue; }
      if (v.priority !== best.priority) { if (v.priority < best.priority) best = v; continue; }
      if (v.serial < best.serial) best = v;
    }
    return best;
  }

  /**
   * A channel for `v`: a free one, else one taken from the lowest-priority
   * sounding voice whose priority does not exceed v's (fading voices first,
   * then the quietest, then the oldest). That voice becomes virtual when it
   * can, else it is stolen.
   */
  private acquireChannel(v: Voice, now: number, strict: boolean): Channel | null {
    let free: Channel | null = null;
    const chans = this.channels;
    for (let i = 0; i < chans.length; i++) {
      const c = chans[i];
      if (c.voice) continue;
      // Prefer channels whose previous source has surely finished.
      if (!free || Math.max(c.freeAt, c.tailUntil) < Math.max(free.freeAt, free.tailUntil)) free = c;
    }
    if (free) return free;
    let victim: Voice | null = null;
    for (let i = 0; i < chans.length; i++) {
      const u = chans[i].voice!;
      if (u === v) continue;
      if (strict ? u.priority >= v.priority : u.priority > v.priority) continue;
      if (!victim) { victim = u; continue; }
      if (u.priority !== victim.priority) { if (u.priority < victim.priority) victim = u; continue; }
      if ((u.state === V_STOPPING) !== (victim.state === V_STOPPING)) { if (u.state === V_STOPPING) victim = u; continue; }
      if (u.audibility !== victim.audibility) { if (u.audibility < victim.audibility) victim = u; continue; }
      if (u.serial < victim.serial) victim = u;
    }
    if (!victim) return null;
    const ch = victim.channel!;
    if (victim.virtualize && victim.state === V_PLAYING) this.virtualise(victim, now);
    else this.kill(victim, EV_STOLEN, now);
    return ch;
  }

  /** Starts a voice (from play() or pending) at context time `at`. Returns false if it was refused. */
  private startVoice(v: Voice, at: number, now: number): boolean {
    v.wait = 0;
    v.anchorTime = at;
    v.anchorPos = v.startOffset;
    v.startTime = at;
    setEnd(v);
    // The fade-in starts when the voice does (queued voices start late).
    if (v.fadeIn > 0) { v.gainTrack.reset(0); v.gainTrack.ramp(v.volume, v.fadeIn, v.fadeCurve, at, now); }
    if (v.streamUrl && !this.acquirePlayer(v)) { this.finishRefused(v, now); return false; }
    const deaf = this.split?.deaf(v);
    const ch = deaf ? null : this.acquireChannel(v, now, false);
    if (!ch) {
      if (v.virtualize || deaf) {
        v.state = V_VIRTUAL;
        this.stats.virtualisations++;
        this.events.push(EV_VIRTUAL, v.handle, v.sound, now);
        return true;
      }
      this.finishRefused(v, now);
      return false;
    }
    this.bindChannel(v, ch, at, now, false);
    this.duckDirty = true;
    this.refreshDucking(now);
    return true;
  }

  private finishRefused(v: Voice, now: number): void {
    const rec = this.sounds[v.sound];
    this.stats.refusedPlays++;
    for (const hook of this.finishHooks) hook(v, EV_REFUSED);
    this.release(v, now);
    this.events.push(EV_REFUSED, 0, rec.index, now);
  }

  /** Connects a voice to a channel and starts its source at max(at, channel free time). */
  private bindChannel(v: Voice, ch: Channel, at: number, now: number, declickIn: boolean): void {
    const ctx = this.lifecycle.ctx!;
    const quantum = 1 / ctx.sampleRate;
    let t = at;
    // Start strictly after a stolen voice's declick so its ramp-end event survives
    // the cancelScheduledValues(t) in bind().
    if (ch.freeAt >= t) t = ch.freeAt + quantum;
    if (t > at) {
      // Delayed by a stolen voice's declick: shift the timeline.
      const shift = t - at;
      v.anchorTime += shift; v.startTime += shift;
      if (v.endTime !== Infinity) v.endTime += shift;
    }
    ch.voice = v;
    v.channel = ch;
    if (v.heard !== null) v.heard.w = 1;
    const route = v.spatial >= SPATIAL_EQUALPOWER ? 1 : 0;
    if (route === 1) this.configurePanner(v, ch.ensurePanner(ctx), t);
    ch.routeTo(route, v.dest!);
    if (declickIn) { ch.gateTrack.set(0, t, now); ch.gateTrack.ramp(1, this.declick, 'linear', t, now); }
    else ch.gateTrack.set(1, t, now);
    v.gainTrack.bind(ch.amp.gain, t);
    // What a game's occlusion query throws reaches play(), and the sound gives its channel back.
    try {
      this.measureSpatial(v);
      if (this.startHook !== null) this.startHook(v);
    } catch (error) { this.finishRefused(v, now); throw error; }
    this.split?.bind(v, ch, t, now);
    setAux(v);
    ch.lastAux = v.aux;
    ch.lastPan = v.spatial === SPATIAL_STEREO ? v.spatialPan : v.spatial === SPATIAL_NONE ? v.pan : 0;
    ch.auxTrack.set(ch.lastAux, t, now);
    ch.panTrack.set(ch.lastPan, t, now);
    if (v.shaped || ch.filter !== null || ch.sends.length !== 0) {
      if (v.sendMask !== 0) this.mixerRef!.estimate(now);
      const s = this.shaper;
      s.at = t; s.now = now;
      s.apply(v, ch, true);
    }
    v.listenerVersion = this.split?.stamp(v) ?? this.listener.version;
    v.posDirty = false;
    if (v.media) this.connectPlayer(v, ch);
    else this.startSource(v, ch, t, this.positionAt(v, t));
    v.state = V_PLAYING;
  }

  private startSource(v: Voice, ch: Channel, t: number, pos: number): void {
    const ctx = this.lifecycle.ctx!;
    const s = ctx.createBufferSource();
    s.buffer = v.buffer;
    s.playbackRate.value = v.rate;
    if (v.loop) { s.loop = true; s.loopStart = v.clip.loopStart; s.loopEnd = v.clip.loopEnd; }
    s.connect(ch.gate);
    s.onended = ch.onEnded;
    ch.sourceEnded = false;
    ch.source = s;
    const d = startDuration(pos, v.loop, v.clip, v.buffer!.duration);
    if (d < 0) s.start(t, pos); else s.start(t, pos, d);
  }

  /**
   * Frees the channel. DETACH_DECLICK fades the gate and stops the source
   * after it; DETACH_HARD stops at once; DETACH_NATURAL leaves a source that
   * has reached (or been scheduled to reach) its end alone: on a live context
   * a source starts a little after its nominal time, so stopping it at the
   * modelled end could cut its last milliseconds without a fade.
   */
  private detachChannel(v: Voice, now: number, mode: number): void {
    const ch = v.channel;
    if (!ch) return;
    const fade = mode === DETACH_DECLICK;
    const end = fade ? now + this.declick : now;
    if (fade) ch.gateTrack.ramp(0, this.declick, 'linear', now);
    const s = ch.source;
    if (s) {
      s.onended = null;
      if (mode !== DETACH_NATURAL) { try { s.stop(end); } catch { /* not started */ } }
      ch.source = null;
    }
    if (v.media) this.disconnectPlayer(v, end);
    v.gainTrack.unbind();
    ch.voice = null;
    ch.freeAt = fade ? end : -Infinity;
    ch.tailUntil = mode === DETACH_NATURAL ? now + TAIL_GUARD : now;
    v.channel = null;
  }

  private configurePanner(v: Voice, p: PannerNode, t: number): void {
    p.panningModel = v.spatial === SPATIAL_HRTF ? 'HRTF' : 'equalpower';
    p.distanceModel = v.model === 0 ? 'linear' : v.model === 2 ? 'exponential' : 'inverse';
    p.refDistance = v.ref; p.maxDistance = v.maxDistance; p.rolloffFactor = v.rolloff;
    // A curve is applied by the aux gain: the panner keeps only the side and the cone.
    if (v.curve !== null) { p.distanceModel = 'inverse'; p.refDistance = 1; p.rolloffFactor = 0; }
    p.coneInnerAngle = v.coneInner; p.coneOuterAngle = v.coneOuter; p.coneOuterGain = v.coneOuterGain;
    if (this.split === null) this.writePannerPosition(v, p, t);
  }

  private writePannerPosition(v: Voice, p: PannerNode, t: number): void {
    if (p.positionX) {
      setAt(p.positionX, v.x, t); setAt(p.positionY, v.y, t); setAt(p.positionZ, v.z, t);
      const ol = Math.sqrt(v.ox * v.ox + v.oy * v.oy + v.oz * v.oz);
      setAt(p.orientationX, ol ? v.ox / ol : 1, t); setAt(p.orientationY, ol ? v.oy / ol : 0, t); setAt(p.orientationZ, ol ? v.oz / ol : 0, t);
    } else {
      const legacy = p as PannerNode & { setPosition(x: number, y: number, z: number): void; setOrientation(x: number, y: number, z: number): void };
      legacy.setPosition(v.x, v.y, v.z);
      if (v.ox || v.oy || v.oz) legacy.setOrientation(v.ox, v.oy, v.oz);
    }
  }

  /** @internal Writes the voice's spatial values as heard: by the one listener, or by the one listeners.ts chooses. */
  measureSpatial(v: Voice): void {
    if (v.spatial === SPATIAL_NONE) { v.spatialGain = 1; v.distanceGain = 1; v.coneFactor = 1; v.spatialPan = 0; }
    else if (this.split === null) this.measureFrom(v, this.listener);
    this.split?.measure(v);
  }

  /**
   * @internal Writes v.distance, v.spatialGain (distance × cone, the spec formulas) and v.spatialPan of a spatial voice
   * for one listener. Results go into fields: doubles returned from calls V8 does not inline are boxed, and these run
   * every frame for moving voices.
   */
  measureFrom(v: Voice, l: Listener): void {
    l.locateAt(v);
    const d = l.lastDistance, ref = v.ref, max = v.maxDistance, roll = v.rolloff;
    v.distance = d;
    let g: number;
    const c = v.curve;
    if (c !== null) {
      // Straight lines between the points, the end values beyond them.
      let i = 0;
      while (i < c.length && c[i] <= d) i += 2;
      g = i === 0 ? c[1] : i === c.length ? c[i - 1] : c[i - 1] + (c[i + 1] - c[i - 1]) * (d - c[i - 2]) / (c[i] - c[i - 2]);
    } else if (v.model === 0) {
      const dd = d < ref ? ref : d > max ? max : d, r = roll > 1 ? 1 : roll < 0 ? 0 : roll;
      g = max > ref ? 1 - (r * (dd - ref)) / (max - ref) : 1;
    } else {
      const dd = d < ref ? ref : d;
      g = ref <= 0 ? 1 : v.model === 2 ? Math.pow(dd / ref, -roll) : ref / (ref + roll * (dd - ref));
    }
    v.distanceGain = g;
    v.coneFactor = 1;
    if (v.coneInner < 360 || v.coneOuter < 360) coneAt(v, l.position);
    v.spatialGain = g * v.coneFactor;
    v.spatialPan = l.lastPan;
  }

  /** Writes v.audibility: the estimated gain reaching the output (voice × spatial × group × buses). */
  private measureAudibility(v: Voice, t: number): void {
    if (v.muted) { v.audibility = 0; return; }
    v.gainTrack.sample(t);
    let a = v.gainTrack.current;
    if (v.spatial !== SPATIAL_NONE) { this.measureSpatial(v); a *= v.spatialGain * v.presence; }
    a *= v.gain * v.occlusionGain;
    if (v.groupTrack) { v.groupTrack.sample(t); a *= v.groupTrack.current; }
    if (v.bus) a *= v.bus.gainEstimate;
    v.audibility = a;
  }

  /** Buffer position at context time t (absolute buffer seconds). */
  positionAt(v: Voice, t: number): number {
    this.seekPos(v, t);
    return this.pos;
  }

  /** What seekPos() found: a field, as a fraction returned from a call V8 does not inline is boxed. */
  private pos = 0.5;

  /** Writes the buffer position at context time t into `pos`. */
  private seekPos(v: Voice, t: number): void {
    if (v.state === V_PAUSED) { this.pos = v.pausedPos; return; }
    this.pos = v.anchorPos;
    if (t > v.anchorTime) { this.pos += (t - v.anchorTime) * v.rate; this.clampPos(v); }
  }

  private reanchor(v: Voice, now: number): void {
    if (now > v.anchorTime) { this.seekPos(v, now); v.anchorPos = this.pos; v.anchorTime = now; }
    setEnd(v);
  }

  private virtualise(v: Voice, now: number): void {
    this.reanchor(v, now);
    this.detachChannel(v, now, DETACH_DECLICK);
    v.state = V_VIRTUAL;
    // A glide between listeners would stand while no frame steps it, and hold the sound at the level it left.
    if (v.heard !== null) v.heard.w = 1;
    this.stats.virtualisations++;
    this.events.push(EV_VIRTUAL, v.handle, v.sound, now);
    this.duckDirty = true;
  }

  private realise(v: Voice, ch: Channel, now: number): void {
    this.reanchor(v, now);
    v.startOffset = v.anchorPos;
    this.bindChannel(v, ch, Math.max(now, v.startTime), now, true);
    this.events.push(EV_REAL, v.handle, v.sound, now);
    this.duckDirty = true;
  }

  /** Ends a voice right away (declicked), for steals and unloads. */
  private kill(v: Voice, reason: number, now: number): void {
    if (reason === EV_STOLEN) this.stats.stolenVoices++;
    this.detachChannel(v, now, DETACH_DECLICK);
    this.finish(v, reason, now);
  }

  /** Frees the record and reports why. */
  private finish(v: Voice, reason: number, now: number): void {
    // A clip that ended, or a stop whose fade has run, needs no further stop().
    if (v.channel) this.detachChannel(v, now, reason === EV_ENDED || v.state === V_STOPPING ? DETACH_NATURAL : DETACH_HARD);
    for (const hook of this.finishHooks) hook(v, reason);
    this.pushEvent(reason, v, now);
    this.release(v, now);
  }

  private release(v: Voice, now: number): void {
    if (v.channel) this.detachChannel(v, now, DETACH_HARD);
    if (v.media) this.releasePlayer(v);
    const rec = this.sounds[v.sound];
    if (rec) rec.instances--;
    v.state = V_FREE;
    v.wait = 0;
    v.sound = -1;
    v.buffer = null;
    v.envelope = null;
    v.onEnd = null;
    v.owner = null;
    v.streamUrl = '';
    v.groupTrack = null;
    v.gen = nextGen(v.gen);
    this.duckDirty = true;
  }

  private pushEvent(kind: number, v: Voice, now: number): void {
    this.events.push(kind, v.handle, v.sound, now);
    if (!v.onEnd) return;
    const i = this.callbackCount++;
    this.callbacks[i] = v.onEnd;
    this.callbackSounds[i] = v.owner as Sound;
    this.callbackKinds[i] = kind;
  }

  // ---------------------------------------------------------------- streams

  private acquirePlayer(v: Voice): boolean {
    let p: MediaPlayer | null = null;
    for (const q of this.players) if (!q.voice && (q.url === v.streamUrl)) { p = q; break; }
    if (!p) for (const q of this.players) if (!q.voice) { p = q; break; }
    if (!p && this.players.length < this.maxStreams && this.makeElement) p = this.createPlayer();
    if (!p) return false;
    p.voice = v;
    v.media = p;
    const el = p.el;
    if (p.url !== v.streamUrl) { el.src = v.streamUrl; p.url = v.streamUrl; p.started = false; el.load(); }
    el.loop = v.loop;
    el.playbackRate = v.rate;
    try { el.currentTime = v.startOffset; } catch { /* before metadata: applied by the browser later */ }
    this.stats.streams++;
    return true;
  }

  private createPlayer(): MediaPlayer {
    const ctx = this.lifecycle.ctx as AudioContext;
    const el = this.makeElement!();
    // The frame's origin is opaque, so every file is cross-origin: without CORS
    // mode a MediaElementAudioSourceNode outputs silence.
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.preservesPitch = false;
    (el as unknown as { webkitPreservesPitch?: boolean }).webkitPreservesPitch = false;
    const node = ctx.createMediaElementSource(el as unknown as HTMLMediaElement);
    const p = new MediaPlayer(el, node);
    // Initial buffering is not an underrun: only 'waiting' after playback began counts.
    el.addEventListener('waiting', () => {
      if (p.voice && p.started && p.voice.state === V_PLAYING && !p.el.paused) { p.waiting = true; this.stats.underruns++; this.events.push(EV_STALLED, p.voice.handle, p.voice.sound, this.now); }
    });
    el.addEventListener('playing', () => { p.waiting = false; p.started = true; });
    el.addEventListener('ended', () => { if (p.voice && p.voice.channel) p.voice.channel.sourceEnded = true; });
    el.addEventListener('error', () => {
      this.stats.loadErrors++;
      const v = p.voice;
      if (!v) return;
      // Next playable alternative, if any (a 404 or an undecodable file).
      const alts = this.streamAlternatives(v);
      const i = alts.indexOf(p.url);
      if (i >= 0 && i + 1 < alts.length) {
        v.streamUrl = alts[i + 1];
        p.url = v.streamUrl; p.started = false;
        el.src = v.streamUrl; el.load();
        if (v.state === V_PLAYING) this.playElement(p);
        return;
      }
      this.finish(v, EV_ERROR, this.now);
    });
    this.players.push(p);
    return p;
  }

  private connectPlayer(v: Voice, ch: Channel): void {
    const p = v.media!;
    p.node.disconnect();
    p.node.connect(ch.gate);
    ch.sourceEnded = false;
    this.playElement(p);
  }

  private playElement(p: MediaPlayer, gesture = false): void {
    if (this.lifecycle.suspendedBy || (!gesture && this.lifecycle.unlocked && !this.lifecycle.running)) {
      p.pausedBySuspend = true;
      return;
    }
    p.pausedBySuspend = false;
    const r = p.el.play();
    if (r && typeof r.catch === 'function') r.catch(() => { p.blocked = true; });
  }

  private disconnectPlayer(v: Voice, _at: number): void {
    const p = v.media!;
    p.pausedBySuspend = false;
    p.el.pause();
    p.node.disconnect();
  }

  private releasePlayer(v: Voice): void {
    const p = v.media!;
    p.el.pause();
    p.node.disconnect();
    p.voice = null;
    p.blocked = false;
    p.pausedBySuspend = false;
    v.media = null;
    this.stats.streams--;
  }

  // ---------------------------------------------------------------- voice control

  /** @internal Stops a voice, fading out over `fade` seconds (default: the sound's fadeOut). */
  _stop(v: Voice, fade?: number): boolean {
    const now = this.now;
    const f = fade ?? this.sounds[v.sound].fadeOut;
    if (v.state !== V_PLAYING && v.state !== V_STOPPING) { this.finish(v, EV_STOPPED, now); this.refreshDucking(now); return true; }
    if (v.startTime > now) { this.finish(v, EV_STOPPED, now); this.refreshDucking(now); return true; }
    const end = now + (f > 0 ? f : this.declick);
    if (v.state === V_STOPPING && v.stopAt <= end) return true;
    const ch = v.channel!;
    if (f > 0) v.gainTrack.ramp(0, f, 'linear', now);
    else ch.gateTrack.ramp(0, this.declick, 'linear', now);
    if (ch.source) { try { ch.source.stop(end); } catch { /* */ } }
    v.state = V_STOPPING;
    v.stopAt = end;
    v.stopReason = EV_STOPPED;
    this.duckDirty = true;
    this.refreshDucking(now);
    return true;
  }

  /** Stops every voice of a sound. */
  stopSound(sound: string | number, fade?: number): number {
    const rec = typeof sound === 'number' ? this.sounds[sound] : this.byName.get(sound);
    if (!rec) return 0;
    let n = 0;
    for (const v of this.voices) if (v.state !== V_FREE && v.sound === rec.index && v.state !== V_STOPPING) { this._stop(v, fade); n++; }
    return n;
  }

  /** Stops every voice routed to a bus or below it (all voices when omitted). */
  stopAll(bus?: string, fade?: number): number {
    const b = bus ? this.mixer.require(bus) : null;
    let n = 0;
    for (const v of this.voices) {
      if (v.state === V_FREE || v.state === V_STOPPING) continue;
      if (b && !(v.bus && this.mixerRef!.isWithin(v.bus.index, b.index))) continue;
      this._stop(v, fade); n++;
    }
    return n;
  }

  /** @internal */
  _pause(v: Voice): boolean {
    const now = this.now;
    if (v.state === V_PLAYING) {
      v.pausedPos = v.media ? v.media.el.currentTime : this.positionAt(v, now);
      this.detachChannel(v, now, DETACH_DECLICK);
    } else if (v.state === V_VIRTUAL) {
      v.pausedPos = this.positionAt(v, now);
    } else return false;
    v.state = V_PAUSED;
    this.duckDirty = true;
    this.refreshDucking(now);
    return true;
  }

  /** @internal */
  _resume(v: Voice): boolean {
    if (v.state !== V_PAUSED) return false;
    const now = this.now;
    // A sound paused ahead of its scheduled time keeps that time.
    const at = Math.max(now, v.startTime);
    v.anchorPos = v.pausedPos;
    v.anchorTime = at;
    v.startTime = at;
    setEnd(v);
    v.state = V_VIRTUAL; // positionAt must not report the paused position from here on
    if (v.media) { try { v.media.el.currentTime = v.pausedPos; } catch { /* */ } }
    const deaf = this.split?.deaf(v);
    const ch = deaf ? null : this.acquireChannel(v, now, false);
    if (ch) { v.startOffset = v.anchorPos; this.bindChannel(v, ch, at, now, true); }
    else if (!v.virtualize && !deaf) { v.state = V_PAUSED; return false; }
    this.wakeForPlay();
    this.duckDirty = true;
    this.refreshDucking(now);
    return true;
  }

  /** @internal Volume (linear) with an optional ramp. A 0 time still ramps over the declick time. */
  _setVolume(v: Voice, volume: number, time = 0, curve: Curve = 'linear'): boolean {
    if (v.state === V_STOPPING) return false;
    const target = volume > 0 ? volume : 0;
    v.volume = target;
    const now = this.now, tr = v.gainTrack;
    // Arguments in the track's fields: a fraction handed to a call V8 does not inline is boxed.
    tr.target = target; tr.duration = time > 0 ? time : this.declick; tr.at = now >= v.startTime ? now : v.startTime; tr.now = now;
    tr.rampNow(curve);
    return true;
  }

  /** @internal Fades to `to` over `time`; `from` jumps first. Sample-accurate (AudioParam ramps). */
  _fade(v: Voice, to: number, time: number, curve: Curve = 'linear', from?: number): boolean {
    if (v.state === V_STOPPING) return false;
    const now = this.now;
    const at = Math.max(now, v.startTime);
    if (from !== undefined) v.gainTrack.set(Math.max(0, from), at, now);
    v.volume = Math.max(0, to);
    v.gainTrack.ramp(v.volume, Math.max(0, time), curve, at, now);
    return true;
  }

  /** @internal */
  _setRate(v: Voice, rate: number): boolean {
    if (!(rate > 0)) return false;
    v.baseRate = rate;
    this.applyRate(v);
    return true;
  }

  /** @internal Cents, on top of `pitch` (2^(cents/1200)). */
  _setDetune(v: Voice, cents: number): boolean {
    v.detune = cents;
    this.applyRate(v);
    return true;
  }

  private applyRate(v: Voice): void {
    const now = this.now;
    this.reanchor(v, now);
    v.rate = v.baseRate * Math.pow(2, v.detune / 1200);
    setEnd(v);
    const ch = v.channel;
    if (ch?.source) ch.source.playbackRate.setValueAtTime(v.rate, Math.max(now, v.startTime));
    if (v.media) v.media.el.playbackRate = v.rate;
    if (v.state === V_STOPPING) return;
    this.duckDirty = true;
    this.refreshDucking(now);
  }

  /** @internal */
  _setPan(v: Voice, pan: number, time = 0): boolean {
    v.pan = pan < -1 ? -1 : pan > 1 ? 1 : pan;
    if (v.channel && v.spatial === SPATIAL_NONE) v.channel.panTrack.ramp(v.pan, time > 0 ? time : this.declick, 'linear', this.now);
    return true;
  }

  /** @internal */
  _setMuted(v: Voice, muted: boolean): boolean {
    v.muted = muted;
    if (v.channel) {
      this.measureSpatial(v);
      setAux(v);
      v.channel.lastAux = v.aux;
      v.channel.auxTrack.ramp(v.channel.lastAux, this.declick, 'linear', this.now);
    }
    return true;
  }

  /** @internal */
  _setGain(v: Voice, gain: number): boolean {
    if (!(gain >= 0 && gain < Infinity)) return false;
    v.gain = gain;
    return this.reshape(v);
  }

  /** @internal */
  _setLowpass(v: Voice, hz: number): boolean {
    if (!(hz > 0)) return false;
    v.lowpass = hz;
    return this.reshape(v);
  }

  /** @internal The send of reverb `index` (0: the shared one). */
  _setSend(v: Voice, index: number, level: number): boolean {
    if (!(level >= 0 && level < Infinity)) return false;
    this.writeSend(v, index, level);
    return this.reshape(v);
  }

  private writeSend(v: Voice, index: number, level: number): void {
    if (index === 0 && this.opts.reverb === null) throw new EngineError('audio: reverb disabled (options.reverb = null): reverbSend has nowhere to go');
    // The bit stays once set, so that a send turned to 0 is written down to 0.
    v.sends[index] = level > 0 && level < Infinity ? level : 0;
    if (v.sends[index] === 0) return;
    v.sendMask |= 1 << index;
    v.shaped = true;
  }

  /** @internal Writes a changed shape into the voice's channel, if it has one. */
  reshape(v: Voice): boolean {
    v.shaped = true;
    const ch = v.channel;
    if (ch === null || v.state === V_STOPPING) return true;
    const now = this.now, s = this.shaper;
    this.measureSpatial(v);
    // Before the first update() the buses have no estimate for the send to use.
    if (v.sendMask !== 0 && this.updates === 0) this.mixerRef!.estimate(now);
    // A voice scheduled for later takes the values at its start.
    s.at = now >= v.startTime ? now : v.startTime; s.now = now;
    s.apply(v, ch, false);
    return true;
  }

  /** @internal */
  _setLoop(v: Voice, loop: boolean): boolean {
    if (v.loop === loop) return true;
    const now = this.now;
    this.reanchor(v, now);
    v.loop = loop;
    v.clip.loop = loop;
    v.virtualize = loop && this.sounds[v.sound].virtualize;
    if (v.media) { v.media.el.loop = loop; return true; }
    this.pos = v.anchorPos;
    this.clampPos(v);
    v.anchorPos = this.pos;
    setEnd(v);
    const ch = v.channel;
    if (ch?.source && v.state === V_PLAYING) {
      if (!loop) {
        // Plays on from the loop position to the clip end.
        ch.source.loop = false;
        if (v.clip.end < v.buffer!.duration - 1e-9) ch.source.stop(v.endTime);
      } else {
        // A source started with a duration cannot loop: restart it in place.
        this.restartSource(v, now);
      }
    }
    this.duckDirty = true;
    this.refreshDucking(now);
    return true;
  }

  /** @internal Seconds into the clip. */
  _seek(v: Voice, seconds: number): boolean {
    if (!Number.isFinite(seconds)) return false;
    const now = this.now;
    if (v.media) {
      const pos = Math.max(0, seconds);
      if (v.state === V_PAUSED) v.pausedPos = pos;
      try { v.media.el.currentTime = pos; } catch { /* Resume retries a paused seek once metadata arrives. */ }
      return true;
    }
    // The final clip bounds are only known after decoding.
    if (v.wait & WAIT_LOAD) { v.offsetRel = Math.max(0, seconds); return true; }
    this.pos = v.clip.start + Math.max(0, seconds);
    this.clampPos(v);
    const pos = this.pos;
    if (v.state === V_PAUSED) { v.pausedPos = pos; return true; }
    if (v.state === V_PENDING) { v.startOffset = pos; return true; }
    v.anchorPos = pos;
    v.anchorTime = Math.max(now, v.startTime);
    setEnd(v);
    if (v.state === V_PLAYING && v.channel) this.restartSource(v, now);
    this.duckDirty = true;
    this.refreshDucking(now);
    return true;
  }

  /** Replaces the playing source at the voice's current model position (declicked). */
  private restartSource(v: Voice, now: number): void {
    const ch = v.channel!;
    const old = ch.source;
    const startAt = Math.max(now, v.startTime);
    const switchAt = startAt + this.declick;
    if (old) {
      old.onended = null;
      if (startAt > now) { try { old.stop(now); } catch { /* */ } }
      else { ch.gateTrack.ramp(0, this.declick, 'linear', now); try { old.stop(switchAt); } catch { /* */ } }
    }
    const t = startAt > now ? startAt : switchAt + 1 / this.lifecycle.ctx!.sampleRate;
    this.reanchor(v, t);
    if (startAt <= now) ch.gateTrack.ramp(1, this.declick, 'linear', t, now);
    this.startSource(v, ch, t, v.anchorPos);
  }

  /** @internal Seconds into the clip (looping voices wrap). */
  _time(v: Voice): number {
    if (v.media) return v.state === V_PAUSED ? v.pausedPos : v.media.el.currentTime;
    if (v.wait & WAIT_LOAD) return v.offsetRel;
    if (v.state === V_PENDING) return v.startOffset - v.clip.start;
    return this.positionAt(v, this.now) - v.clip.start;
  }

  /** @internal Clip length in seconds (streams: the element's duration, NaN until known). */
  _duration(v: Voice): number {
    if (v.media) return v.media.el.duration;
    return v.clip.end - v.clip.start;
  }

  /** @internal */
  _setPosition(v: Voice, x: number, y: number, z: number): boolean {
    v.x = x; v.y = y; v.z = z;
    v.posDirty = true;
    if (v.channel) this.updateSpatial(v, this.now);
    return true;
  }

  /** @internal */
  _setOrientation(v: Voice, x: number, y: number, z: number): boolean {
    v.ox = x; v.oy = y; v.oz = z;
    v.posDirty = true;
    if (v.channel) this.updateSpatial(v, this.now);
    return true;
  }

  /** @internal Overrides the sound's distance settings for one voice. */
  _setDistance(v: Voice, ref: number, max: number, rolloff: number): boolean {
    if (v.curve !== null) return false;
    v.ref = ref; v.maxDistance = max; v.rolloff = rolloff;
    if (v.channel?.panner && v.channel.route === 1) { const p = v.channel.panner; p.refDistance = ref; p.maxDistance = max; p.rolloffFactor = rolloff; }
    v.posDirty = true;
    return true;
  }

  private updateSpatial(v: Voice, now: number): void {
    const ch = v.channel;
    if (!ch) return;
    if (this.split !== null) { this.split.write(v, ch, now); return; }
    if (v.spatial === SPATIAL_STEREO) {
      if (!v.posDirty && v.listenerVersion === this.listener.version) return;
      this.measureSpatial(v);
      setAux(v);
      const pan = v.spatialPan, aux = v.aux;
      // Short ramps: no zipper noise when the camera or source moves every frame.
      if (Math.abs(ch.lastPan - pan) > 1e-4) { ch.lastPan = pan; ch.panTrack.ramp(pan, 0.02, 'linear', now); }
      if (!v.shaped && Math.abs(ch.lastAux - aux) > 1e-5) { ch.lastAux = aux; ch.auxTrack.ramp(aux, 0.02, 'linear', now); }
    } else if (v.spatial !== SPATIAL_NONE && ch.panner && v.posDirty) {
      this.writePannerPosition(v, ch.panner, now);
    }
    v.posDirty = false;
    v.listenerVersion = this.listener.version;
  }

  /** @internal Loudness envelope value (RMS, linear) of the voice's clip at the heard playback time. */
  _envelope(v: Voice): number {
    if (!v.envelope || (v.state !== V_PLAYING && v.state !== V_STOPPING)) return 0;
    return this.envelopes!.sample(v.envelope, this.heardPosition(v) - v.envelopeOffset);
  }

  /** @internal Buffer position the listener hears now (context time minus output latency). */
  heardPosition(v: Voice): number {
    const ctx = this.lifecycle.ctx as AudioContext | null;
    if (!ctx) return v.anchorPos;
    const lat = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
    const t = ctx.currentTime - lat;
    if (t < v.startTime) return -1;
    return this.positionAt(v, t);
  }

  // ---------------------------------------------------------------- buses

  createBus(name: string, options: BusOptions = {}): void {
    if (!this.mixerRef) { this.pendingBuses.push({ name, options }); return; }
    this.createBusNow(name, options);
  }

  private createBusNow(name: string, options: BusOptions): void {
    const m = this.mixerRef!;
    m.add(name, m.require(options.parent ?? 'master'), options);
  }

  setBusVolume(name: string, v: number, time = 0.02, curve: Curve = 'linear'): void { const m = this.mixer; m.setVolume(m.require(name), v, time, curve); }
  getBusVolume(name: string): number { return this.mixer.require(name).volume; }
  setBusMuted(name: string, muted: boolean, time = 0.02): void { const m = this.mixer; m.setMuted(m.require(name), muted, time); }
  setBusSolo(name: string, solo: boolean, time = 0.02): void { const m = this.mixer; m.setSolo(m.require(name), solo, time); }
  setBusLowpass(name: string, hz: number, time = 0.02): void { const m = this.mixer; m.setLowpass(m.require(name), hz, time); }
  setBusHighpass(name: string, hz: number, time = 0.02): void { const m = this.mixer; m.setHighpass(m.require(name), hz, time); }
  setBusCompressor(name: string, p: CompressorParams | null): void { this.mixer.require(name).setCompressor(p); }
  setBusReverbSend(name: string, level: number, time = 0.02): void { const m = this.mixer; m.setReverbSend(m.require(name), level, time); }
  enableMeter(name: string): void { const m = this.mixer; m.enableMeter(m.require(name)); }
  /** Writes [peak, rms] (linear) of the bus's last analyser window. */
  readMeter(name: string, out: Float32Array): boolean { const m = this.mixer; return m.readMeter(m.require(name), out); }

  defineSnapshot(name: string, def: SnapshotDef): void {
    if (!this.mixerRef) { this.pendingSnapshots.push({ name, def }); return; }
    this.mixerRef.defineSnapshot(name, def);
  }

  applySnapshot(name: string, time = 0.3): void { this.mixer.applySnapshot(name, time); }
  clearSnapshot(time = 0.3): void { this.mixer.applySnapshot('', time); }

  addDucking(rule: DuckingRule): void {
    if (!this.mixerRef) { this.pendingDucks.push(rule); return; }
    this.mixerRef.addDucking(rule);
    this.duckDirty = true;
  }

  setReverb(preset: string | ReverbParams): void {
    this.graph();
    if (!this.reverbRef) throw new EngineError('audio: reverb disabled (options.reverb = null)');
    this.reverbRef.configure(resolveReverb(preset));
  }

  /** Recomputes every ducking rule from the voices on its source bus. */
  private refreshDucking(now: number): void {
    const m = this.mixerRef;
    if (!m || !this.duckDirty) return;
    this.duckDirty = false;
    for (let i = 0; i < m.ducks.length; i++) {
      const src = m.ducks[i].source.index;
      let count = 0, start = Infinity, end = -Infinity;
      for (let k = 0; k < this.voices.length; k++) {
        const v = this.voices[k];
        if ((v.state !== V_PLAYING && v.state !== V_STOPPING) || !v.bus || !m.isWithin(v.bus.index, src)) continue;
        count++;
        if (v.startTime < start) start = v.startTime;
        const e = v.state === V_STOPPING ? v.stopAt : v.endTime;
        if (e > end) end = e;
      }
      m.planDuck(i, now, count, count > 0 ? start : now, count > 0 ? end : now);
    }
  }

  // ---------------------------------------------------------------- spatial

  setListener(px: number, py: number, pz: number, fx: number, fy: number, fz: number, ux: number, uy: number, uz: number): void {
    this.listener.set(px, py, pz, fx, fy, fz, ux, uy, uz);
  }

  /** From a world-to-view matrix (column-major), e.g. camera.view. */
  setListenerFromView(view: ArrayLike<number>): void { this.listener.setFromView(view); }

  /** From an eye position and a target (camera.position, camera.target, camera.up). */
  setListenerLookAt(eye: ArrayLike<number>, target: ArrayLike<number>, up: ArrayLike<number>): void {
    this.listener.set(eye[0], eye[1], eye[2], target[0] - eye[0], target[1] - eye[1], target[2] - eye[2], up[0], up[1], up[2]);
  }

  /** @internal Throws unless createListeners() was called; returns what it gave. */
  needListeners(call: string): (index: number) => Split {
    if (this.listening === null) throw new EngineError(`audio: ${call} needs createListeners(audio) first`);
    return this.listening;
  }

  // ---------------------------------------------------------------- frame

  /** Registers a per-frame hook (music, dialogue). */
  /** @internal Music and dialogue: `update` runs in every update(), `end` once at dispose(). */
  addUpdater(update: (dt: number, now: number) => void, end: () => void): void { this.updaters.push(update); this.ends.push(end); }
  /** @internal */
  addFinishHook(fn: (v: Voice, reason: number) => void): void { this.finishHooks.push(fn); }

  update(dt: number): void {
    this.updates++;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    this.dropSeenEvents();
    this.clock += dt > 0 ? dt : 0;
    const ctx = this.lifecycle.ctx;
    if (!ctx || !this.mixerRef || this.lifecycle.disposed) { this.seenEvents = this.events.length; return; }
    const now = ctx.currentTime;
    const m = this.mixerRef;
    m.estimate(now);
    const split = this.split;
    if (split !== null) split.dt = dt;
    const ear = split === null ? this.listener : split.frame();
    if (this.listenerApplied !== ear.version) {
      ear.apply(ctx.listener, now);
      this.listenerApplied = ear.version;
      if (split !== null) split.moved = true;
    }
    let active = 0, virtual = 0, pending = 0, paused = 0, busy = 0;
    const threshold = this.virtualThreshold;
    const voices = this.voices;
    for (let vi = 0; vi < voices.length; vi++) {
      const v = voices[vi];
      switch (v.state) {
        case V_FREE: continue;
        case V_PLAYING: {
          const ch = v.channel!;
          if (!v.loop && ((v.buffer && now >= v.endTime) || ch.sourceEnded)) { this.finish(v, EV_ENDED, now); continue; }
          // Chosen before the channel is written, so that a listener that jumped is heard in this update.
          split?.advance(v);
          this.updateSpatial(v, now);
          // A sound of a listener who left fades, then gives its channel up.
          if (split?.left(v, now)) { this.virtualise(v, now); virtual++; continue; }
          if (v.virtualize && now >= v.startTime) {
            this.measureAudibility(v, now);
            if (v.audibility < threshold) { this.virtualise(v, now); virtual++; continue; }
          } else this.measureAudibility(v, now);
          if (v.shaped) {
            const s = this.shaper;
            s.at = now >= v.startTime ? now : v.startTime; s.now = now;
            s.apply(v, ch, false);
          }
          active++;
          break;
        }
        case V_STOPPING:
          if (now >= v.stopAt) { this.finish(v, v.stopReason, now); continue; }
          // A fading sound of another listener would turn with the context's listener.
          split?.fade(v, now);
          active++;
          break;
        case V_VIRTUAL: {
          if (!v.loop && v.buffer && now >= v.endTime) { this.finish(v, EV_ENDED, now); continue; }
          // Ahead of its time a sound counts at the level it is to reach: its fade-in has not begun, and waiting for
          // it to be heard would start the sound late.
          this.measureAudibility(v, v.startTime > now ? Infinity : now);
          if ((v.audibility > threshold * 2 || !v.virtualize) && !this.split?.deaf(v)) {
            const ch = this.acquireChannel(v, now, true);
            if (ch) { this.realise(v, ch, now); active++; continue; }
          }
          virtual++;
          break;
        }
        case V_PENDING: {
          if (this.clock - v.queuedAt > v.queueTimeout) { this.stats.expiredPlays++; this.finish(v, EV_EXPIRED, now); continue; }
          if (v.wait & WAIT_LOAD) {
            const e = this.sounds[v.sound].entries[this.langIndexOf(v)][v.variant];
            if (e ? e.state === ENTRY_ERROR : this.sounds[v.sound].loadRefs === 0) { this.finish(v, EV_ERROR, now); continue; }
            if (e && e.state === ENTRY_READY) {
              const rec = this.sounds[v.sound], li = this.langIndexOf(v);
              v.wait &= ~WAIT_LOAD;
              this.bindClip(v, rec, rec.variants[li][v.variant], e);
              this.pos = v.clip.start + v.offsetRel; this.clampPos(v); v.startOffset = this.pos;
            }
          }
          if ((v.wait & WAIT_TIME) && now >= v.startTime) v.wait &= ~WAIT_TIME;
          if (v.wait === 0) {
            if (this.startVoice(v, Math.max(now, v.startTime), now)) { if ((v.state as number) === V_PLAYING) active++; else virtual++; }
            continue;
          }
          pending++;
          break;
        }
        case V_PAUSED: paused++; break;
      }
    }
    for (let i = 0; i < this.channels.length; i++) if (this.channels[i].voice) busy++;
    if (this.duckDirty) this.refreshDucking(now);
    for (let i = 0; i < this.updaters.length; i++) this.updaters[i](dt, now);
    if (split !== null) split.moved = false;
    if (this.duckDirty) this.refreshDucking(now);

    // Idle suspend (never for offline contexts; Lifecycle ignores those).
    const idleAfter = this.opts.idleSuspend ?? 20;
    if (active === 0 && virtual === 0 && pending === 0 && idleAfter > 0) {
      this.idleTime += dt;
      if (this.idleTime >= idleAfter && this.lifecycle.running) this.lifecycle.suspend('idle');
    } else this.idleTime = 0;

    this.runCallbacks();
    const s = this.stats;
    s.activeVoices = active; s.virtualVoices = virtual; s.pendingVoices = pending; s.pausedVoices = paused; s.channelsInUse = busy;
    s.contextState = ctx.state; s.suspendedBy = this.lifecycle.suspendedBy; s.unlocked = this.lifecycle.unlocked;
    s.baseLatency = (ctx as AudioContext).baseLatency || 0; s.outputLatency = (ctx as AudioContext).outputLatency || 0;
    if (this.cacheVersion !== this.cache.version) {
      // Iterating the cache allocates; do it only when something changed.
      this.cacheVersion = this.cache.version;
      s.buffers = this.cache.readyCount(); s.bufferBytes = this.cache.totalBytes(); s.loading = this.cache.loadingCount();
    }
    s.eventsDropped += this.events.dropped;
    this.seenEvents = this.events.length;
    this.seenDropped = this.events.dropped;
    if (t0) s.updateMs = performance.now() - t0;
  }

  private langIndexOf(v: Voice): number {
    const rec = this.sounds[v.sound];
    const i = rec.langs.indexOf(v.language);
    return i < 0 ? 0 : i;
  }

  /** Drops the events the game saw after the previous update; keeps ones raised since. */
  private dropSeenEvents(): void {
    const ev = this.events, n = this.seenEvents;
    if (n === 0 && this.seenDropped === 0) return;
    const rest = Math.max(0, ev.length - n);
    for (let i = 0; i < rest; i++) {
      ev.kind[i] = ev.kind[i + n]; ev.handle[i] = ev.handle[i + n]; ev.sound[i] = ev.sound[i + n]; ev.time[i] = ev.time[i + n];
    }
    ev.length = rest;
    ev.dropped = Math.max(0, ev.dropped - this.seenDropped);
    this.seenDropped = 0;
    this.seenEvents = 0;
  }

  private runCallbacks(): void {
    if (!this.callbackCount || this.callbackCursor) return;
    // A handler can play again and steal another voice. Save those ends
    // for the next update, so one such handler cannot loop forever here.
    const end = this.callbackCount;
    try {
      while (this.callbackCursor < end && this.callbackCount) {
        const i = this.callbackCursor++;
        const fn = this.callbacks[i]!;
        fn(this.callbackSounds[i]!, EVENT_NAMES[this.callbackKinds[i]] as SoundEndReason);
      }
    } finally {
      const read = this.callbackCursor, count = this.callbackCount;
      const left = this.callbackCount = Math.max(0, count - read);
      if (left) {
        this.callbacks.copyWithin(0, read, count);
        this.callbackSounds.copyWithin(0, read, count);
        this.callbackKinds.copyWithin(0, read, count);
      }
      this.callbacks.fill(null, left, count);
      this.callbackSounds.fill(null, left, count);
      this.callbackCursor = 0;
    }
  }
}

/** By voice state; a free voice is a sound that is over. */
const STATE_NAMES: readonly SoundState[] = ['ended', 'pending', 'playing', 'virtual', 'paused', 'stopping'];

/** Where a spatial sound is, in world units. Writes move it at once. Reads give 0 once the sound is over. */
export interface SoundPosition {
  /** World units. @default the play's `x`, or 0 */
  x: number;
  /** World units. @default the play's `y`, or 0 */
  y: number;
  /** World units. @default the play's `z`, or 0 */
  z: number;
  /** Sets all three at once, in world units. Does nothing once the sound is over. */
  set(x: number, y: number, z: number): void;
}

/** One class for every sound's position, so that reads and writes stay on one shape. */
class SoundPositionView implements SoundPosition {
  readonly #s: Sound;
  constructor(sound: Sound) { this.#s = sound; }
  get x(): number { const v = this.#s.voice; return v ? v.x : 0; }
  set x(x: number) { const v = this.#s.voice; if (v) this.#s._place(x, v.y, v.z); }
  get y(): number { const v = this.#s.voice; return v ? v.y : 0; }
  set y(y: number) { const v = this.#s.voice; if (v) this.#s._place(v.x, y, v.z); }
  get z(): number { const v = this.#s.voice; return v ? v.z : 0; }
  set z(z: number) { const v = this.#s.voice; if (v) this.#s._place(v.x, v.y, z); }
  set(x: number, y: number, z: number): void { this.#s._place(x, y, z); }
}

/**
 * One play of a sound, as `audio.play()` returns it. It holds its voice and the voice's serial number, which no later
 * play reuses: once the sound ends, is stopped or is stolen for another play, the object is over for good, its reads
 * give `playing` false and `state` 'ended', and its writes do nothing. A refused play returns a sound that is over.
 */
export class Sound {
  /** The number audio.events reports for this play (0 for a refused play), for code that reads the raw queue. */
  readonly id: number;
  readonly #e: AudioEngine;
  readonly #v: Voice | null;
  readonly #s: number;
  #p: SoundPosition | null = null;

  /** @internal */
  constructor(engine: AudioEngine, voice: Voice | null, serial: number) {
    this.#e = engine; this.#v = voice; this.#s = serial;
    this.id = voice ? voice.handle : 0;
  }

  /** @internal The voice while this sound owns it, else null. */
  get voice(): Voice | null {
    const v = this.#v;
    return v !== null && v.serial === this.#s && v.state !== V_FREE ? v : null;
  }

  /** Pending, playing or virtual (inaudible but running). False once it is over. */
  get playing(): boolean {
    const v = this.voice;
    return v !== null && (v.state === V_PLAYING || v.state === V_VIRTUAL || v.state === V_PENDING);
  }

  /** What the play is doing now; 'ended' once it is over. */
  get state(): SoundState { const v = this.voice; return v ? STATE_NAMES[v.state] : 'ended'; }

  /**
   * Linear gain, 0 and up (1 is unchanged; below 0 counts as 0). A write ramps over the declick time; use fade() for a
   * longer ramp.
   *
   * @default the play's `volume` times the sound's `volume` (1 each when not given)
   */
  get volume(): number { const v = this.voice; return v ? v.gainTrack.valueAt(this.#e.now) : 0; }
  set volume(value: number) { const v = this.voice; if (v) this.#e._setVolume(v, value); }

  /** Fades to the gain `to` (0 and up) over `time` seconds; `from` jumps there first. False once the sound is over or stopping. `curve` @default 'linear' */
  fade(to: number, time: number, curve: Curve = 'linear', from?: number): boolean {
    const v = this.voice;
    return v !== null && this.#e._fade(v, to, time, curve, from);
  }

  /**
   * Playback rate above 0 (1 is as recorded; 2 is an octave up and twice as fast). A write of 0 or below is ignored.
   *
   * @default the play's `pitch`, else the sound's `pitch`, else 1
   */
  get pitch(): number { const v = this.voice; return v ? v.baseRate : 0; }
  set pitch(rate: number) { const v = this.voice; if (v) this.#e._setRate(v, rate); }

  /** Cents on top of `pitch` (100 is a semitone up). @default the play's `detune`, or 0, plus the sound's pitch jitter */
  get detune(): number { const v = this.voice; return v ? v.detune : 0; }
  set detune(cents: number) { const v = this.voice; if (v) this.#e._setDetune(v, cents); }

  /** Stereo place from −1 (left) to 1 (right), for sounds that are not spatial; values outside are clamped. @default the play's `pan`, or 0 */
  get pan(): number { const v = this.voice; return v ? v.pan : 0; }
  set pan(value: number) { const v = this.voice; if (v) this.#e._setPan(v, value); }

  /** A second linear gain, 0 and up, for what stands between the sound and the listener; volume and fades do not touch it. @default the play's `gain`, or 1 */
  get gain(): number { const v = this.voice; return v ? v.gain : 0; }
  set gain(value: number) { const v = this.voice; if (v) this.#e._setGain(v, value); }

  /**
   * Cutoff in Hz of the sound's own low-pass, above 0 (`Infinity` is none). A write ramps over 20 ms; 0 or less is
   * ignored.
   *
   * @default the play's `lowpass`, or Infinity
   */
  get lowpass(): number { const v = this.voice; return v ? v.lowpass : Infinity; }
  set lowpass(hz: number) { const v = this.voice; if (v) this.#e._setLowpass(v, hz); }

  /** How much goes to the shared reverb, 0 and up (linear). Throws with `createAudio({ reverb: null })`. @default the play's `reverbSend`, or 0 */
  get reverbSend(): number { const v = this.voice; return v ? v.sends[0] * (v.sendMask & 1) : 0; }
  set reverbSend(level: number) { const v = this.voice; if (v) this.#e._setSend(v, 0, level); }

  /** Silences the play without stopping it. @default false */
  get muted(): boolean { const v = this.voice; return v !== null && v.muted; }
  set muted(on: boolean) { const v = this.voice; if (v) this.#e._setMuted(v, on); }

  /** Whether the play loops; a write takes effect at once. @default the sound's `loop` */
  get loop(): boolean { const v = this.voice; return v !== null && v.loop; }
  set loop(on: boolean) { const v = this.voice; if (v) this.#e._setLoop(v, on); }

  /** Seconds into the clip, 0 and up; a write seeks. */
  get time(): number { const v = this.voice; return v ? this.#e._time(v) : 0; }
  set time(seconds: number) { const v = this.voice; if (v) this.#e._seek(v, seconds); }

  /** Clip length in seconds (streams: NaN until the element knows it). */
  get duration(): number { const v = this.voice; return v ? this.#e._duration(v) : 0; }

  /** Context time at which a non-looping buffered sound ends (Infinity otherwise; 0 once over). */
  get endTime(): number { const v = this.voice; return v ? v.endTime : 0; }

  /** Loudness envelope (RMS, linear) at the time the listener hears now. */
  get envelope(): number { const v = this.voice; return v ? this.#e._envelope(v) : 0; }

  /**
   * The listener that hears the sound now, 0 to 3; -1 when nobody does, when the sound is over, and for a sound without
   * a place whose play named none.
   */
  get listener(): number {
    this.#e.needListeners('sound.listener');
    const v = this.voice;
    return v ? this.#e.split?.hearer(v) ?? (v.spatial === SPATIAL_NONE ? -1 : 0) : -1;
  }

  /** Position of a spatial sound. Made on first use; reads and writes allocate nothing after that. */
  get position(): SoundPosition { return this.#p ??= new SoundPositionView(this); }

  /** @internal Moves the voice while this sound owns it. */
  _place(x: number, y: number, z: number): void { const v = this.voice; if (v) this.#e._setPosition(v, x, y, z); }

  /** Facing of a sound with a cone, as a direction in world units. False once the sound is over. */
  setOrientation(x: number, y: number, z: number): boolean { const v = this.voice; return v !== null && this.#e._setOrientation(v, x, y, z); }

  /** Overrides the sound's distance settings for this play: `ref` and `max` in world units, `rolloff` 0 and up. False once the sound is over. */
  setDistance(ref: number, max: number, rolloff: number): boolean { const v = this.voice; return v !== null && this.#e._setDistance(v, ref, max, rolloff); }

  /** Holds the play where it is. False once the sound is over. */
  pause(): boolean { const v = this.voice; return v !== null && this.#e._pause(v); }
  /** Goes on from where pause() held it. False when it was not paused. */
  resume(): boolean { const v = this.voice; return v !== null && this.#e._resume(v); }

  /** Stops the sound, after `fade` seconds (default: the sound's fadeOut). False when it was already over. */
  stop(options?: { fade?: number }): boolean { const v = this.voice; return v !== null && this.#e._stop(v, options?.fade); }
}

function envelopeFor(env: SoundDef['envelope'], lang: string): SoundDef['envelope'] {
  if (env && typeof env === 'object' && !('rate' in env)) return (env as Record<string, EnvelopeData>)[lang];
  return env;
}

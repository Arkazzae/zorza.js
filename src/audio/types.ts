// Public definition and option types of the audio module.

import type { Sound } from './audio.ts';
import type { Curve } from './automation.ts';

/** One encoded file: a URL, or bytes already fetched (e.g. from an asset pack). */
export type SourceSpec =
  | string
  | { url: string; format?: string }
  | { bytes: ArrayBuffer | ArrayBufferView; key?: string; format?: string }
  | { sprite: string; region: string };

/** Alternatives of the same clip in different formats, best first. */
export type Alternatives = SourceSpec | SourceSpec[];

export type SelectMode = 'random' | 'round-robin' | 'shuffle';
export type StealPolicy = 'oldest' | 'quietest' | 'refuse';
export type LockedPolicy = 'drop' | 'queue';
export type SpatialMode = 'none' | 'stereo' | 'equalpower' | 'hrtf';
export type DistanceModel = 'linear' | 'inverse' | 'exponential';

export interface DistanceParams {
  model?: DistanceModel;
  /** Distance at which attenuation starts (metres). */
  ref?: number;
  max?: number;
  rolloff?: number;
}

export interface ConeParams {
  /** Degrees, as PannerNode. */
  inner: number;
  outer: number;
  outerGain: number;
}

/** Envelope data shipped with a line or computed at load. */
export interface EnvelopeData {
  /** Values per second. */
  rate: number;
  /** RMS values, linear 0..1 (any ArrayLike, base64 of Float32 little-endian, or 0..255 bytes in a string of hex). */
  values: ArrayLike<number> | string;
}

export interface SoundDef {
  /** A single clip (alternatives by format). */
  src?: Alternatives;
  /** Variants: each entry is one recorded take (alternatives by format). */
  variants?: Alternatives[];
  /** Per-language variants: { en: [...], pl: [...] }. Overrides src/variants. */
  languages?: Record<string, Alternatives | Alternatives[]>;
  /** Stream through a media element instead of decoding (long music, ambience). */
  stream?: boolean;
  bus?: string;
  /** Linear gain, default 1. */
  volume?: number;
  /** Playback rate above 0: 1 as recorded, 2 an octave up and twice as fast. @default 1 */
  pitch?: number;
  loop?: boolean;
  /** Loop region inside the clip (seconds from the clip start). */
  loopStart?: number;
  loopEnd?: number;
  select?: SelectMode;
  /** ± cents of random pitch per play. */
  pitchJitter?: number;
  /** ± dB of random volume per play. */
  volumeJitter?: number;
  maxInstances?: number;
  steal?: StealPolicy;
  /** Seconds before the same sound may start again. */
  cooldown?: number;
  /** 0..255, higher wins a channel. Default 128. */
  priority?: number;
  /** What play() does before the context is unlocked. Default: 'queue' for loops and streams, else 'drop'. */
  whenLocked?: LockedPolicy;
  /** Seconds a queued play may wait for unlock or loading. Default: Infinity for loops, 1 for one-shots. */
  queueTimeout?: number;
  /** Inaudible voices give up their channel and resume in place later. Default: loops. */
  virtualize?: boolean;
  spatial?: SpatialMode;
  distance?: DistanceParams;
  cone?: ConeParams;
  /** Compute or attach a loudness envelope (dialogue lines default to true). */
  envelope?: boolean | EnvelopeData | Record<string, EnvelopeData>;
  /** Default fade-out for stop() without an explicit time. */
  fadeOut?: number;
  /** Load automatically when defined. */
  preload?: boolean;
}

/** Options of `audio.play()`. Each one is for this play only. */
export interface PlayOptions {
  /** Linear gain, 0 and up, multiplied with the sound's `volume`. @default 1 */
  volume?: number;
  /** Playback rate above 0 (2 is an octave up and twice as fast). @default the sound's `pitch` */
  pitch?: number;
  /** Cents on top of `pitch` (100 is a semitone up). @default 0 */
  detune?: number;
  /** Stereo place from −1 (left) to 1 (right), for sounds with spatial 'none'. @default 0 */
  pan?: number;
  /** Whether the play loops. @default the sound's `loop` */
  loop?: boolean;
  /** Context time in seconds to start at (sample-accurate for decoded sounds); a past time starts now. @default now */
  when?: number;
  /** Seconds into the clip to start from, 0 and up. @default 0 */
  offset?: number;
  /** Seconds to fade in from silence, 0 and up. @default 0 */
  fadeIn?: number;
  /** Shape of the fade-in. @default 'linear' */
  fadeCurve?: Curve;
  /** The bus to play on instead of the sound's. @default the sound's `bus` */
  bus?: string;
  /** 0 to 255; a play may take the voice of a lower one. @default the sound's `priority` */
  priority?: number;
  /** Position in world units, for spatial sounds. @default 0 */
  x?: number;
  /** Position in world units, for spatial sounds. @default 0 */
  y?: number;
  /** Position in world units, for spatial sounds. @default 0 */
  z?: number;
  /** Which variant to play, from 0; out of range is clamped. @default picked by the sound's variant order */
  variant?: number;
  /** The language to play, for sounds with languages. @default the engine's language */
  language?: string;
  /** Runs inside update() once, when the play is over, with its `Sound` and why it ended. A refused play calls no `onEnd`. @default none */
  onEnd?: (sound: Sound, reason: SoundEndReason) => void;
}

/** Why a sound is over: it reached its end, was stopped, was taken for another play, waited too long or failed. */
export type SoundEndReason = 'ended' | 'stopped' | 'stolen' | 'expired' | 'error';
/** 'ended' once a sound is over for any reason (see onEnd for the reason). */
export type SoundState = 'pending' | 'playing' | 'virtual' | 'paused' | 'stopping' | 'ended';

export interface BusOptions {
  parent?: string;
  volume?: number;
  lowpass?: number;
  highpass?: number;
  compressor?: CompressorParams | null;
  reverbSend?: number;
  meter?: boolean;
}

export interface CompressorParams {
  threshold?: number;
  knee?: number;
  ratio?: number;
  attack?: number;
  release?: number;
}

export interface SnapshotBus {
  /** Gain change in dB. */
  volumeDb?: number;
  lowpass?: number;
  highpass?: number;
}

/** Bus name → settings. '*' applies to every top-level bus not listed. */
export type SnapshotDef = Record<string, SnapshotBus>;

export interface DuckingRule {
  /** Bus whose active voices trigger the duck. */
  source: string;
  /** Bus that is lowered. */
  target: string;
  /** Attenuation in dB (negative). */
  amountDb: number;
  attack?: number;
  hold?: number;
  release?: number;
}

export interface ReverbParams {
  /** RT60, seconds. */
  decay: number;
  preDelay: number;
  /** 0 = bright tail, 1 = high frequencies die much faster. */
  damping: number;
  /** 0..1: early reflection spread and tail build-up. */
  size: number;
}

export interface AudioOptions {
  /** Real channels (voices with nodes). Default 48. */
  maxVoices?: number;
  /** Voice records including virtual and queued voices. Default 128. */
  maxVirtualVoices?: number;
  maxStreams?: number;
  language?: string;
  fallbackLanguages?: string[];
  seed?: number;
  /** Seconds without sound before the context suspends. 0 disables. Default 20. */
  idleSuspend?: number;
  suspendWhenHidden?: boolean;
  /**
   * Peak limiter on master: a DynamicsCompressorNode at −1 dBFS, 20:1, knee 0,
   * 2 ms attack (not a true brick wall: it has 6 ms of look-ahead and lets the
   * first milliseconds of a transient through). Its automatic makeup gain is
   * cancelled. Default true.
   */
  limiter?: boolean;
  /** Short fade on hard cuts (stop, pause, seek, steal). Default 0.005 s. */
  declick?: number;
  /** Audibility threshold for virtualisation (linear). Default 0.001 (−60 dB). */
  virtualThreshold?: number;
  reverb?: string | ReverbParams | null;
  /** Concurrent fetches while preloading. Default 6. */
  loadConcurrency?: number;
  /** Injected environment (tests, OfflineAudioContext). */
  context?: BaseAudioContext;
  createContext?: () => BaseAudioContext;
  document?: AudioDocumentLike | null;
  fetch?: (url: string) => Promise<ResponseLike>;
  createMediaElement?: () => MediaElementLike;
}

export interface AudioDocumentLike {
  hidden?: boolean;
  addEventListener(type: string, fn: (e: Event) => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, fn: (e: Event) => void, options?: boolean | EventListenerOptions): void;
}

export interface ResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface MediaElementLike {
  src: string;
  crossOrigin: string | null;
  preload: string;
  loop: boolean;
  playbackRate: number;
  currentTime: number;
  duration: number;
  paused: boolean;
  readyState: number;
  error: { code?: number; message?: string } | null;
  preservesPitch?: boolean;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  canPlayType(type: string): string;
  removeAttribute(name: string): void;
  addEventListener(type: string, fn: (e: Event) => void): void;
  removeEventListener(type: string, fn: (e: Event) => void): void;
}

export interface LoadProgress {
  /** Files finished (decoded or failed). */
  done: number;
  total: number;
  bytesLoaded: number;
  /** 0 when the server sent no Content-Length. */
  bytesTotal: number;
  failed: number;
}

// Voice records and channels.
//
// A *voice* is one playback instance, addressed by an integer handle
// (generation << SLOT_BITS | slot). A *channel* is a node graph that a voice
// borrows while it is audible:
//
//   source ─▶ gate ─▶ amp ─▶ aux ─▶ stereo panner ─┐
//                                └─▶ panner (lazy) ─┴─▶ bus input / music deck
//
//   gate  declick ramps for hard cuts (pause, seek, steal, virtualise); channel-owned
//   amp   the voice's volume and fades; driven by the voice's ParamTrack, which
//         survives when the voice loses its channel (virtual voices)
//   aux   mute × distance gain of the cheap 'stereo' spatial mode
//
// Channels are built once and reused. Per play only the AudioBufferSourceNode
// is new (Web Audio sources are single-use); it is disconnected when it ends.
// Streamed voices connect a pooled media-element source node instead.
//
// Records are preallocated objects with numeric fields rather than typed
// arrays: they hold AudioNode references anyway, and fixed shapes keep them
// monomorphic and allocation-free.

import { ParamTrack } from './automation.ts';
import type { Envelope } from './envelope.ts';
import type { Heard } from './listeners.ts';
import type { Bus } from './mixer.ts';
import type { Clip } from './sprite.ts';
import type { MediaElementLike } from './types.ts';

export const SLOT_BITS = 10;
export const MAX_SLOTS = 1 << SLOT_BITS;
const SLOT_MASK = MAX_SLOTS - 1;
const GEN_MASK = (1 << 21) - 1;

export const V_FREE = 0;
export const V_PENDING = 1;   // waiting for unlock, loading or a stream's start time
export const V_PLAYING = 2;   // has a channel (may be scheduled to start in the future)
export const V_VIRTUAL = 3;   // no channel; position keeps advancing
export const V_PAUSED = 4;    // no channel; position frozen
export const V_STOPPING = 5;  // has a channel, fading out until stopAt

/** Listeners of one engine: the players of a split screen. */
export const MAX_LISTENERS = 4;

/** Reverbs a sound can send to: the shared one and seven of createRooms(). */
export const MAX_SENDS = 8;

export const WAIT_UNLOCK = 1;
export const WAIT_LOAD = 2;
export const WAIT_TIME = 4;

export const SPATIAL_NONE = 0;
export const SPATIAL_STEREO = 1;
export const SPATIAL_EQUALPOWER = 2;
export const SPATIAL_HRTF = 3;

export function handleOf(slot: number, gen: number): number {
  return (gen << SLOT_BITS) | slot;
}

export function slotOf(handle: number): number {
  return handle & SLOT_MASK;
}

export function genOf(handle: number): number {
  return handle >>> SLOT_BITS;
}

export function nextGen(gen: number): number {
  const g = (gen + 1) & GEN_MASK;
  return g === 0 ? 1 : g;
}

/** Media element + its one-and-only MediaElementAudioSourceNode. */
export class MediaPlayer {
  readonly el: MediaElementLike;
  readonly node: MediaElementAudioSourceNode;
  voice: Voice | null = null;
  url = '';
  waiting = false;
  /** 'playing' has fired since the source was set: later 'waiting' events are underruns. */
  started = false;
  /** play() was rejected (autoplay); retried on the next gesture. */
  blocked = false;
  pausedBySuspend = false;
  constructor(el: MediaElementLike, node: MediaElementAudioSourceNode) {
    this.el = el;
    this.node = node;
  }
}

/** A channel's send to one reverb. */
export interface Send {
  readonly node: GainNode;
  readonly track: ParamTrack;
  last: number;
}

export class Channel {
  readonly index: number;
  readonly gate: GainNode;
  readonly amp: GainNode;
  readonly aux: GainNode;
  readonly stereo: StereoPannerNode;
  panner: PannerNode | null = null;
  readonly gateTrack: ParamTrack;
  readonly auxTrack: ParamTrack;
  readonly panTrack: ParamTrack;
  /** 0 = stereo panner, 1 = PannerNode. */
  route = 0;
  dest: AudioNode | null = null;
  source: AudioBufferSourceNode | null = null;
  media: MediaPlayer | null = null;
  voice: Voice | null = null;
  /** Context time at which the previous voice's declick ramp ends (−Infinity: nothing pending). */
  freeAt = -Infinity;
  /** Until then a naturally ended source may still sound (channel preference only). */
  tailUntil = -Infinity;
  /** Set by the shared onended handler when the current source ended. */
  sourceEnded = false;
  /** After the PannerNode, once a listener with a side heard a sound of this channel. */
  shift: StereoPannerNode | null = null;
  /** Targets last sent to the stereo pan and aux gain (skip unchanged ramps). */
  lastPan = 0.5;
  lastAux = 0.5;
  readonly onEnded: (e: Event) => void;
  /** The low-pass after aux, once a voice on this channel needed one. */
  filter: BiquadFilterNode | null = null;
  filterTrack: ParamTrack | null = null;
  lastHz = 0.5;
  /** By reverb index; a hole is null. */
  readonly sends: (Send | null)[] = [];

  constructor(ctx: BaseAudioContext, index: number) {
    this.index = index;
    this.gate = ctx.createGain();
    this.amp = ctx.createGain();
    this.aux = ctx.createGain();
    this.stereo = ctx.createStereoPanner();
    this.gate.connect(this.amp);
    this.amp.connect(this.aux);
    this.aux.connect(this.stereo);
    const now = ctx.currentTime;
    this.gateTrack = new ParamTrack(1);
    this.gateTrack.bind(this.gate.gain, now);
    this.auxTrack = new ParamTrack(1);
    this.auxTrack.bind(this.aux.gain, now);
    this.panTrack = new ParamTrack(0);
    this.panTrack.bind(this.stereo.pan, now);
    // One handler per channel, created once. Late events from a source that
    // was replaced (seek, pause, steal) are ignored by the identity check.
    this.onEnded = (e: Event): void => {
      if (e.target === this.source) this.sourceEnded = true;
    };
  }

  /** The node whose output goes to the destination. */
  get out(): AudioNode { return this.route === 1 && this.panner ? this.panner : this.stereo; }

  ensurePanner(ctx: BaseAudioContext): PannerNode {
    if (!this.panner) this.panner = ctx.createPanner();
    return this.panner;
  }

  /** Selects the panning node and destination; reconnects only on change. */
  routeTo(route: number, dest: AudioNode): void {
    if (route === this.route && dest === this.dest) return;
    const oldOut = this.out;
    oldOut.disconnect();
    if (route !== this.route) {
      this.tail.disconnect(oldOut);
      this.route = route;
      this.tail.connect(this.out);
    }
    this.out.connect(this.shift ?? dest);
    this.shift?.disconnect();
    this.shift?.connect(dest);
    this.dest = dest;
  }

  /** The node that feeds the panner and the sends. */
  get tail(): AudioNode { return this.filter ?? this.aux; }

  /** Puts the low-pass between aux and what aux fed. */
  insert(filter: BiquadFilterNode): void {
    this.aux.disconnect();
    this.filter = filter;
    this.aux.connect(filter);
    filter.connect(this.out);
    for (const s of this.sends) if (s) filter.connect(s.node);
  }

  addSend(ctx: BaseAudioContext, index: number, input: AudioNode, now: number): Send {
    const node = ctx.createGain(), track = new ParamTrack(0);
    track.bind(node.gain, now);
    this.tail.connect(node);
    node.connect(input);
    while (this.sends.length <= index) this.sends.push(null);
    return this.sends[index] = { node, track, last: 0 };
  }

  dispose(): void {
    this.filter?.disconnect();
    for (const s of this.sends) s?.node.disconnect();
    this.source?.disconnect();
    this.gate.disconnect(); this.amp.disconnect(); this.aux.disconnect(); this.stereo.disconnect();
    this.panner?.disconnect();
    this.shift?.disconnect();
  }
}

export class Voice {
  readonly slot: number;
  gen = 1;
  state = V_FREE;
  wait = 0;
  /** Sound record index, −1 when free. */
  sound = -1;
  bus: Bus | null = null;
  /** Destination node (bus input or a music deck). */
  dest: AudioNode | null = null;
  /** Gain of the destination group for audibility estimates (music decks). */
  groupTrack: ParamTrack | null = null;
  channel: Channel | null = null;
  serial = 0;
  priority = 128;
  language = '';
  variant = 0;

  // clip
  buffer: AudioBuffer | null = null;
  readonly clip: Clip = { start: 0, end: 0, loopStart: 0, loopEnd: 0, loop: false };
  loop = false;
  streamUrl = '';
  media: MediaPlayer | null = null;
  envelope: Envelope | null = null;
  /** Buffer time at which envelope value 0 sits (clip start for shipped envelopes). */
  envelopeOffset = 0;

  // timeline (context seconds / buffer seconds)
  startTime = 0;
  anchorTime = 0;
  anchorPos = 0;
  /** Effective playback rate: rate × 2^(detune/1200). */
  rate = 1;
  baseRate = 1;
  detune = 0;
  endTime = Infinity;
  stopAt = 0;
  stopReason = 0;
  pausedPos = 0;
  queuedAt = 0;
  queueTimeout = Infinity;
  /** Absolute buffer position the next start begins at. */
  startOffset = 0;
  /** Offset requested by play(), relative to the clip start. */
  offsetRel = 0;
  fadeIn = 0;
  fadeCurve: 'linear' | 'exponential' | 'equal-power' = 'linear';

  // gain
  volume = 1;
  readonly gainTrack = new ParamTrack(1);
  muted = false;
  pan = 0;
  virtualize = false;
  audibility = 0.5;
  /** distance × cone gain from the last measureSpatial(). */
  spatialGain = 0.5;
  spatialPan = 0.5;

  // spatial
  spatial = SPATIAL_NONE;
  x = 0; y = 0; z = 0;
  ox = 0; oy = 0; oz = 0;
  posDirty = false;
  listenerVersion = -1;
  model = 1; ref = 1; maxDistance = 10000; rolloff = 1;
  coneInner = 360; coneOuter = 360; coneOuterGain = 0;

  // listeners (listeners.ts)
  heard: Heard | null = null;
  /** 0 while the listener the play named is away, else 1; in between while that changes. */
  presence = 0.5;
  /** A sound at the listener's own head, such as a line without a place: no side, no choice. */
  head = false;

  // shaping (shaping.ts). Fractions from the start, so that writes reuse their number boxes.
  /** The environment's gain, apart from volume and fades. */
  gain = 0.5;
  /** Hz; Infinity: none. */
  lowpass = Infinity;
  /** Strength of air absorption; 0: none. */
  air = 0.5;
  /** [metres, gain, …] instead of a distance model. */
  curve: Float64Array | null = null;
  /** From the last measureSpatial(). */
  distance = 0.5;
  distanceGain = 0.5;
  coneFactor = 0.5;
  /** The aux node's gain (setAux). */
  aux = 0.5;
  /** Whether the frame must write this voice's shape (it has, or had, something of its own). */
  shaped = false;
  readonly sends = new Float64Array(MAX_SENDS);
  sendMask = 0;
  /** Occlusion as heard (-1: never asked) and as last answered; rooms.ts turns it into the two values below. */
  occlusion = -0.5;
  occlusionTarget = 0.5;
  occlusionGain = 0.5;
  occlusionHz = Infinity;

  /** The Sound object of the play that holds this voice (audio.ts), null when free. */
  owner: object | null = null;
  onEnd: ((sound: object, reason: string) => void) | null = null;

  constructor(slot: number) {
    this.slot = slot;
  }

  get handle(): number { return handleOf(this.slot, this.gen); }
}

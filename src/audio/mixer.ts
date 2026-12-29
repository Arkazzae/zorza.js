// Buses, snapshots and ducking.
//
// Every bus is a fixed chain built at creation and rewired only when its
// structure changes (a ducking rule or compressor is added):
//
//   input ─▶ duck₁ … duckₙ ─▶ snap ─▶ highpass ─▶ lowpass ─▶ [compressor ─▶ makeup⁻¹] ─▶ fader ─▶ parent.input
//                                                                                        ├─▶ send ─▶ reverb
//                                                                                        └─▶ meter (analyser)
//
// Each stage has its own GainNode so automations never fight: the fader
// carries volume × mute × solo, `snap` the snapshot gain, each ducking rule
// its own gain. Neutral filters are exact pass-throughs (a low-pass at Nyquist
// and a high-pass at 0 Hz have unit coefficients in every Blink/WebKit/Gecko
// biquad), measured in examples/audio. Compressors are inserted only on demand
// because DynamicsCompressorNode delays by 6 ms and adds makeup gain even below
// threshold.
//
// Master ends in an optional limiter (−1 dBFS, 20:1, knee 0) followed by a
// gain that cancels its automatic makeup (spec: makeup = (1/curve(1))^0.6), so
// the level below threshold is unchanged, then the host gain (a volume
// multiplier the host application sets) and the destination.

import { EngineError } from '../core/assert.ts';
import { ParamTrack, dbToGain, type Curve } from './automation.ts';
import type { BusOptions, CompressorParams, DuckingRule, SnapshotBus, SnapshotDef } from './types.ts';

export const STANDARD_BUSES = ['master', 'music', 'ambience', 'effects', 'voice', 'interface', 'reverb'] as const;
const CHANGE_TIME = 0.02;
export const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);

/** An explicit time of 0 (or less) sets at once; anything else ramps. */
function moveTo(track: ParamTrack, value: number, time: number, curve: Curve, now: number): void {
  if (time > 0) track.ramp(value, time, curve, now);
  else track.set(value, now);
}

export class Bus {
  readonly name: string;
  readonly index: number;
  parent: Bus | null;
  readonly ctx: BaseAudioContext;
  readonly input: GainNode;
  readonly snap: GainNode;
  readonly highpass: BiquadFilterNode;
  readonly lowpass: BiquadFilterNode;
  readonly fader: GainNode;
  compressor: DynamicsCompressorNode | null = null;
  makeup: GainNode | null = null;
  send: GainNode | null = null;
  sendTrack: ParamTrack | null = null;
  meter: AnalyserNode | null = null;
  meterData: Float32Array | null = null;
  readonly ducks: GainNode[] = [];
  readonly faderTrack: ParamTrack;
  readonly snapTrack: ParamTrack;
  readonly lpTrack: ParamTrack;
  readonly hpTrack: ParamTrack;
  volume = 1;
  muted = false;
  soloed = false;
  soloSilenced = false;
  /** Bus depth below master (master = 0). */
  depth = 0;
  /** Product of this bus's gains and its ancestors' at the last estimate. */
  gainEstimate = 0.5;
  /** gainEstimate without master and the host volume: what a send that leaves before this bus must carry itself. */
  sendGain = 0.5;
  /** User-set filter cutoffs (snapshot targets apply on top). */
  baseLowpass: number;
  baseHighpass = 0;
  reverbSend = 0;

  constructor(ctx: BaseAudioContext, name: string, index: number, parent: Bus | null) {
    this.ctx = ctx;
    this.name = name;
    this.index = index;
    this.parent = parent;
    this.depth = parent ? parent.depth + 1 : 0;
    this.input = ctx.createGain();
    this.snap = ctx.createGain();
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.lowpass = ctx.createBiquadFilter();
    this.lowpass.type = 'lowpass';
    this.fader = ctx.createGain();
    const nyquist = ctx.sampleRate / 2;
    this.baseLowpass = nyquist;
    this.faderTrack = new ParamTrack(1);
    this.snapTrack = new ParamTrack(1);
    this.lpTrack = new ParamTrack(nyquist, 10);
    this.hpTrack = new ParamTrack(0, 10);
    const now = ctx.currentTime;
    this.faderTrack.bind(this.fader.gain, now);
    this.snapTrack.bind(this.snap.gain, now);
    this.lpTrack.bind(this.lowpass.frequency, now);
    this.hpTrack.bind(this.highpass.frequency, now);
    // Web Audio reads lowpass/highpass Q in dB: −3.01 dB is Butterworth (no peak).
    this.lowpass.Q.setValueAtTime(BUTTERWORTH_Q_DB, now);
    this.highpass.Q.setValueAtTime(BUTTERWORTH_Q_DB, now);
    this.rewire();
  }

  /** The node the bus's output leaves from. */
  get output(): AudioNode { return this.fader; }

  /** Reconnects the chain. Only on structural changes. */
  rewire(): void {
    const chain: AudioNode[] = [this.input, ...this.ducks, this.snap, this.highpass, this.lowpass];
    if (this.compressor && this.makeup) chain.push(this.compressor, this.makeup);
    chain.push(this.fader);
    for (const n of chain) if (n !== this.fader) n.disconnect();
    for (let i = 0; i + 1 < chain.length; i++) chain[i].connect(chain[i + 1]);
  }

  setCompressor(p: CompressorParams | null): void {
    const ctx = this.ctx;
    if (p === null) {
      if (this.compressor) { this.compressor.disconnect(); this.makeup!.disconnect(); this.compressor = null; this.makeup = null; this.rewire(); }
      return;
    }
    if (!this.compressor) { this.compressor = ctx.createDynamicsCompressor(); this.makeup = ctx.createGain(); }
    const c = this.compressor, now = ctx.currentTime;
    const threshold = p.threshold ?? -24, knee = p.knee ?? 30, ratio = p.ratio ?? 12;
    c.threshold.setValueAtTime(threshold, now);
    c.knee.setValueAtTime(knee, now);
    c.ratio.setValueAtTime(ratio, now);
    c.attack.setValueAtTime(p.attack ?? 0.003, now);
    c.release.setValueAtTime(p.release ?? 0.25, now);
    this.makeup!.gain.setValueAtTime(makeupCompensation(threshold, knee, ratio), now);
    this.rewire();
  }
}

/**
 * Inverse of DynamicsCompressorNode's automatic makeup gain, so a bus
 * compressor leaves signals below its threshold at their level. The static
 * curve is the one the spec and every engine (Blink, WebKit, Gecko share the
 * code) use: identity below the threshold, an exponential knee whose
 * constant k is found by the same 15-step search, then a constant ratio;
 * makeup = (1 / curve(1))^0.6.
 */
export function makeupCompensation(threshold: number, knee: number, ratio: number): number {
  const linThreshold = dbLin(threshold);
  const kneeCurve = (x: number, k: number): number => (x < linThreshold ? x : linThreshold + (1 - Math.exp(-k * (x - linThreshold))) / k);
  const slopeAt = (x: number, k: number): number => {
    if (x < linThreshold) return 1;
    const x2 = x * 1.001;
    return (linDb(kneeCurve(x2, k)) - linDb(kneeCurve(x, k))) / (linDb(x2) - linDb(x));
  };
  // k such that the knee ends with slope 1/ratio.
  const xKnee = dbLin(threshold + knee);
  let minK = 0.1, maxK = 10000, k = 5;
  for (let i = 0; i < 15; i++) {
    if (slopeAt(xKnee, k) < 1 / ratio) maxK = k; else minK = k;
    k = Math.sqrt(minK * maxK);
  }
  const kneeThreshold = dbLin(threshold + knee);
  const yKneeDb = linDb(kneeCurve(kneeThreshold, k));
  const saturate = (x: number): number => (x < kneeThreshold ? kneeCurve(x, k) : dbLin(yKneeDb + (linDb(x) - linDb(kneeThreshold)) / ratio));
  const makeup = Math.pow(1 / saturate(1), 0.6);
  return 1 / makeup;
}

function dbLin(db: number): number { return Math.pow(10, db / 20); }
function linDb(x: number): number { return x <= 0 ? -1000 : 20 * Math.log10(x); }

interface DuckState {
  rule: Required<DuckingRule>;
  source: Bus;
  target: Bus;
  gain: number;
  node: GainNode;
  track: ParamTrack;
  active: boolean;
  releaseAt: number;
}

export class Mixer {
  readonly ctx: BaseAudioContext;
  readonly buses: Bus[] = [];
  private readonly byName = new Map<string, Bus>();
  readonly master: Bus;
  readonly limiter: DynamicsCompressorNode | null;
  private readonly limiterMakeup: GainNode | null;
  readonly host: GainNode;
  readonly hostTrack: ParamTrack;
  readonly snapshots = new Map<string, SnapshotDef>();
  activeSnapshot = '';
  readonly ducks: DuckState[] = [];
  /** descends[a * n + b] = 1 when bus b is a or below a. Rebuilt when buses are added. */
  private descends = new Uint8Array(0);
  reverbInput: AudioNode | null = null;

  constructor(ctx: BaseAudioContext, destination: AudioNode, limiter: boolean) {
    this.ctx = ctx;
    this.master = this.add('master', null);
    this.host = ctx.createGain();
    this.hostTrack = new ParamTrack(1);
    this.hostTrack.bind(this.host.gain, ctx.currentTime);
    if (limiter) {
      const l = ctx.createDynamicsCompressor();
      const now = ctx.currentTime;
      l.threshold.setValueAtTime(-1, now); l.knee.setValueAtTime(0, now); l.ratio.setValueAtTime(20, now);
      l.attack.setValueAtTime(0.002, now); l.release.setValueAtTime(0.12, now);
      const m = ctx.createGain();
      m.gain.setValueAtTime(makeupCompensation(-1, 0, 20), now);
      this.master.fader.connect(l); l.connect(m); m.connect(this.host);
      this.limiter = l; this.limiterMakeup = m;
    } else {
      this.master.fader.connect(this.host);
      this.limiter = null; this.limiterMakeup = null;
    }
    this.host.connect(destination);
    for (const name of STANDARD_BUSES) if (name !== 'master') this.add(name, this.master);
  }

  add(name: string, parent: Bus | null, options: BusOptions = {}): Bus {
    if (this.byName.has(name)) throw new EngineError(`audio: bus '${name}' already exists`);
    const bus = new Bus(this.ctx, name, this.buses.length, parent);
    this.buses.push(bus);
    this.byName.set(name, bus);
    if (parent) bus.fader.connect(parent.input);
    this.rebuildDescends();
    if (options.volume !== undefined) this.setVolume(bus, options.volume, 0);
    if (options.lowpass !== undefined) this.setLowpass(bus, options.lowpass, 0);
    if (options.highpass !== undefined) this.setHighpass(bus, options.highpass, 0);
    if (options.compressor) bus.setCompressor(options.compressor);
    if (options.reverbSend) this.setReverbSend(bus, options.reverbSend, 0);
    if (options.meter) this.enableMeter(bus);
    return bus;
  }

  get(name: string): Bus | undefined { return this.byName.get(name); }

  require(name: string): Bus {
    const b = this.byName.get(name);
    if (!b) throw new EngineError(`audio: unknown bus '${name}' (known: ${[...this.byName.keys()].join(', ')})`);
    return b;
  }

  private rebuildDescends(): void {
    const n = this.buses.length;
    this.descends = new Uint8Array(n * n);
    for (const b of this.buses) {
      for (let a: Bus | null = b; a; a = a.parent) this.descends[a.index * n + b.index] = 1;
    }
  }

  /** True when bus `b` is `a` or below it. */
  isWithin(b: number, a: number): boolean {
    return this.descends[a * this.buses.length + b] === 1;
  }

  private faderValue(b: Bus): number {
    return b.muted || b.soloSilenced ? 0 : b.volume;
  }

  private applyFader(b: Bus, time: number, curve: Curve = 'linear'): void {
    const now = this.ctx.currentTime;
    moveTo(b.faderTrack, this.faderValue(b), time, curve, now);
  }

  setVolume(b: Bus, v: number, time = CHANGE_TIME, curve: Curve = 'linear'): void {
    b.volume = v < 0 ? 0 : v;
    this.applyFader(b, time, curve);
  }

  setMuted(b: Bus, muted: boolean, time = CHANGE_TIME): void {
    b.muted = muted;
    this.applyFader(b, time);
  }

  setSolo(b: Bus, solo: boolean, time = CHANGE_TIME): void {
    b.soloed = solo;
    const any = this.buses.some(x => x.soloed);
    for (const x of this.buses) {
      let open = !any || x === this.master;
      if (!open) {
        for (const s of this.buses) {
          if (!s.soloed) continue;
          if (this.isWithin(x.index, s.index) || this.isWithin(s.index, x.index)) { open = true; break; }
        }
      }
      const silenced = !open;
      if (silenced !== x.soloSilenced) { x.soloSilenced = silenced; this.applyFader(x, time); }
    }
  }

  setLowpass(b: Bus, hz: number, time = CHANGE_TIME): void {
    b.baseLowpass = Math.min(hz, this.ctx.sampleRate / 2);
    this.applyFilters(b, time);
  }

  setHighpass(b: Bus, hz: number, time = CHANGE_TIME): void {
    b.baseHighpass = Math.max(0, hz);
    this.applyFilters(b, time);
  }

  setReverbSend(b: Bus, level: number, time = CHANGE_TIME): void {
    if (!this.reverbInput) { b.reverbSend = level; return; }
    if (!b.send) {
      if (level <= 0) { b.reverbSend = 0; return; }
      b.send = this.ctx.createGain();
      b.sendTrack = new ParamTrack(0);
      b.sendTrack.bind(b.send.gain, this.ctx.currentTime);
      b.fader.connect(b.send);
      b.send.connect(this.reverbInput);
    }
    b.reverbSend = level;
    moveTo(b.sendTrack!, level, time, 'linear', this.ctx.currentTime);
  }

  /** Connects sends once the reverb exists (sends requested earlier are applied now). */
  attachReverb(input: AudioNode): void {
    this.reverbInput = input;
    for (const b of this.buses) if (b.reverbSend > 0) this.setReverbSend(b, b.reverbSend, 0);
  }

  enableMeter(b: Bus, fftSize = 1024): void {
    if (b.meter) return;
    b.meter = this.ctx.createAnalyser();
    b.meter.fftSize = fftSize;
    b.meterData = new Float32Array(fftSize);
    b.fader.connect(b.meter);
  }

  /** Peak and RMS (linear) of the last fftSize samples into out[0], out[1]. */
  readMeter(b: Bus, out: Float32Array): boolean {
    if (!b.meter || !b.meterData) return false;
    b.meter.getFloatTimeDomainData(b.meterData as Float32Array<ArrayBuffer>);
    const d = b.meterData;
    let peak = 0, sum = 0;
    for (let i = 0; i < d.length; i++) { const s = d[i]; const a = s < 0 ? -s : s; if (a > peak) peak = a; sum += s * s; }
    out[0] = peak; out[1] = Math.sqrt(sum / d.length);
    return true;
  }

  // ---- snapshots ----

  defineSnapshot(name: string, def: SnapshotDef): void {
    for (const key of Object.keys(def)) if (key !== '*' && !this.byName.has(key)) throw new EngineError(`audio: snapshot '${name}' names unknown bus '${key}'`);
    this.snapshots.set(name, def);
  }

  private snapshotEntry(def: SnapshotDef | undefined, b: Bus): SnapshotBus | undefined {
    if (!def) return undefined;
    const own = def[b.name];
    if (own) return own;
    if (b.name in def) return own;
    // '*' covers top-level buses only, so a child is not filtered twice.
    return b.parent === this.master ? def['*'] : undefined;
  }

  /** Moves every bus to the snapshot's settings over `time` seconds ('' = neutral). */
  applySnapshot(name: string, time = 0.3): void {
    const def = name ? this.snapshots.get(name) : undefined;
    if (name && !def) throw new EngineError(`audio: unknown snapshot '${name}'`);
    this.activeSnapshot = name;
    const now = this.ctx.currentTime;
    for (const b of this.buses) {
      const e = this.snapshotEntry(def, b);
      moveTo(b.snapTrack, dbToGain(e?.volumeDb ?? 0), time, 'exponential', now);
      this.applyFilters(b, time, e);
    }
  }

  private applyFilters(b: Bus, time: number, e = this.snapshotEntry(this.activeSnapshot ? this.snapshots.get(this.activeSnapshot) : undefined, b)): void {
    const now = this.ctx.currentTime;
    const nyquist = this.ctx.sampleRate / 2;
    const lp = Math.min(b.baseLowpass, e?.lowpass ?? nyquist, nyquist);
    const hp = Math.max(b.baseHighpass, e?.highpass ?? 0);
    moveTo(b.lpTrack, lp, time, 'exponential', now);
    moveTo(b.hpTrack, hp, time, 'exponential', now);
  }

  // ---- ducking ----

  addDucking(r: DuckingRule): number {
    const source = this.require(r.source), target = this.require(r.target);
    if (this.isWithin(target.index, source.index)) throw new EngineError(`audio: ducking '${r.source}' → '${r.target}' would duck the source itself`);
    const rule: Required<DuckingRule> = { attack: 0.15, hold: 0.25, release: 0.6, ...r };
    const node = this.ctx.createGain();
    const track = new ParamTrack(1);
    track.bind(node.gain, this.ctx.currentTime);
    target.ducks.push(node);
    target.rewire();
    this.ducks.push({ rule, source, target, gain: dbToGain(rule.amountDb), node, track, active: false, releaseAt: Infinity });
    return this.ducks.length - 1;
  }

  /**
   * Plans one rule's envelope from the voices on its source bus:
   * `count` sounding voices, the earliest start S and the latest end E
   * (Infinity when a voice has no known end). With count 0, E is when the
   * last voice stopped. Schedules exact AudioParam ramps: the attack begins at
   * max(now, S), the release at E + hold.
   */
  planDuck(i: number, now: number, count: number, start: number, end: number): void {
    const d = this.ducks[i];
    const { attack, hold, release } = d.rule;
    const tr = d.track;
    if (count > 0) {
      if (!d.active) {
        d.active = true;
        tr.ramp(d.gain, attack, 'exponential', Math.max(now, start), now);
        d.releaseAt = Infinity;
      }
      const r = end === Infinity ? Infinity : end + hold;
      if (r === d.releaseAt) return;
      const old = d.releaseAt;
      if (old !== Infinity && old <= now) {
        // The release has begun: duck again from where it is.
        tr.ramp(d.gain, attack, 'exponential', now, now);
      } else if (old !== Infinity && r > old) {
        tr.hold(old, now); // drop the pending release
      }
      if (r !== Infinity) tr.ramp(1, release, 'exponential', Math.max(now, r), now);
      d.releaseAt = r;
    } else if (d.active) {
      d.active = false;
      const r = Math.max(now, end + hold);
      if (d.releaseAt !== Infinity && d.releaseAt <= r) return; // already releasing (or planned earlier)
      tr.ramp(1, release, 'exponential', r, now);
      d.releaseAt = r;
    }
  }

  // ---- estimates ----

  /** Recomputes gainEstimate for every bus at time t (parents before children: index order). */
  estimate(t: number): void {
    const buses = this.buses;
    for (let i = 0; i < buses.length; i++) {
      const b = buses[i];
      b.faderTrack.sample(t); b.snapTrack.sample(t);
      let g = b.faderTrack.current * b.snapTrack.current;
      for (let k = 0; k < this.ducks.length; k++) {
        const d = this.ducks[k];
        if (d.target === b) { d.track.sample(t); g *= d.track.current; }
      }
      if (!b.parent) this.hostTrack.sample(t);
      b.gainEstimate = g * (b.parent ? b.parent.gainEstimate : this.hostTrack.current);
      b.sendGain = b.parent ? g * b.parent.sendGain : 1;
    }
  }

  setHost(v: number, time = CHANGE_TIME): void {
    moveTo(this.hostTrack, v < 0 ? 0 : v > 1 ? 1 : v, time, 'linear', this.ctx.currentTime);
  }

  dispose(): void {
    for (const b of this.buses) {
      b.input.disconnect(); b.snap.disconnect(); b.highpass.disconnect(); b.lowpass.disconnect(); b.fader.disconnect();
      for (const d of b.ducks) d.disconnect();
      b.compressor?.disconnect(); b.makeup?.disconnect(); b.send?.disconnect(); b.meter?.disconnect();
    }
    this.limiter?.disconnect(); this.limiterMakeup?.disconnect(); this.host.disconnect();
  }
}

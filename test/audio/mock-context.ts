// A small mocked Web Audio API for node --test. It records what the engine
// does (connections, automation events, source starts and stops) and
// evaluates AudioParam timelines with the Web Audio rules for the event types
// the engine uses, so tests can compare the engine's own mirror against an
// independent implementation.

/* eslint-disable @typescript-eslint/no-explicit-any */

interface ParamEvent { type: 'set' | 'linear' | 'exp' | 'target'; time: number; value: number; tau?: number; order: number }

let order = 0;

export class MockParam {
  value: number;
  defaultValue: number;
  minValue = -3.4e38;
  maxValue = 3.4e38;
  events: ParamEvent[] = [];
  calls: string[] = [];
  constructor(v: number) { this.value = v; this.defaultValue = v; }

  private add(e: Omit<ParamEvent, 'order'>): this {
    if (!Number.isFinite(e.time) || e.time < 0) throw new RangeError(`bad time ${e.time}`);
    if (!Number.isFinite(e.value)) throw new RangeError(`bad value ${e.value}`);
    this.events.push({ ...e, order: order++ });
    this.events.sort((a, b) => a.time - b.time || a.order - b.order);
    return this;
  }
  setValueAtTime(v: number, t: number): this { this.calls.push(`set ${v} @${t}`); return this.add({ type: 'set', time: t, value: v }); }
  linearRampToValueAtTime(v: number, t: number): this { this.calls.push(`lin ${v} @${t}`); return this.add({ type: 'linear', time: t, value: v }); }
  exponentialRampToValueAtTime(v: number, t: number): this {
    if (v === 0) throw new RangeError('exponential ramp to 0');
    this.calls.push(`exp ${v} @${t}`);
    return this.add({ type: 'exp', time: t, value: v });
  }
  setTargetAtTime(v: number, t: number, tau: number): this { return this.add({ type: 'target', time: t, value: v, tau }); }
  setValueCurveAtTime(): this { throw new Error('setValueCurveAtTime is not used by the engine'); }
  cancelScheduledValues(t: number): this { this.calls.push(`cancel @${t}`); this.events = this.events.filter(e => e.time < t); return this; }
  cancelAndHoldAtTime(): this { throw new Error('cancelAndHoldAtTime is not used by the engine'); }

  /** Web Audio timeline value at time t. */
  at(t: number): number {
    const ev = this.events;
    let prevTime = 0, prevValue = this.defaultValue;
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i];
      if (e.time > t) {
        if (e.type === 'linear') {
          if (e.time === prevTime) return e.value;
          return prevValue + (e.value - prevValue) * (t - prevTime) / (e.time - prevTime);
        }
        if (e.type === 'exp') {
          if (prevValue === 0 || prevValue * e.value < 0) return prevValue;
          return prevValue * Math.pow(e.value / prevValue, (t - prevTime) / (e.time - prevTime));
        }
        return prevValue;
      }
      if (e.type === 'target') {
        // Not used by the engine; treated as an instant set for completeness.
        prevValue = e.value; prevTime = e.time; continue;
      }
      prevValue = e.value; prevTime = e.time;
    }
    return prevValue;
  }
}

export class MockNode {
  ctx: MockContext;
  kind: string;
  outputs = new Set<any>();
  numberOfOutputs = 1;
  channelCount = 2;
  constructor(ctx: MockContext, kind: string) { this.ctx = ctx; this.kind = kind; ctx.nodes.push(this); }
  connect(dest: any): any { this.outputs.add(dest); return dest; }
  disconnect(dest?: any): void { if (dest === undefined) this.outputs.clear(); else this.outputs.delete(dest); }
}

export class MockGain extends MockNode {
  gain = new MockParam(1);
  constructor(ctx: MockContext) { super(ctx, 'gain'); }
}

export class MockStereoPanner extends MockNode {
  pan = new MockParam(0);
  constructor(ctx: MockContext) { super(ctx, 'stereo'); }
}

export class MockPanner extends MockNode {
  panningModel = 'equalpower';
  distanceModel = 'inverse';
  refDistance = 1; maxDistance = 10000; rolloffFactor = 1;
  coneInnerAngle = 360; coneOuterAngle = 360; coneOuterGain = 0;
  positionX = new MockParam(0); positionY = new MockParam(0); positionZ = new MockParam(0);
  orientationX = new MockParam(1); orientationY = new MockParam(0); orientationZ = new MockParam(0);
  constructor(ctx: MockContext) { super(ctx, 'panner'); }
}

export class MockBiquad extends MockNode {
  type = 'lowpass';
  frequency = new MockParam(350); Q = new MockParam(1); gain = new MockParam(0); detune = new MockParam(0);
  constructor(ctx: MockContext) { super(ctx, 'biquad'); }
}

export class MockCompressor extends MockNode {
  threshold = new MockParam(-24); knee = new MockParam(30); ratio = new MockParam(12);
  attack = new MockParam(0.003); release = new MockParam(0.25); reduction = 0;
  constructor(ctx: MockContext) { super(ctx, 'compressor'); }
}

export class MockDelay extends MockNode {
  delayTime = new MockParam(0);
  constructor(ctx: MockContext) { super(ctx, 'delay'); }
}

export class MockConvolver extends MockNode {
  buffer: MockBuffer | null = null; normalize = true;
  constructor(ctx: MockContext) { super(ctx, 'convolver'); }
}

export class MockAnalyser extends MockNode {
  fftSize = 2048; smoothingTimeConstant = 0.8;
  constructor(ctx: MockContext) { super(ctx, 'analyser'); }
  getFloatTimeDomainData(a: Float32Array): void { a.fill(0); }
}

export class MockBuffer {
  sampleRate: number; length: number; numberOfChannels: number; duration: number;
  private data: Float32Array[] = [];
  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels; this.length = length; this.sampleRate = sampleRate; this.duration = length / sampleRate;
  }
  getChannelData(c: number): Float32Array {
    while (this.data.length <= c) this.data.push(new Float32Array(this.length));
    return this.data[c];
  }
  copyToChannel(src: Float32Array, c: number): void { this.getChannelData(c).set(src); }
}

export class MockSource extends MockNode {
  buffer: MockBuffer | null = null;
  loop = false; loopStart = 0; loopEnd = 0;
  playbackRate = new MockParam(1);
  detune = new MockParam(0);
  onended: ((e: any) => void) | null = null;
  started: { when: number; offset: number; duration?: number } | null = null;
  stopped: number | null = null;
  constructor(ctx: MockContext) { super(ctx, 'source'); ctx.sources.push(this); }
  start(when = 0, offset = 0, duration?: number): void {
    if (this.started) throw new Error('InvalidStateError: start called twice');
    this.started = duration === undefined ? { when, offset } : { when, offset, duration };
  }
  stop(when = 0): void {
    if (!this.started) throw new Error('InvalidStateError: stop before start');
    this.stopped = when;
  }
  /** Test helper: deliver the ended event. */
  end(): void { this.onended?.({ target: this }); }
}

export class MockMediaSource extends MockNode {
  mediaElement: any;
  constructor(ctx: MockContext, el: any) { super(ctx, 'media'); this.mediaElement = el; }
}

export class MockListener {
  positionX = new MockParam(0); positionY = new MockParam(0); positionZ = new MockParam(0);
  forwardX = new MockParam(0); forwardY = new MockParam(0); forwardZ = new MockParam(-1);
  upX = new MockParam(0); upY = new MockParam(1); upZ = new MockParam(0);
}

export interface MockContextOptions {
  sampleRate?: number;
  /** Initial state; 'suspended' models a context created before a gesture. */
  state?: 'suspended' | 'running';
  /** When false, resume() stays pending until grantGesture(). */
  autoResume?: boolean;
  /** Formats decodeAudioData refuses in synthetic bytes (see encodeTestBytes). */
  undecodable?: string[];
  /** Real encoded files (the engine's format probes) of these formats decode; others fail. */
  realFormats?: string[];
}

/** Independent magic-byte identification for the mock decoder. */
function mockSniff(b: Uint8Array): string {
  const s = (o: number, t: string): boolean => [...t].every((c, i) => b[o + i] === c.charCodeAt(0));
  if (s(0, 'RIFF')) return 'wav';
  if (s(0, 'fLaC')) return 'flac';
  if (s(0, 'OggS')) { for (let i = 0; i < 64; i++) if (s(i, 'OpusHead')) return 'opus'; return 'ogg'; }
  if (b[0] === 0x1a && b[1] === 0x45) return 'webm';
  if (s(4, 'ftyp')) return 'm4a';
  if (s(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'mp3';
  return '?';
}

/** Bytes the mock decoder understands: 'MOCK' + format + duration + channels. */
export function encodeTestBytes(format: string, duration: number, channels = 1): ArrayBuffer {
  const text = `MOCK ${format} ${duration} ${channels}`;
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export class MockContext {
  sampleRate: number;
  currentTime = 0;
  state: string;
  baseLatency = 0.005;
  outputLatency = 0;
  destination: MockNode;
  listener = new MockListener();
  nodes: MockNode[] = [];
  sources: MockSource[] = [];
  decodes = 0;
  resumeCalls = 0;
  suspendCalls = 0;
  onstatechange: ((e: any) => void) | null = null;
  private listeners = new Map<string, Set<(e: any) => void>>();
  private pendingResume: (() => void)[] = [];
  autoResume: boolean;
  undecodable: Set<string>;
  realFormats: Set<string>;

  constructor(o: MockContextOptions = {}) {
    this.sampleRate = o.sampleRate ?? 48000;
    this.state = o.state ?? 'running';
    this.autoResume = o.autoResume ?? true;
    this.undecodable = new Set(o.undecodable ?? []);
    this.realFormats = new Set(o.realFormats ?? ['mp3', 'wav', 'ogg', 'opus', 'webm', 'm4a', 'flac']);
    this.destination = new MockNode(this, 'destination');
  }

  addEventListener(type: string, fn: (e: any) => void): void {
    let s = this.listeners.get(type);
    if (!s) this.listeners.set(type, s = new Set());
    s.add(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void): void { this.listeners.get(type)?.delete(fn); }
  private setState(s: string): void {
    if (this.state === s) return;
    this.state = s;
    const e = { type: 'statechange', target: this };
    this.onstatechange?.(e);
    for (const fn of this.listeners.get('statechange') ?? []) fn(e);
  }
  /** Test helper: a user gesture arrived; pending resume() calls succeed. */
  grantGesture(): void {
    this.autoResume = true;
    const p = this.pendingResume; this.pendingResume = [];
    for (const r of p) r();
  }
  /** Test helper: the system interrupted audio (Safari's 'interrupted'). */
  interrupt(): void { this.setState('interrupted'); }
  resume(): Promise<void> {
    this.resumeCalls++;
    if (this.state === 'closed') return Promise.reject(new Error('closed'));
    return new Promise(ok => {
      const done = (): void => { this.setState('running'); ok(); };
      if (this.autoResume) queueMicrotask(done); else this.pendingResume.push(done);
    });
  }
  suspend(): Promise<void> {
    this.suspendCalls++;
    return new Promise(ok => queueMicrotask(() => { if (this.state !== 'closed') this.setState('suspended'); ok(); }));
  }
  close(): Promise<void> { this.setState('closed'); return Promise.resolve(); }
  /** Test helper: advances the clock. */
  advance(dt: number): void { this.currentTime += dt; }

  createGain(): any { return new MockGain(this); }
  createStereoPanner(): any { return new MockStereoPanner(this); }
  createPanner(): any { return new MockPanner(this); }
  createBiquadFilter(): any { return new MockBiquad(this); }
  createDynamicsCompressor(): any { return new MockCompressor(this); }
  createDelay(): any { return new MockDelay(this); }
  createConvolver(): any { return new MockConvolver(this); }
  createAnalyser(): any { return new MockAnalyser(this); }
  createBufferSource(): any { return new MockSource(this); }
  createMediaElementSource(el: any): any { return new MockMediaSource(this, el); }
  createBuffer(channels: number, length: number, rate: number): any { return new MockBuffer(channels, length, rate); }
  decodeAudioData(data: ArrayBuffer, ok?: (b: any) => void, fail?: (e: any) => void): Promise<any> {
    this.decodes++;
    const bytes = new Uint8Array(data);
    const text = new TextDecoder().decode(bytes.subarray(0, 64));
    let m = /^MOCK (\S+) ([\d.]+) (\d+)/.exec(text);
    // `undecodable` applies to synthetic bytes only, so the format probes can
    // say yes while a particular file fails (a false-positive capability).
    const synthetic = m !== null;
    if (!m) {
      const f = mockSniff(bytes);
      if (this.realFormats.has(f)) m = Object.assign(['', f, '0.02', '1'], { index: 0, input: '' }) as RegExpExecArray;
    }
    return new Promise((resolve, reject) => {
      queueMicrotask(() => {
        if (!m || (synthetic && this.undecodable.has(m[1]))) {
          const e = new Error('EncodingError: unable to decode');
          fail?.(e); reject(e); return;
        }
        const b = new MockBuffer(Number(m[3]), Math.round(Number(m[2]) * this.sampleRate), this.sampleRate);
        ok?.(b); resolve(b);
      });
    });
  }
}

/** Follows connections from `node` and returns the kinds along the first path to `target`. */
export function pathTo(node: any, target: any, seen = new Set<any>()): string[] | null {
  if (node === target) return [node.kind ?? 'target'];
  if (seen.has(node)) return null;
  seen.add(node);
  for (const out of node.outputs ?? []) {
    const p = pathTo(out, target, seen);
    if (p) return [node.kind, ...p];
  }
  return null;
}

/** A fake document: EventTarget plus `hidden`. */
export class MockDocument extends EventTarget {
  hidden = false;
  visibilityState = 'visible';
  setHidden(h: boolean): void {
    this.hidden = h; this.visibilityState = h ? 'hidden' : 'visible';
    this.dispatchEvent(new Event('visibilitychange'));
  }
  gesture(type = 'pointerdown'): void { this.dispatchEvent(new Event(type)); }
  listenerCount = 0;
}

/** A fake HTMLAudioElement for streaming tests. */
export class MockMediaElement extends EventTarget {
  src = '';
  crossOrigin: string | null = null;
  preload = '';
  loop = false;
  playbackRate = 1;
  preservesPitch = true;
  currentTime = 0;
  duration = NaN;
  paused = true;
  volume = 1;
  readyState = 0;
  error: any = null;
  playCalls = 0;
  /** When set, play() rejects with NotAllowedError. */
  blocked = false;
  canPlayType(type: string): string { return /mpeg|ogg|wav/.test(type) ? 'probably' : ''; }
  load(): void {}
  play(): Promise<void> {
    this.playCalls++;
    if (this.blocked) return Promise.reject(Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' }));
    this.paused = false;
    queueMicrotask(() => this.dispatchEvent(new Event('playing')));
    return Promise.resolve();
  }
  pause(): void { this.paused = true; }
  removeAttribute(name: string): void { if (name === 'src') this.src = ''; }
  fire(type: string): void { this.dispatchEvent(new Event(type)); }
}

export const flush = (): Promise<void> => new Promise(r => setTimeout(r, 0));

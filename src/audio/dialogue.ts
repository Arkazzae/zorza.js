// Dialogue: a line queue with priorities and interruption rules, language
// selection with fallback, subtitles, ducking and mouth envelopes.
//
// One line holds the floor at a time, as in a conversation. Rules for say():
//   - the same speaker talking again cuts their current line (reason
//     'interrupted') and replaces their queued lines of lower or equal priority;
//   - a line of higher priority than the current one pre-empts it ('preempted');
//   - anything else waits in the queue, highest priority first, then oldest,
//     and is dropped if it waited longer than its maxWait ('expired');
//   - a short gap separates consecutive lines.
// Lines are sounds on the 'voice' bus with a loudness envelope computed at
// load (or shipped from tools/audio/envelope.ts); mouth(speaker) samples it at
// the time the listener hears, for jaw animation.
// Subtitle events are delivered from update(), never from inside say().

import { EngineError } from '../core/assert.ts';
import { mouthOpen } from './envelope.ts';
import { EV_ENDED, EV_ERROR, EV_EXPIRED, EV_REFUSED, EV_STOLEN, EV_STOPPED } from './events.ts';
import type { AudioEngine } from './audio.ts';
import type { Alternatives, EnvelopeData, SpatialMode } from './types.ts';
import { V_PLAYING, type Voice } from './voice.ts';

export interface LineDef {
  speaker: string;
  /** Clip per language: { en: 'vo/guide/talk_r1a.mp3', pl: 'vo/guide/talk_r1a-pl.mp3' }. */
  src?: Record<string, Alternatives>;
  /** Or an already defined sound (with languages). */
  sound?: string;
  /** Subtitle text per language. */
  text?: Record<string, string>;
  /** Default 50. */
  priority?: number;
  volume?: number;
  envelope?: EnvelopeData | Record<string, EnvelopeData>;
}

export interface SayOptions {
  priority?: number;
  language?: string;
  /** Seconds the line may wait in the queue (default 6). */
  maxWait?: number;
  volume?: number;
}

export type SubtitlePhase = 'start' | 'end' | 'drop';

/** One record, reused for every callback: copy what you keep. */
export interface SubtitleEvent {
  phase: SubtitlePhase;
  line: string;
  speaker: string;
  text: string;
  language: string;
  /** 'ended' | 'interrupted' | 'preempted' | 'stopped' | 'expired' | 'stolen' | 'error' | 'full'. */
  reason: string;
  ticket: number;
  handle: number;
  /** Context time the line started (start/end) or 0. */
  time: number;
}

export interface DialogueOptions {
  bus?: string;
  /** Ducking of music and ambience while a line plays (dB, 0 disables). */
  duckMusicDb?: number;
  duckAmbienceDb?: number;
  duckAttack?: number;
  duckRelease?: number;
  /** Silence between consecutive lines, seconds. */
  gap?: number;
  maxQueue?: number;
  /** Panning of speakers that have a position. Default 'stereo'. */
  spatial?: SpatialMode;
  /** Fade when a line is cut. */
  cutFade?: number;
}

interface LineRecord { id: string; speaker: number; sound: number; text: Record<string, string>; priority: number; volume: number }

interface Speaker {
  name: string;
  x: number; y: number; z: number;
  positioned: boolean;
}

const REASON_BY_EVENT: Record<number, string> = { [EV_ENDED]: 'ended', [EV_STOPPED]: 'stopped', [EV_STOLEN]: 'stolen', [EV_EXPIRED]: 'expired', [EV_ERROR]: 'error', [EV_REFUSED]: 'refused' };

export class DialogueSystem {
  private readonly engine: AudioEngine;
  private readonly lines = new Map<string, LineRecord>();
  private readonly speakers: Speaker[] = [];
  private readonly speakerIndex = new Map<string, number>();
  private readonly opts: Required<DialogueOptions>;
  /** Called for every subtitle event (from update()). */
  onSubtitle: ((e: SubtitleEvent) => void) | null = null;
  private readonly event: SubtitleEvent = { phase: 'start', line: '', speaker: '', text: '', language: '', reason: '', ticket: 0, handle: 0, time: 0 };

  // Floor (the line playing)
  private floorLine: LineRecord | null = null;
  private floorHandle = 0;
  private floorTicket = 0;
  private floorPriority = 0;
  private floorStarted = false;
  private floorEndReason = '';
  private gapUntil = 0;

  // Queue (fixed capacity)
  private readonly qLine: (LineRecord | null)[];
  private readonly qPriority: Int32Array;
  private readonly qTicket: Int32Array;
  private readonly qAt: Float64Array;
  private readonly qMaxWait: Float64Array;
  private readonly qVolume: Float64Array;
  private readonly qLanguage: string[];
  private qCount = 0;
  private ticketSerial = 0;

  // Deferred notifications
  private pendCount = 0;
  private readonly pend: { phase: SubtitlePhase; line: LineRecord; ticket: number; handle: number; reason: string; language: string; time: number }[] = [];

  constructor(engine: AudioEngine, options: DialogueOptions = {}) {
    this.engine = engine;
    this.opts = {
      bus: options.bus ?? 'voice', duckMusicDb: options.duckMusicDb ?? -9, duckAmbienceDb: options.duckAmbienceDb ?? -6,
      duckAttack: options.duckAttack ?? 0.12, duckRelease: options.duckRelease ?? 0.6, gap: options.gap ?? 0.15,
      maxQueue: options.maxQueue ?? 16, spatial: options.spatial ?? 'stereo', cutFade: options.cutFade ?? 0.08,
    };
    const n = this.opts.maxQueue;
    this.qLine = new Array(n).fill(null);
    this.qPriority = new Int32Array(n); this.qTicket = new Int32Array(n);
    this.qAt = new Float64Array(n); this.qMaxWait = new Float64Array(n); this.qVolume = new Float64Array(n);
    this.qLanguage = new Array(n).fill('');
    for (let i = 0; i < 8; i++) this.pend.push({ phase: 'start', line: null as unknown as LineRecord, ticket: 0, handle: 0, reason: '', language: '', time: 0 });
    const o = this.opts;
    if (o.duckMusicDb < 0) engine.addDucking({ source: o.bus, target: 'music', amountDb: o.duckMusicDb, attack: o.duckAttack, hold: 0.2, release: o.duckRelease });
    if (o.duckAmbienceDb < 0) engine.addDucking({ source: o.bus, target: 'ambience', amountDb: o.duckAmbienceDb, attack: o.duckAttack, hold: 0.2, release: o.duckRelease });
    engine.addUpdater((_dt, now) => this.update(now));
    engine.addFinishHook((v, reason) => this.onFinish(v, reason));
  }

  private speaker(name: string): number {
    let i = this.speakerIndex.get(name);
    if (i === undefined) {
      i = this.speakers.length;
      this.speakers.push({ name, x: 0, y: 0, z: 0, positioned: false });
      this.speakerIndex.set(name, i);
    }
    return i;
  }

  /** Defines a line (load time). */
  define(id: string, def: LineDef): void {
    if (this.lines.has(id)) throw new EngineError(`dialogue: line '${id}' already defined`);
    let sound: number;
    if (def.sound) {
      sound = this.engine.soundIndex(def.sound);
      if (sound < 0) throw new EngineError(`dialogue: line '${id}' references unknown sound '${def.sound}'`);
    } else if (def.src) {
      sound = this.engine.define(`line:${id}`, {
        languages: def.src, bus: this.opts.bus, envelope: def.envelope ?? true, priority: 200, maxInstances: 2,
        whenLocked: 'queue', queueTimeout: 4, spatial: this.opts.spatial, distance: { model: 'inverse', ref: 1.5, rolloff: 0.6 },
      });
    } else throw new EngineError(`dialogue: line '${id}' needs src or sound`);
    this.lines.set(id, { id, speaker: this.speaker(def.speaker), sound, text: def.text ?? {}, priority: def.priority ?? 50, volume: def.volume ?? 1 });
  }

  /** Sound names of lines, for engine.load(). */
  soundsOf(ids: readonly string[] = [...this.lines.keys()]): string[] {
    return ids.map(id => this.engine.soundName(this.lines.get(id)!.sound));
  }

  setSpeakerPosition(name: string, x: number, y: number, z: number): void {
    const s = this.speakers[this.speaker(name)];
    s.x = x; s.y = y; s.z = z; s.positioned = true;
    if (this.floorLine && this.floorLine.speaker === this.speaker(name)) this.engine.setPosition(this.floorHandle, x, y, z);
  }

  /** Queues or plays a line. Returns a ticket (> 0), or 0 when dropped at once. */
  say(id: string, o: SayOptions = {}): number {
    const line = this.lines.get(id);
    if (!line) throw new EngineError(`dialogue: unknown line '${id}'`);
    const priority = o.priority ?? line.priority;
    const ticket = ++this.ticketSerial;
    const language = o.language ?? '';
    const volume = o.volume ?? 1;
    const maxWait = o.maxWait ?? 6;
    // Replace the same speaker's queued lines that do not outrank this one.
    for (let i = this.qCount - 1; i >= 0; i--) {
      const q = this.qLine[i]!;
      if (q.speaker === line.speaker && this.qPriority[i] <= priority) { this.notify('drop', q, this.qTicket[i], 0, 'interrupted', ''); this.removeQueued(i); }
    }
    // Before unlock nothing can be heard: lines wait in the queue (maxWait still applies).
    if (!this.engine.unlocked) return this.enqueue(line, ticket, priority, language, volume, maxWait);
    if (this.floorLine) {
      if (this.floorLine.speaker === line.speaker) { this.cut('interrupted'); return this.start(line, ticket, priority, language, volume); }
      if (priority > this.floorPriority) { this.cut('preempted'); return this.start(line, ticket, priority, language, volume); }
      return this.enqueue(line, ticket, priority, language, volume, maxWait);
    }
    if (this.engine.clock < this.gapUntil) return this.enqueue(line, ticket, priority, language, volume, maxWait);
    return this.start(line, ticket, priority, language, volume);
  }

  /** Stops the current line (and the queue when `clearQueue`). */
  stop(clearQueue = true): void {
    if (this.floorLine) this.cut('stopped');
    if (clearQueue) this.clearQueue();
  }

  clearQueue(): void {
    for (let i = this.qCount - 1; i >= 0; i--) { this.notify('drop', this.qLine[i]!, this.qTicket[i], 0, 'stopped', ''); this.removeQueued(i); }
  }

  /** Whether `speaker` (or anyone) holds the floor. */
  isSpeaking(speaker?: string): boolean {
    if (!this.floorLine) return false;
    return speaker === undefined || this.speakers[this.floorLine.speaker].name === speaker;
  }

  get queued(): number { return this.qCount; }

  /** Handle of the line playing (0 when none). */
  get handle(): number { return this.floorLine ? this.floorHandle : 0; }

  /** Mouth opening 0..1 for `speaker` at the time the listener hears now. */
  mouth(speaker: string): number {
    const line = this.floorLine;
    if (!line || this.speakers[line.speaker].name !== speaker) return 0;
    const v = this.engine.voice(this.floorHandle);
    if (!v || !v.envelope) return 0;
    const pos = this.engine.heardPosition(v);
    if (pos < 0) return 0;
    return mouthOpen(v.envelope, pos - v.envelopeOffset);
  }

  private start(line: LineRecord, ticket: number, priority: number, language: string, volume: number): number {
    const e = this.engine;
    const sp = this.speakers[line.speaker];
    const lp = e.listener.position;
    const x = sp.positioned ? sp.x : lp[0], y = sp.positioned ? sp.y : lp[1], z = sp.positioned ? sp.z : lp[2];
    const h = e.play(line.sound, { volume: volume * line.volume, language: language || undefined, x, y, z });
    if (!h) { this.notify('drop', line, ticket, 0, 'refused', ''); return 0; }
    this.floorLine = line;
    this.floorHandle = h;
    this.floorTicket = ticket;
    this.floorPriority = priority;
    this.floorStarted = false;
    this.floorEndReason = '';
    return ticket;
  }

  private cut(reason: string): void {
    this.engine.stop(this.floorHandle, this.opts.cutFade);
    // The floor is free at once; the voice fades out on its own.
    this.closeFloor(reason);
  }

  private closeFloor(reason: string): void {
    const line = this.floorLine!;
    if (this.floorStarted) this.notify('end', line, this.floorTicket, this.floorHandle, reason, this.languageOf(this.floorHandle));
    else this.notify('drop', line, this.floorTicket, this.floorHandle, reason, '');
    this.floorLine = null;
    this.floorHandle = 0;
    this.gapUntil = this.engine.clock + this.opts.gap;
  }

  private languageOf(h: number): string {
    const v = this.engine.voice(h);
    return v ? v.language : '';
  }

  private enqueue(line: LineRecord, ticket: number, priority: number, language: string, volume: number, maxWait: number): number {
    if (this.qCount >= this.qLine.length) {
      // Full: drop the lowest-priority, oldest entry if this one outranks it.
      let worst = 0;
      for (let i = 1; i < this.qCount; i++) if (this.qPriority[i] < this.qPriority[worst]) worst = i;
      if (this.qPriority[worst] >= priority) { this.notify('drop', line, ticket, 0, 'full', ''); return 0; }
      this.notify('drop', this.qLine[worst]!, this.qTicket[worst], 0, 'full', '');
      this.removeQueued(worst);
    }
    const i = this.qCount++;
    this.qLine[i] = line; this.qPriority[i] = priority; this.qTicket[i] = ticket;
    this.qAt[i] = this.engine.clock; this.qMaxWait[i] = maxWait; this.qVolume[i] = volume; this.qLanguage[i] = language;
    return ticket;
  }

  private removeQueued(i: number): void {
    for (let k = i + 1; k < this.qCount; k++) {
      this.qLine[k - 1] = this.qLine[k]; this.qPriority[k - 1] = this.qPriority[k]; this.qTicket[k - 1] = this.qTicket[k];
      this.qAt[k - 1] = this.qAt[k]; this.qMaxWait[k - 1] = this.qMaxWait[k]; this.qVolume[k - 1] = this.qVolume[k]; this.qLanguage[k - 1] = this.qLanguage[k];
    }
    this.qCount--;
    this.qLine[this.qCount] = null;
  }

  private onFinish(v: Voice, reason: number): void {
    if (!this.floorLine || v.handle !== this.floorHandle) return;
    this.floorEndReason = REASON_BY_EVENT[reason] ?? 'ended';
  }

  private notify(phase: SubtitlePhase, line: LineRecord, ticket: number, handle: number, reason: string, language: string): void {
    if (!this.onSubtitle) return;
    if (this.pendCount === this.pend.length) this.pend.push({ phase, line, ticket, handle, reason, language, time: 0 });
    const p = this.pend[this.pendCount++];
    p.phase = phase; p.line = line; p.ticket = ticket; p.handle = handle; p.reason = reason; p.language = language;
    p.time = this.engine.now;
  }

  private update(now: number): void {
    const e = this.engine;
    // 1. A line that finished frees the floor (also one whose voice vanished
    //    without a finish notification, so the floor can never stay taken).
    if (this.floorLine && !this.floorEndReason && !e.isValid(this.floorHandle)) this.floorEndReason = 'ended';
    if (this.floorLine && this.floorEndReason) this.closeFloor(this.floorEndReason);
    // 2. The floor is free: expire stale entries, then start the best one.
    if (!this.floorLine && e.unlocked && e.clock >= this.gapUntil && this.qCount > 0) {
      for (let i = this.qCount - 1; i >= 0; i--) {
        if (e.clock - this.qAt[i] > this.qMaxWait[i]) { this.notify('drop', this.qLine[i]!, this.qTicket[i], 0, 'expired', ''); this.removeQueued(i); }
      }
      let best = -1;
      for (let i = 0; i < this.qCount; i++) if (best < 0 || this.qPriority[i] > this.qPriority[best]) best = i;
      if (best >= 0) {
        const line = this.qLine[best]!, t = this.qTicket[best], p = this.qPriority[best], lang = this.qLanguage[best], vol = this.qVolume[best];
        this.removeQueued(best);
        this.start(line, t, p, lang, vol);
      }
    }
    // 3. The line on the floor became audible: subtitle start (same frame as the voice).
    if (this.floorLine) {
      if (!this.floorStarted) {
        const v = e.voice(this.floorHandle);
        if (v && v.state === V_PLAYING && now >= v.startTime) {
          this.floorStarted = true;
          this.notify('start', this.floorLine, this.floorTicket, this.floorHandle, '', v.language);
        }
      }
      // Narrator lines without a position follow the listener.
      if (!this.speakers[this.floorLine.speaker].positioned) {
        const lp = e.listener.position;
        const v = e.voice(this.floorHandle);
        if (v && (v.x !== lp[0] || v.y !== lp[1] || v.z !== lp[2])) e.setPosition(this.floorHandle, lp[0], lp[1], lp[2]);
      }
    }
    this.flush();
  }

  private flush(): void {
    const cb = this.onSubtitle;
    const n = this.pendCount;
    this.pendCount = 0;
    if (!cb) return;
    const ev = this.event;
    for (let i = 0; i < n; i++) {
      const p = this.pend[i];
      const line = p.line;
      const lang = p.language || this.textLanguage(line);
      ev.phase = p.phase; ev.line = line.id; ev.speaker = this.speakers[line.speaker].name;
      ev.language = lang; ev.text = line.text[lang] ?? line.text[this.engine.fallbackLanguages[0] ?? 'en'] ?? '';
      ev.reason = p.reason; ev.ticket = p.ticket; ev.handle = p.handle; ev.time = p.time;
      cb(ev);
    }
  }

  private textLanguage(line: LineRecord): string {
    const e = this.engine;
    if (line.text[e.language] !== undefined) return e.language;
    for (const f of e.fallbackLanguages) if (line.text[f] !== undefined) return f;
    return e.language;
  }
}

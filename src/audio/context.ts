// AudioContext lifecycle.
//
// - Created lazily, on the first load or play. A context created before a user
//   gesture starts suspended (measured in a sandboxed iframe even with
//   allow="autoplay"); Chrome logs nothing for that.
// - Unlock: listeners on the document for the activation-triggering events
//   call resume() synchronously inside the gesture and start a one-frame silent
//   buffer (older iOS Safari only unlocks on a source started in the gesture).
//   resume() may never settle without a gesture, so nothing awaits it: the
//   'statechange' event drives everything.
// - Suspensions ('idle', 'hidden', 'user') are independent. Starting or
//   resuming a sound clears only 'idle'.
// - A suspension the engine did not ask for (iOS interruptions report
//   'interrupted' or 'suspended') re-arms the gesture listeners.
// - OfflineAudioContext: unlocked from the start, never suspended by the engine.

import { EngineError } from '../core/assert.ts';
import type { AudioDocumentLike } from './types.ts';

const GESTURES = ['pointerdown', 'pointerup', 'mousedown', 'touchstart', 'touchend', 'keydown', 'click'] as const;

export type SuspendReason = '' | 'idle' | 'hidden' | 'user';

export interface LifecycleOptions {
  context?: BaseAudioContext;
  createContext?: () => BaseAudioContext;
  document?: AudioDocumentLike | null;
  suspendWhenHidden?: boolean;
}

export class Lifecycle {
  ctx: BaseAudioContext | null = null;
  offline = false;
  unlocked = false;
  disposed = false;
  private user = false;
  private hidden = false;
  private idle = false;
  /** A resume or suspend the engine requested is in flight. */
  private requested: 'resume' | 'suspend' | '' = '';
  private armed = false;
  private readonly doc: AudioDocumentLike | null;
  private readonly options: LifecycleOptions;
  private silent: AudioBuffer | null = null;
  /** Called when the context first runs. */
  onUnlock: () => void = () => {};
  /** Called on every state change. */
  onState: (state: string) => void = () => {};
  /** Called synchronously inside a user gesture (media elements must play() there). */
  onGesture: () => void = () => {};
  /** Called when the page becomes hidden (true) or visible (false). */
  onVisibility: (hidden: boolean) => void = () => {};
  private readonly gesture = (): void => this.handleGesture();
  private readonly stateChange = (): void => this.handleState();
  private readonly visibility = (): void => this.handleVisibility();

  constructor(options: LifecycleOptions) {
    this.options = options;
    this.doc = options.document !== undefined ? options.document : (typeof document !== 'undefined' ? document : null);
    if (options.context) this.adopt(options.context);
  }

  get state(): string {
    return this.ctx ? this.ctx.state : 'none';
  }

  get running(): boolean {
    return this.ctx !== null && this.ctx.state === 'running';
  }

  /** Stats report the strongest reason still in effect. */
  get suspendedBy(): SuspendReason {
    return this.user ? 'user' : this.hidden ? 'hidden' : this.idle ? 'idle' : '';
  }

  /** The context, created on first use. */
  ensure(): BaseAudioContext {
    if (this.disposed) throw new EngineError('audio: disposed');
    if (this.ctx) return this.ctx;
    const make = this.options.createContext ?? defaultContext;
    this.adopt(make());
    return this.ctx!;
  }

  private adopt(ctx: BaseAudioContext): void {
    this.ctx = ctx;
    this.offline = typeof OfflineAudioContext !== 'undefined' ? ctx instanceof OfflineAudioContext : !('close' in ctx);
    ctx.addEventListener('statechange', this.stateChange);
    if (this.offline) {
      this.user = false;
      this.unlocked = true;
      return;
    }
    if (this.doc && this.options.suspendWhenHidden !== false) {
      this.doc.addEventListener('visibilitychange', this.visibility);
      this.hidden = !!this.doc.hidden;
    }
    if (ctx.state === 'running') this.markUnlocked();
    else this.arm();
    if (this.suspendedBy) this.suspend(this.suspendedBy);
  }

  private arm(): void {
    if (this.armed || !this.doc || this.offline) return;
    this.armed = true;
    for (const t of GESTURES) this.doc.addEventListener(t, this.gesture, true);
  }

  private disarm(): void {
    if (!this.armed || !this.doc) return;
    this.armed = false;
    for (const t of GESTURES) this.doc.removeEventListener(t, this.gesture, true);
  }

  private markUnlocked(): void {
    this.disarm();
    if (this.unlocked) return;
    this.unlocked = true;
    this.onUnlock();
  }

  /** Call from a user gesture handler (the engine also listens on its own). */
  handleGesture(): void {
    const ctx = this.ctx;
    if (!ctx || this.offline || this.disposed) return;
    // A hidden page or a game-requested suspend is not undone by a gesture.
    if (this.hidden || this.user) return;
    this.idle = false;
    if (ctx.state !== 'running') {
      this.resumeNow();
      this.kick(ctx as AudioContext);
    } else if (this.requested === 'suspend') this.resumeNow();
    this.onGesture();
  }

  /** Starts a one-frame silent buffer inside the gesture (old iOS unlock). */
  private kick(ctx: AudioContext): void {
    try {
      if (!this.silent) this.silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const s = ctx.createBufferSource();
      s.buffer = this.silent;
      s.connect(ctx.destination);
      s.start(0);
      s.onended = () => s.disconnect();
    } catch { /* best effort */ }
  }

  private resumeNow(): void {
    const ctx = this.ctx as AudioContext | null;
    if (!ctx || this.offline || ctx.state === 'closed') return;
    this.requested = 'resume';
    // Never awaited: without a gesture this may stay pending forever.
    ctx.resume().catch(() => {
      if (this.requested !== 'resume' || this.disposed) return;
      this.requested = '';
      if (ctx.state !== 'closed' && ctx.state !== 'running') this.arm();
    });
  }

  private handleState(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const s = ctx.state as string;
    if (s === 'running') {
      this.requested = '';
      // Another suspension may have arrived while resume() was pending.
      if (this.suspendedBy) this.suspend(this.suspendedBy);
      else this.markUnlocked();
    } else if (s === 'closed') {
      this.disarm();
    } else if (!this.offline) {
      const asked = this.requested === 'suspend' || this.suspendedBy !== '';
      this.requested = '';
      // Not ours (iOS interruption, route change): wait for the next gesture.
      // After an idle suspend a gesture may also be needed (Safari) to resume.
      if (!asked || this.suspendedBy === 'idle') this.arm();
    }
    this.onState(s);
  }

  private handleVisibility(): void {
    const hidden = !!this.doc?.hidden;
    if (hidden) this.suspend('hidden');
    else this.resume('hidden');
    this.onVisibility(hidden);
  }

  /** Remember a game pause even if the context has yet to be created. */
  suspend(reason: Exclude<SuspendReason, ''>): void {
    const ctx = this.ctx as AudioContext | null;
    if (this.offline || this.disposed) return;
    if (reason === 'user') this.user = true;
    else if (reason === 'hidden') this.hidden = true;
    else this.idle = true;
    if (ctx && ctx.state === 'running' && this.requested !== 'suspend') {
      this.requested = 'suspend';
      ctx.suspend().catch(() => { if (this.requested === 'suspend') this.requested = ''; });
    }
  }

  /** Release one reason. A suspend already sent to Web Audio also needs a matching resume. */
  resume(reason: Exclude<SuspendReason, ''> = 'user'): void {
    if (this.offline || this.disposed) return;
    if (reason === 'user') this.user = false;
    else if (reason === 'hidden') { if (!this.hidden) return; this.hidden = false; }
    else { if (!this.idle) return; this.idle = false; }
    if (!this.ctx || this.suspendedBy) return;
    if (this.ctx.state !== 'running' || this.requested === 'suspend') this.resumeNow();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disarm();
    const ctx = this.ctx;
    if (this.doc) this.doc.removeEventListener('visibilitychange', this.visibility);
    if (ctx) {
      ctx.removeEventListener('statechange', this.stateChange);
      if (!this.offline && !this.options.context && 'close' in ctx) (ctx as AudioContext).close().catch(() => {});
    }
  }
}

function defaultContext(): BaseAudioContext {
  const C = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!C) throw new EngineError('audio: Web Audio API is not available');
  return new C({ latencyHint: 'interactive' });
}

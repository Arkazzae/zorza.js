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
// - The context can be suspended by the engine ('idle', 'hidden', 'user') and is
//   resumed by the same reason going away or by a play().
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
  suspendedBy: SuspendReason = '';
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

  /** The context, created on first use. */
  ensure(): BaseAudioContext {
    if (this.ctx) return this.ctx;
    if (this.disposed) throw new EngineError('audio: disposed');
    const make = this.options.createContext ?? defaultContext;
    this.adopt(make());
    return this.ctx!;
  }

  private adopt(ctx: BaseAudioContext): void {
    this.ctx = ctx;
    this.offline = typeof OfflineAudioContext !== 'undefined' ? ctx instanceof OfflineAudioContext : !('close' in ctx);
    ctx.addEventListener('statechange', this.stateChange);
    if (this.offline) {
      this.unlocked = true;
      return;
    }
    if (this.doc && this.options.suspendWhenHidden !== false) this.doc.addEventListener('visibilitychange', this.visibility);
    if (ctx.state === 'running') this.markUnlocked();
    else this.arm();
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
    if (this.suspendedBy === 'hidden' || this.suspendedBy === 'user') return;
    if (ctx.state !== 'running') {
      this.suspendedBy = '';
      this.resumeNow();
      this.kick(ctx as AudioContext);
    }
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
    ctx.resume().catch(() => {});
  }

  private handleState(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const s = ctx.state as string;
    if (s === 'running') {
      this.requested = '';
      this.markUnlocked();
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
    this.onVisibility(hidden);
    if (hidden) this.suspend('hidden');
    else if (this.suspendedBy === 'hidden') this.resume('hidden');
  }

  /** Suspends for a reason; a stronger reason is never replaced by 'idle'. */
  suspend(reason: Exclude<SuspendReason, ''>): void {
    const ctx = this.ctx as AudioContext | null;
    if (!ctx || this.offline || this.disposed) return;
    if (this.suspendedBy !== '' && reason === 'idle') return;
    this.suspendedBy = reason;
    if (ctx.state === 'running') {
      this.requested = 'suspend';
      ctx.suspend().catch(() => {});
    }
  }

  /** Resumes if the context was suspended for `reason` (any reason when omitted). */
  resume(reason?: SuspendReason): void {
    if (!this.ctx || this.offline || this.disposed) return;
    if (reason && this.suspendedBy !== reason) return;
    if (this.suspendedBy === 'hidden' && reason !== 'hidden' && this.doc?.hidden) return;
    this.suspendedBy = '';
    if (this.ctx.state !== 'running') this.resumeNow();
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

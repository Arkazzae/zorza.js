// Preallocated event queue, filled during update() and read by the game
// afterwards:
//
//   audio.update(dt);
//   const ev = audio.events;
//   for (let i = 0; i < ev.length; i++) if (ev.kind[i] === EV_ENDED) onEnded(ev.handle[i]);
//
// The queue is cleared at the start of the next update(). Events raised by
// API calls between updates (a stop() from game code) are kept until then.

export const EV_ENDED = 1;        // a non-looping voice reached its end
export const EV_STOPPED = 2;      // stop() finished (after its fade)
export const EV_STOLEN = 3;       // ended to make room for another voice
export const EV_VIRTUAL = 4;      // gave up its channel (inaudible or outranked)
export const EV_REAL = 5;         // got a channel back
export const EV_REFUSED = 6;      // a play was refused (handle is 0, sound set)
export const EV_EXPIRED = 7;      // a queued play waited too long
export const EV_STALLED = 8;      // a stream is waiting for data
export const EV_ERROR = 9;        // a stream or load failed
export const EV_UNLOCKED = 10;    // the context started running for the first time
export const EV_STATE = 11;       // the context state changed (see stats.contextState)
export const EV_LOOPED = 12;      // reserved

export const EVENT_NAMES: readonly string[] = ['', 'ended', 'stopped', 'stolen', 'virtual', 'real', 'refused', 'expired', 'stalled', 'error', 'unlocked', 'state', 'looped'];

export class AudioEvents {
  readonly capacity: number;
  length = 0;
  /** Events that did not fit since the last clear. */
  dropped = 0;
  readonly kind: Uint8Array;
  readonly handle: Int32Array;
  /** Sound index (audio.soundIndex(name)), or −1. */
  readonly sound: Int32Array;
  /** Context time of the event. */
  readonly time: Float64Array;

  constructor(capacity = 256) {
    this.capacity = capacity;
    this.kind = new Uint8Array(capacity);
    this.handle = new Int32Array(capacity);
    this.sound = new Int32Array(capacity);
    this.time = new Float64Array(capacity);
  }

  push(kind: number, handle: number, sound: number, time: number): void {
    const i = this.length;
    if (i >= this.capacity) { this.dropped++; return; }
    this.kind[i] = kind; this.handle[i] = handle; this.sound[i] = sound; this.time[i] = time;
    this.length = i + 1;
  }

  clear(): void { this.length = 0; this.dropped = 0; }
}

// The raw event queue between DOM listeners and Input.beginFrame().
//
// Listeners only append records here; beginFrame() applies them in arrival
// order, so a press and a release inside one frame are both seen, and the
// recorder can store exactly what was applied. Records are struct-of-arrays
// in typed arrays sized at creation: kind, an integer code (key index or
// pointer id), the event time, and up to PAYLOAD float32 fields. Payloads are
// quantised to float32 on entry, so a replay from a recording (which stores
// float32) reproduces the live run bit for bit.

export const EV_KEY_DOWN = 1;      // code: key index; [repeat, char code point, modifiers, ui-owned]
export const EV_KEY_UP = 2;        // code: key index; [modifiers]
export const EV_PTR_DOWN = 3;      // code: pointerId; pointer payload (below)
export const EV_PTR_MOVE = 4;
export const EV_PTR_UP = 5;
export const EV_PTR_CANCEL = 6;    // code: pointerId
export const EV_PTR_SAMPLE = 7;    // code: pointerId; [x, y, pressure] — an intermediate coalesced sample
export const EV_PTR_LEAVE = 8;     // code: pointerId
export const EV_WHEEL = 9;         // [dx, dy, dz] in CSS px, [ctrl]
export const EV_BLUR = 10;
export const EV_FOCUS = 11;
export const EV_VISIBILITY = 12;   // [visible]
export const EV_LOCK_CHANGE = 13;  // [locked]
export const EV_LOCK_ERROR = 14;   // [LOCK_ERR_*]
export const EV_RESIZE = 15;       // [width, height, devicePixelRatio] (CSS px)
export const EV_CONTEXT_MENU = 16; // [prevented]
export const EV_TEXT_FOCUS = 17;   // [focused] — a text field or other DOM control has keyboard focus
export const EV_RESET = 18;        // silent clear of all state (start of a replay)
export const EV_SYNC_KEY = 19;     // code: key index; [ui-owned] — held key at recording start, no edge
export const EV_SYNC_POINTER = 20; // code: pointerId; pointer payload — live pointer at recording start, no edge
export const EV_KIND_COUNT = 21;

// Pointer payload fields.
export const P_TYPE = 0, P_X = 1, P_Y = 2, P_BUTTONS = 3, P_BUTTON = 4, P_PRESSURE = 5;
export const P_TILT_X = 6, P_TILT_Y = 7, P_TWIST = 8, P_WIDTH = 9, P_HEIGHT = 10, P_PRIMARY = 11;
export const P_MOVE_X = 12, P_MOVE_Y = 13, P_MODIFIERS = 14;
export const POINTER_FIELDS = 15;

// Modifier bits carried by key and pointer events, to repair missed key-ups.
// MOD_KNOWN marks records whose modifier bits are authoritative (all browser
// events); hand-written scripts leave it out and are never reconciled.
export const MOD_SHIFT = 1, MOD_CTRL = 2, MOD_ALT = 4, MOD_META = 8, MOD_KNOWN = 16;

export const LOCK_ERR_NONE = 0;
/** A SecurityError that does not say the document is blocked: e.g. a re-request too soon after the user exited, or Escape during the request. Transient. */
export const LOCK_ERR_SECURITY = 1;
/** The options are not supported (e.g. unadjustedMovement). */
export const LOCK_ERR_NOT_SUPPORTED = 2;
/** Any other failure: wrong document, element not connected, a `pointerlockerror` without detail. */
export const LOCK_ERR_OTHER = 3;
/** The browser has no pointer lock. */
export const LOCK_ERR_UNAVAILABLE = 4;
/**
 * The document may not lock the pointer at all: a sandboxed frame without the
 * allow-pointer-lock permission, or a permissions policy. Permanent for the session.
 */
export const LOCK_ERR_BLOCKED = 5;

export const PAYLOAD = 16;

/** Number of payload fields each kind uses (recordings store only these). */
export const KIND_FIELDS = new Uint8Array(EV_KIND_COUNT);
KIND_FIELDS[EV_KEY_DOWN] = 4;
KIND_FIELDS[EV_KEY_UP] = 1;
KIND_FIELDS[EV_PTR_DOWN] = POINTER_FIELDS;
KIND_FIELDS[EV_PTR_MOVE] = POINTER_FIELDS;
KIND_FIELDS[EV_PTR_UP] = POINTER_FIELDS;
KIND_FIELDS[EV_PTR_SAMPLE] = 3;
KIND_FIELDS[EV_WHEEL] = 4;
KIND_FIELDS[EV_VISIBILITY] = 1;
KIND_FIELDS[EV_LOCK_CHANGE] = 1;
KIND_FIELDS[EV_LOCK_ERROR] = 1;
KIND_FIELDS[EV_RESIZE] = 3;
KIND_FIELDS[EV_CONTEXT_MENU] = 1;
KIND_FIELDS[EV_TEXT_FOCUS] = 1;
KIND_FIELDS[EV_SYNC_KEY] = 1;
KIND_FIELDS[EV_SYNC_POINTER] = POINTER_FIELDS;

export interface EventQueue {
  readonly capacity: number;
  count: number;
  readonly kind: Uint8Array;
  readonly code: Int32Array;
  readonly time: Float64Array;
  /** capacity × PAYLOAD floats. */
  readonly data: Float32Array;
  /** Records refused because the queue was full (moves are merged first, then samples dropped). */
  dropped: number;
  /** Intermediate samples refused to keep room for discrete events. */
  droppedSamples: number;
  highWater: number;
  /** Scratch payload that listeners fill before push(). */
  readonly scratch: Float32Array;
}

/** Slots kept free for discrete events (keys, buttons, focus) once moves start filling the queue. */
const RESERVE = 64;

export function createQueue(capacity: number): EventQueue {
  const cap = Math.max(RESERVE * 2, capacity | 0);
  return {
    capacity: cap, count: 0,
    kind: new Uint8Array(cap), code: new Int32Array(cap), time: new Float64Array(cap),
    data: new Float32Array(cap * PAYLOAD),
    dropped: 0, droppedSamples: 0, highWater: 0,
    scratch: new Float32Array(PAYLOAD),
  };
}

/**
 * Appends a record with the first `fields` values of q.scratch. Returns false when it
 * was dropped. Continuous records (samples, moves) give way before discrete ones: past
 * capacity − RESERVE a sample is dropped and a move of the same pointer is merged into
 * the previous move (summing movement), so presses and releases always fit.
 */
export function push(q: EventQueue, kind: number, code: number, time: number, fields: number): boolean {
  const n = q.count;
  const continuous = kind === EV_PTR_SAMPLE || kind === EV_PTR_MOVE;
  if (continuous && n >= q.capacity - RESERVE) {
    if (kind === EV_PTR_SAMPLE) { q.droppedSamples++; return false; }
    // Merge into the latest move of this pointer when it is the last record.
    if (n > 0 && q.kind[n - 1] === EV_PTR_MOVE && q.code[n - 1] === code) {
      const o = (n - 1) * PAYLOAD, s = q.scratch;
      const mx = q.data[o + P_MOVE_X] + s[P_MOVE_X], my = q.data[o + P_MOVE_Y] + s[P_MOVE_Y];
      for (let i = 0; i < fields; i++) q.data[o + i] = s[i];
      q.data[o + P_MOVE_X] = mx; q.data[o + P_MOVE_Y] = my;
      q.time[n - 1] = time;
      q.droppedSamples++;
      return true;
    }
  }
  if (n >= q.capacity) { q.dropped++; return false; }
  q.kind[n] = kind; q.code[n] = code; q.time[n] = time;
  const o = n * PAYLOAD, s = q.scratch;
  for (let i = 0; i < fields; i++) q.data[o + i] = s[i];
  for (let i = fields; i < PAYLOAD; i++) q.data[o + i] = 0;
  q.count = n + 1;
  if (q.count > q.highWater) q.highWater = q.count;
  return true;
}

/** Clears the scratch payload (listeners then set only the fields they use). */
export function clearScratch(q: EventQueue): Float32Array {
  q.scratch.fill(0);
  return q.scratch;
}

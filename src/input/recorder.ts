// Recording and replay of input, frame by frame.
//
// A recording stores what Input.beginFrame() applied: the frame time, the raw
// event records (queue.ts) and gamepad values that changed. A mid-run recording
// also needs the history behind action transitions at its starting point.
//
// Layout (little-endian):
//   header   'INR1'  u32 version  u32 blocks  u32 reserved
//   block    u8 tag (1 = prelude, 2 = frame)  f64 now  u16 events  u8 pads  u32 hash (v2 prelude: history byte count)
//   event    u8 kind  i32 code  f64 time  f32 × KIND_FIELDS[kind]
//   pad      u8 slot  u8 flags (1 connected, 2 standard, 4 sync)  u8 axes  u8 buttons
//            f32 × axes  f32 × buttons  u32 raw pressed bits  u32 held bits (sync only, else 0)
//   history  v2 prelude only, after pads: one u32 byte count and the values of each state array in order

import { EngineError } from '../core/assert.ts';
import {
  MAX_PADS, PAD_AXIS_SLOTS, PAD_BUTTON_SLOTS, POINTER_MOUSE, POINTER_PEN, POINTER_TOUCH, buttonsToMask, keyIndexOrRegister,
} from './codes.ts';
import type { PadState } from './gamepad.ts';
import type { InputProcessor, LockErrorName } from './input.ts';
import {
  EV_BLUR, EV_CONTEXT_MENU, EV_FOCUS, EV_KEY_DOWN, EV_KEY_UP, EV_KIND_COUNT, EV_LOCK_CHANGE, EV_LOCK_ERROR, EV_PTR_CANCEL,
  EV_PTR_DOWN, EV_PTR_LEAVE, EV_PTR_MOVE, EV_PTR_SAMPLE, EV_PTR_UP, EV_RESIZE, EV_TEXT_FOCUS, EV_VISIBILITY, EV_WHEEL,
  KIND_FIELDS, LOCK_ERR_BLOCKED, LOCK_ERR_NOT_SUPPORTED, LOCK_ERR_OTHER, LOCK_ERR_SECURITY, LOCK_ERR_UNAVAILABLE, P_BUTTON, P_BUTTONS, P_MOVE_X, P_MOVE_Y, P_PRESSURE, P_PRIMARY, P_TYPE, P_X, P_Y, PAYLOAD, POINTER_FIELDS,
  push, type EventQueue,
} from './queue.ts';

const MAGIC = 0x3152_4e49; // 'INR1'
const VERSION = 2;
const HEADER = 16;
export const TAG_PRELUDE = 1;
export const TAG_FRAME = 2;
const PAD_CONNECTED = 1, PAD_STANDARD = 2, PAD_SYNC = 4;

type Field = Uint8Array | Float32Array | Float64Array;
/** Internal hooks keep the recorder independent of the action module. Arrays change on rebind and map growth. */
export const actionHistory = new WeakMap<InputProcessor, {
  fields(): Field[];
  hashViews: Uint8Array[];
}>();

/** Snapshot at the boundary between two frames. No action history goes into individual frames. */
export function historyFields(processors: readonly InputProcessor[], pending?: Uint8Array): Field[] {
  const fields: Field[] = pending ? [pending] : [];
  for (const processor of processors) {
    const history = actionHistory.get(processor);
    if (history) fields.push(...history.fields());
  }
  return fields;
}

export function writeHistory(r: Recorder, fields: Field[]): number {
  if (r.full) return 0;
  const size = fields.reduce((n, field) => n + 4 + field.byteLength, 0);
  if (r.length + size > r.capacity) { r.full = true; return 0; }
  const v = r.view;
  for (const field of fields) {
    v.setUint32(r.length, field.byteLength, true);
    r.length += 4;
    for (const value of field) {
      if (field instanceof Uint8Array) v.setUint8(r.length, value);
      else if (field instanceof Float32Array) v.setFloat32(r.length, value, true);
      else v.setFloat64(r.length, value, true);
      r.length += field.BYTES_PER_ELEMENT;
    }
  }
  return size;
}

function restoreHistory(v: DataView, offset: number, size: number, fields: Field[]): void {
  // A replay can inspect a recording without the original action maps. Apply only a matching layout.
  const end = offset + size;
  let o = offset;
  for (const field of fields) {
    if (o + 4 > end || v.getUint32(o, true) !== field.byteLength) return;
    o += 4 + field.byteLength;
  }
  if (o !== end) return;
  o = offset;
  for (const field of fields) {
    o += 4;
    for (let i = 0; i < field.length; i++) {
      field[i] = field instanceof Uint8Array ? v.getUint8(o) :
        field instanceof Float32Array ? v.getFloat32(o, true) : v.getFloat64(o, true);
      o += field.BYTES_PER_ELEMENT;
    }
  }
}

export interface Recorder {
  readonly buffer: ArrayBuffer;
  readonly view: DataView;
  readonly capacity: number;
  /** Bytes written. */
  length: number;
  /** Frames (blocks) written, preludes included. */
  blocks: number;
  /** Ran out of space: the rest of the run was not recorded. */
  full: boolean;
  /** Offsets patched when a block ends. */
  blockStart: number;
  blockEvents: number;
  blockPads: number;
}

export function createRecorder(capacityBytes = 4 << 20): Recorder {
  const buffer = new ArrayBuffer(Math.max(64, capacityBytes));
  const r: Recorder = {
    buffer, view: new DataView(buffer), capacity: buffer.byteLength,
    length: 0, blocks: 0, full: false, blockStart: -1, blockEvents: 0, blockPads: 0,
  };
  clearRecorder(r);
  return r;
}

export function clearRecorder(r: Recorder): void {
  const v = r.view;
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, VERSION, true);
  v.setUint32(8, 0, true);
  v.setUint32(12, 0, true);
  r.length = HEADER; r.blocks = 0; r.full = false; r.blockStart = -1;
}

const BLOCK_HEADER = 1 + 8 + 2 + 1 + 4;
const EVENT_HEADER = 1 + 4 + 8;

export function beginBlock(r: Recorder, tag: number, now: number): void {
  if (r.full) return;
  if (r.length + BLOCK_HEADER > r.capacity) { r.full = true; return; }
  const v = r.view, o = r.length;
  v.setUint8(o, tag);
  v.setFloat64(o + 1, now, true);
  v.setUint16(o + 9, 0, true);
  v.setUint8(o + 11, 0);
  v.setUint32(o + 12, 0, true);
  r.blockStart = o; r.blockEvents = 0; r.blockPads = 0;
  r.length = o + BLOCK_HEADER;
}

export function writeEvent(r: Recorder, kind: number, code: number, time: number, data: Float32Array, offset: number): void {
  if (r.full || r.blockStart < 0) return;
  const n = KIND_FIELDS[kind];
  const size = EVENT_HEADER + 4 * n;
  if (r.length + size > r.capacity || r.blockEvents >= 0xffff) { r.full = true; return; }
  const v = r.view;
  let o = r.length;
  v.setUint8(o, kind); v.setInt32(o + 1, code, true); v.setFloat64(o + 5, time, true);
  o += EVENT_HEADER;
  for (let i = 0; i < n; i++) { v.setFloat32(o, data[offset + i], true); o += 4; }
  r.length = o;
  r.blockEvents++;
}

/** Writes pad `i` from the raw arrays; `sync` also stores the processed held bits. */
export function writePad(r: Recorder, pads: PadState, i: number, sync: boolean): void {
  if (r.full || r.blockStart < 0) return;
  const na = pads.rawConnected[i] ? pads.rawAxisCount[i] : 0;
  const nb = pads.rawConnected[i] ? pads.rawButtonCount[i] : 0;
  const size = 4 + 4 * (na + nb) + 8;
  if (r.length + size > r.capacity) { r.full = true; return; }
  const v = r.view;
  let o = r.length;
  const flags = (pads.rawConnected[i] ? PAD_CONNECTED : 0) | (pads.rawStandard[i] ? PAD_STANDARD : 0) | (sync ? PAD_SYNC : 0);
  v.setUint8(o, i); v.setUint8(o + 1, flags); v.setUint8(o + 2, na); v.setUint8(o + 3, nb);
  o += 4;
  for (let a = 0; a < na; a++) { v.setFloat32(o, pads.rawAxes[i * PAD_AXIS_SLOTS + a], true); o += 4; }
  for (let b = 0; b < nb; b++) { v.setFloat32(o, pads.rawButtons[i * PAD_BUTTON_SLOTS + b], true); o += 4; }
  v.setUint32(o, pads.rawPressed[i], true);
  v.setUint32(o + 4, sync ? pads.held[i] : 0, true);
  r.length = o + 8;
  r.blockPads++;
}

export function endBlock(r: Recorder, hash: number): void {
  if (r.blockStart < 0) return;
  if (!r.full) {
    const v = r.view, o = r.blockStart;
    v.setUint16(o + 9, r.blockEvents, true);
    v.setUint8(o + 11, r.blockPads);
    v.setUint32(o + 12, hash >>> 0, true);
    r.blocks++;
    v.setUint32(8, r.blocks, true);
  }
  r.blockStart = -1;
}

/** The recorded bytes (a view, no copy). Copy with .slice() to keep them past the next recording. */
export function recordingBytes(r: Recorder): Uint8Array {
  return new Uint8Array(r.buffer, 0, r.length);
}

// ---------------------------------------------------------------- reading

export interface Replayer {
  readonly bytes: Uint8Array;
  readonly version: number;
  readonly view: DataView;
  readonly blocks: number;
  offset: number;
  /** Blocks consumed. */
  index: number;
  /** Values of the last block read. */
  tag: number;
  now: number;
  hash: number;
  done: boolean;
}

export function createReplayer(bytes: Uint8Array): Replayer {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < HEADER || view.getUint32(0, true) !== MAGIC) throw new EngineError('input recording: bad magic');
  const version = view.getUint32(4, true);
  if (version !== 1 && version !== VERSION) throw new EngineError('input recording: unsupported version');
  const blocks = view.getUint32(8, true);
  return { bytes, view, version, blocks, offset: HEADER, index: 0, tag: 0, now: 0, hash: 0, done: blocks === 0 };
}

export function rewindReplayer(p: Replayer): void {
  p.offset = HEADER; p.index = 0; p.done = p.blocks === 0;
}

/** Tag of the next block without consuming it, or 0 at the end. */
export function peekTag(p: Replayer): number {
  return p.done || p.offset >= p.bytes.byteLength ? 0 : p.view.getUint8(p.offset);
}

/**
 * Reads the next block: pushes its events into `q` (after the caller cleared it) and
 * writes its pad records into the raw arrays of `pads` (raw dirty flags are set; sync
 * records also set processed held bits). Returns false at the end.
 */
export function readBlock(p: Replayer, q: EventQueue, pads: PadState, history?: Field[]): boolean {
  if (p.done) return false;
  const v = p.view;
  let o = p.offset;
  if (o + BLOCK_HEADER > p.bytes.byteLength) { p.done = true; return false; }
  p.tag = v.getUint8(o);
  p.now = v.getFloat64(o + 1, true);
  const events = v.getUint16(o + 9, true);
  const padCount = v.getUint8(o + 11);
  p.hash = v.getUint32(o + 12, true);
  o += BLOCK_HEADER;
  const s = q.scratch;
  for (let e = 0; e < events; e++) {
    const kind = v.getUint8(o), code = v.getInt32(o + 1, true), time = v.getFloat64(o + 5, true);
    o += EVENT_HEADER;
    const n = kind < EV_KIND_COUNT ? KIND_FIELDS[kind] : 0;
    for (let i = 0; i < n; i++) { s[i] = v.getFloat32(o, true); o += 4; }
    for (let i = n; i < PAYLOAD; i++) s[i] = 0;
    push(q, kind, code, time, n);
  }
  for (let k = 0; k < padCount; k++) {
    const i = v.getUint8(o), flags = v.getUint8(o + 1), na = v.getUint8(o + 2), nb = v.getUint8(o + 3);
    o += 4;
    const ok = i < MAX_PADS;
    if (ok) {
      pads.rawConnected[i] = flags & PAD_CONNECTED ? 1 : 0;
      pads.rawStandard[i] = flags & PAD_STANDARD ? 1 : 0;
      pads.rawAxisCount[i] = na; pads.rawButtonCount[i] = nb;
    }
    for (let a = 0; a < na; a++) { const x = v.getFloat32(o, true); o += 4; if (ok && a < PAD_AXIS_SLOTS) pads.rawAxes[i * PAD_AXIS_SLOTS + a] = x; }
    for (let b = 0; b < nb; b++) { const x = v.getFloat32(o, true); o += 4; if (ok && b < PAD_BUTTON_SLOTS) pads.rawButtons[i * PAD_BUTTON_SLOTS + b] = x; }
    const pressed = v.getUint32(o, true), held = v.getUint32(o + 4, true);
    o += 8;
    if (ok) {
      pads.rawPressed[i] = pressed;
      pads.rawDirty[i] = 1;
      if (flags & PAD_SYNC) {
        pads.connected[i] = pads.rawConnected[i]; pads.standard[i] = pads.rawStandard[i]; pads.held[i] = held;
        if (pads.rawConnected[i]) pads.known = true;
      }
    }
  }
  if (p.tag === TAG_PRELUDE && p.version >= 2 && p.hash) {
    if (o + p.hash > v.byteLength) throw new EngineError('input recording: truncated history');
    if (history) restoreHistory(v, o, p.hash, history);
    o += p.hash;
    p.hash = 0;
  }
  p.offset = o;
  p.index++;
  if (p.index >= p.blocks) p.done = true;
  return true;
}

// ---------------------------------------------------------------- scripts

/**
 * Builds recordings by hand, for tests, benchmarks and self-driving pages. Each
 * frame() starts a new frame; the event helpers add to it. Allocates freely: use
 * it at load time. Times default to the frame time.
 */
export class InputScript {
  readonly rec: Recorder;
  readonly scratch = new Float32Array(PAYLOAD);
  now = 0;
  private open = false;

  constructor(capacityBytes = 1 << 20) {
    this.rec = createRecorder(capacityBytes);
  }

  /** Starts the next frame at `now` ms. */
  frame(now: number): this {
    this.close();
    this.now = now;
    beginBlock(this.rec, TAG_FRAME, now);
    this.open = true;
    return this;
  }

  /** Frames at a fixed interval with nothing new in them. */
  idle(frames: number, stepMs = 1000 / 60): this {
    for (let i = 0; i < frames; i++) this.frame(this.now + stepMs);
    return this;
  }

  event(kind: number, code: number, fields: ArrayLike<number> = [], time = this.now): this {
    if (!this.open) this.frame(this.now);
    const s = this.scratch;
    s.fill(0);
    for (let i = 0; i < fields.length; i++) s[i] = fields[i];
    writeEvent(this.rec, kind, code, time, s, 0);
    return this;
  }

  keyDown(code: string, options: { char?: string; repeat?: boolean; mods?: number; ui?: boolean; time?: number } = {}): this {
    const ch = options.char ? options.char.codePointAt(0) ?? 0 : 0;
    return this.event(EV_KEY_DOWN, keyIndexOrRegister(code), [options.repeat ? 1 : 0, ch, options.mods ?? 0, options.ui ? 1 : 0], options.time);
  }

  keyUp(code: string, options: { mods?: number; time?: number } = {}): this {
    return this.event(EV_KEY_UP, keyIndexOrRegister(code), [options.mods ?? 0], options.time);
  }

  /** Press and release inside the current frame. */
  keyTap(code: string): this {
    return this.keyDown(code).keyUp(code);
  }

  private pointer(kind: number, id: number, x: number, y: number, o: PointerScriptOptions): this {
    const f = new Array<number>(POINTER_FIELDS).fill(0);
    const type = o.type === 'touch' ? POINTER_TOUCH : o.type === 'pen' ? POINTER_PEN : POINTER_MOUSE;
    f[P_TYPE] = type; f[P_X] = x; f[P_Y] = y;
    f[P_BUTTONS] = buttonsToMask(o.buttons ?? 0); f[P_BUTTON] = o.button ?? 0;
    f[P_PRESSURE] = o.pressure ?? ((o.buttons ?? 0) !== 0 ? 0.5 : 0);
    f[P_PRIMARY] = o.primary === false ? 0 : 1;
    f[P_MOVE_X] = o.movementX ?? 0; f[P_MOVE_Y] = o.movementY ?? 0;
    return this.event(kind, id, f, o.time);
  }

  /** `buttons` is MouseEvent.buttons (bit 1 right, bit 2 middle). */
  pointerDown(id: number, x: number, y: number, o: PointerScriptOptions = {}): this {
    return this.pointer(EV_PTR_DOWN, id, x, y, { buttons: 1, ...o });
  }
  pointerMove(id: number, x: number, y: number, o: PointerScriptOptions = {}): this {
    return this.pointer(EV_PTR_MOVE, id, x, y, o);
  }
  pointerUp(id: number, x: number, y: number, o: PointerScriptOptions = {}): this {
    return this.pointer(EV_PTR_UP, id, x, y, { buttons: 0, ...o });
  }
  pointerSample(id: number, x: number, y: number, pressure = 0.5, time = this.now): this {
    return this.event(EV_PTR_SAMPLE, id, [x, y, pressure], time);
  }
  pointerCancel(id: number): this { return this.event(EV_PTR_CANCEL, id); }
  pointerLeave(id: number): this { return this.event(EV_PTR_LEAVE, id); }
  /** CSS px, WheelEvent signs (+y scrolls down). */
  wheel(dx: number, dy: number, ctrl = false): this { return this.event(EV_WHEEL, 0, [dx, dy, 0, ctrl ? 1 : 0]); }
  blur(): this { return this.event(EV_BLUR, 0); }
  focus(): this { return this.event(EV_FOCUS, 0); }
  visibility(visible: boolean): this { return this.event(EV_VISIBILITY, 0, [visible ? 1 : 0]); }
  lockChange(locked: boolean): this { return this.event(EV_LOCK_CHANGE, 0, [locked ? 1 : 0]); }
  lockError(reason: Exclude<LockErrorName, ''>): this {
    const code = reason === 'security' ? LOCK_ERR_SECURITY : reason === 'not-supported' ? LOCK_ERR_NOT_SUPPORTED : reason === 'unavailable'
      ? LOCK_ERR_UNAVAILABLE : reason === 'blocked' ? LOCK_ERR_BLOCKED : LOCK_ERR_OTHER;
    return this.event(EV_LOCK_ERROR, 0, [code]);
  }
  resize(width: number, height: number, dpr = 1): this { return this.event(EV_RESIZE, 0, [width, height, dpr]); }
  contextMenu(prevented = true): this { return this.event(EV_CONTEXT_MENU, 0, [prevented ? 1 : 0]); }
  textFocus(focused: boolean): this { return this.event(EV_TEXT_FOCUS, 0, [focused ? 1 : 0]); }

  /** Pad state for this frame; buttons are values 0..1 (pressed when ≥ 0.5). */
  pad(slot: number, axes: ArrayLike<number>, buttons: ArrayLike<number>, connected = true, standard = true): this {
    if (!this.open) this.frame(this.now);
    const p = scriptPads;
    p.rawConnected[slot] = connected ? 1 : 0;
    p.rawStandard[slot] = standard ? 1 : 0;
    p.rawAxisCount[slot] = Math.min(axes.length, PAD_AXIS_SLOTS);
    p.rawButtonCount[slot] = Math.min(buttons.length, PAD_BUTTON_SLOTS);
    let bits = 0;
    for (let a = 0; a < p.rawAxisCount[slot]; a++) p.rawAxes[slot * PAD_AXIS_SLOTS + a] = axes[a];
    for (let b = 0; b < p.rawButtonCount[slot]; b++) { p.rawButtons[slot * PAD_BUTTON_SLOTS + b] = buttons[b]; if (buttons[b] >= 0.5) bits |= 1 << b; }
    p.rawPressed[slot] = bits >>> 0;
    writePad(this.rec, p, slot, false);
    return this;
  }

  /** Closes the last frame and returns a copy of the bytes. */
  finish(): Uint8Array {
    this.close();
    return recordingBytes(this.rec).slice();
  }

  private close(): void {
    if (this.open) { endBlock(this.rec, 0); this.open = false; }
  }
}

export interface PointerScriptOptions {
  type?: 'mouse' | 'pen' | 'touch';
  buttons?: number;
  button?: number;
  pressure?: number;
  primary?: boolean;
  movementX?: number;
  movementY?: number;
  time?: number;
}

// Scratch pad arrays for InputScript.pad (writePad reads raw arrays from a PadState).
const scriptPads = {
  rawConnected: new Uint8Array(MAX_PADS), rawStandard: new Uint8Array(MAX_PADS),
  rawAxisCount: new Uint8Array(MAX_PADS), rawButtonCount: new Uint8Array(MAX_PADS),
  rawAxes: new Float32Array(MAX_PADS * PAD_AXIS_SLOTS), rawButtons: new Float32Array(MAX_PADS * PAD_BUTTON_SLOTS),
  rawPressed: new Uint32Array(MAX_PADS), held: new Uint32Array(MAX_PADS),
} as unknown as PadState;


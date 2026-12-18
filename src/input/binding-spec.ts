// Binding specs: the text form of bindings, used to declare defaults, to
// rebind at run time and to save bindings as small JSON. Parsed at load and
// rebind time only; the frame loop sees control ids.
//
//   KeyW  Space  ShiftLeft  Shift            keys by KeyboardEvent.code; Shift/Control/Alt/Meta = either side
//   MouseLeft MouseMiddle MouseRight MouseBack MouseForward   (also Mouse0..Mouse4)
//   Pointer                                  primary pointer contact (left button, pen tip, touch)
//   WheelUp WheelDown WheelLeft WheelRight   one pulse per frame with wheel motion, value = notches
//   WheelX WheelY                            signed notches (+right, +up)
//   MouseX MouseY MouseDelta                 movement in CSS px this frame (+right, +up); MouseDelta is 2D
//   PadA PadB PadX PadY PadLB PadRB PadLT PadRT PadSelect PadStart PadLS PadRS PadUp PadDown PadLeft PadRight PadHome PadTouchpad
//   PadLX PadLY PadRX PadRY                  axes (+right, +up); add + or − for one half, e.g. PadLY+
//   PadLStick PadRStick                      2D sticks
//   PadButton12  PadAxis5                    raw indices for non-standard pads
//   …@1                                      a specific pad (0–3); default is any pad
//   Touch:name  Touch:name.x  Touch:name.y   a touch control (touch-controls.ts) or another named control
//   Control+KeyS  PadLB+PadA                 modifiers: every control before the last must be held
//   2d(KeyW,KeyS,KeyA,KeyD)                  composite 2D axis from up, down, left, right
//   1d(KeyQ,KeyE)                            composite 1D axis from negative, positive
//   None                                     an unbound composite part

import { EngineError } from '../core/assert.ts';
import {
  CTRL_MOUSE_BASE, CTRL_MOUSE_X, CTRL_MOUSE_Y, CTRL_POINTER, CTRL_WHEEL_DOWN, CTRL_WHEEL_LEFT, CTRL_WHEEL_RIGHT, CTRL_WHEEL_UP,
  CTRL_WHEEL_X, CTRL_WHEEL_Y, MAX_PADS, PAD_AXIS_NAMES, PAD_AXIS_SLOTS, PAD_BUTTON_NAMES, PAD_BUTTON_SLOTS, keyIndex, keyName,
  padAxisControl, padButtonControl,
} from './codes.ts';

/** How a part reads its control(s). */
export const READ_SCALAR = 1;
export const READ_VECTOR = 2;
export const READ_HALF_POS = 3;
export const READ_HALF_NEG = 4;

export interface ControlRef {
  /** Canonical name, as written back when saving. */
  name: string;
  ctrl: number;
  /** Second control of a 2D source (READ_VECTOR), else −1. */
  ctrl2: number;
  read: number;
  /** A touch or other named control that was not defined yet; resolved again when controls change. */
  pending?: string;
}

export interface ParsedBinding {
  spec: string;
  composite: 0 | 1 | 2;   // 0 single, 1 = 1d(neg,pos), 2 = 2d(up,down,left,right)
  dims: 1 | 2;
  parts: ControlRef[];
  mods: ControlRef[];
}

const MOUSE_NAMES = ['MouseLeft', 'MouseMiddle', 'MouseRight', 'MouseBack', 'MouseForward'];
const KEY_ALIASES: Record<string, string> = { Ctrl: 'Control', Cmd: 'Meta', Command: 'Meta', Option: 'Alt', Win: 'Meta', Esc: 'Escape' };

export type NamedResolver = (name: string) => number;

function padSuffix(name: string): { base: string; pad: number; suffix: string } | null {
  const at = name.lastIndexOf('@');
  if (at < 0) return { base: name, pad: -1, suffix: '' };
  if (!/^\d+$/.test(name.slice(at + 1))) return null;
  const pad = Number(name.slice(at + 1));
  if (!Number.isInteger(pad) || pad < 0 || pad >= MAX_PADS) return null;
  return { base: name.slice(0, at), pad, suffix: name.slice(at) };
}

/** Parses one control name. Returns null for an unknown name. */
export function parseControl(raw: string, resolve: NamedResolver | null): ControlRef | null {
  let name = raw.trim();
  if (name === 'None') return { name, ctrl: -1, ctrl2: -1, read: READ_SCALAR };
  if (KEY_ALIASES[name]) name = KEY_ALIASES[name];
  const key = keyIndex(name);
  if (key > 0) return { name: keyName(key), ctrl: key, ctrl2: -1, read: READ_SCALAR };
  const mi = MOUSE_NAMES.indexOf(name);
  if (mi >= 0) return { name, ctrl: CTRL_MOUSE_BASE + mi, ctrl2: -1, read: READ_SCALAR };
  const mn = /^Mouse([0-4])$/.exec(name);
  if (mn) return { name: MOUSE_NAMES[Number(mn[1])], ctrl: CTRL_MOUSE_BASE + Number(mn[1]), ctrl2: -1, read: READ_SCALAR };
  switch (name) {
    case 'Pointer': return { name, ctrl: CTRL_POINTER, ctrl2: -1, read: READ_SCALAR };
    case 'WheelUp': return { name, ctrl: CTRL_WHEEL_UP, ctrl2: -1, read: READ_SCALAR };
    case 'WheelDown': return { name, ctrl: CTRL_WHEEL_DOWN, ctrl2: -1, read: READ_SCALAR };
    case 'WheelLeft': return { name, ctrl: CTRL_WHEEL_LEFT, ctrl2: -1, read: READ_SCALAR };
    case 'WheelRight': return { name, ctrl: CTRL_WHEEL_RIGHT, ctrl2: -1, read: READ_SCALAR };
    case 'WheelX': return { name, ctrl: CTRL_WHEEL_X, ctrl2: -1, read: READ_SCALAR };
    case 'WheelY': return { name, ctrl: CTRL_WHEEL_Y, ctrl2: -1, read: READ_SCALAR };
    case 'MouseX': return { name, ctrl: CTRL_MOUSE_X, ctrl2: -1, read: READ_SCALAR };
    case 'MouseY': return { name, ctrl: CTRL_MOUSE_Y, ctrl2: -1, read: READ_SCALAR };
    case 'MouseDelta': return { name, ctrl: CTRL_MOUSE_X, ctrl2: CTRL_MOUSE_Y, read: READ_VECTOR };
  }
  if (name.startsWith('Pad')) {
    const ps = padSuffix(name);
    if (!ps) return null;
    let base = ps.base.slice(3);
    let half = 0;
    if (base.endsWith('+')) { half = 1; base = base.slice(0, -1); } else if (base.endsWith('-') || base.endsWith('−')) { half = -1; base = base.slice(0, -1); }
    const halfText = half > 0 ? '+' : half < 0 ? '-' : '';
    const read = half > 0 ? READ_HALF_POS : half < 0 ? READ_HALF_NEG : READ_SCALAR;
    const bi = (PAD_BUTTON_NAMES as readonly string[]).indexOf(base);
    if (bi >= 0 && !half) return { name: `Pad${base}${ps.suffix}`, ctrl: padButtonControl(ps.pad, bi), ctrl2: -1, read };
    const axisIndex = (PAD_AXIS_NAMES as readonly string[]).indexOf(base);
    if (axisIndex >= 0) return { name: `Pad${base}${halfText}${ps.suffix}`, ctrl: padAxisControl(ps.pad, axisIndex), ctrl2: -1, read };
    if (base === 'LStick' || base === 'RStick') {
      if (half) return null;
      const a = base === 'LStick' ? 0 : 2;
      return { name: `Pad${base}${ps.suffix}`, ctrl: padAxisControl(ps.pad, a), ctrl2: padAxisControl(ps.pad, a + 1), read: READ_VECTOR };
    }
    const rb = /^Button(\d+)$/.exec(base);
    if (rb && !half && Number(rb[1]) < PAD_BUTTON_SLOTS) return { name: `PadButton${rb[1]}${ps.suffix}`, ctrl: padButtonControl(ps.pad, Number(rb[1])), ctrl2: -1, read };
    const ra = /^Axis(\d+)$/.exec(base);
    if (ra && Number(ra[1]) < PAD_AXIS_SLOTS) return { name: `PadAxis${ra[1]}${halfText}${ps.suffix}`, ctrl: padAxisControl(ps.pad, Number(ra[1])), ctrl2: -1, read };
    return null;
  }
  if (name.startsWith('Touch:')) {
    let rest = name.slice(6);
    let comp = -1;
    if (rest.endsWith('.x')) { comp = 0; rest = rest.slice(0, -2); } else if (rest.endsWith('.y')) { comp = 1; rest = rest.slice(0, -2); }
    if (!rest) return null;
    const id = resolve ? resolve(rest) : -1;
    const ref: ControlRef = comp >= 0
      ? { name, ctrl: id < 0 ? -1 : id + comp, ctrl2: -1, read: READ_SCALAR }
      : { name, ctrl: id, ctrl2: -1, read: READ_SCALAR };
    if (id < 0) ref.pending = rest;
    return ref;
  }
  return null;
}

/** Touch controls report whether they are 2D (sticks) through this hook. */
export type DimsResolver = (name: string) => number;

function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    // The sign in PadLY+@0 belongs to the axis, even inside a chord.
    else if (c === '+' && s[i + 1] === '@') continue;
    else if (c === sep && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}

/** Parses a binding spec. Throws with a readable message on errors. */
export function parseBinding(specText: string, resolve: NamedResolver | null, dimsOf: DimsResolver | null): ParsedBinding {
  const text = specText.trim();
  const comp = /^([12])d\((.*)\)$/i.exec(text);
  if (comp) {
    const n = comp[1] === '2' ? 4 : 2;
    const names = splitTop(comp[2], ',').map(s => s.trim());
    if (names.length !== n) throw new EngineError(`binding '${specText}': ${comp[1]}d() takes ${n} controls`);
    const parts = names.map(nm => {
      const ref = parseControl(nm, resolve);
      if (!ref) throw new EngineError(`binding '${specText}': unknown control '${nm}'`);
      if (ref.read === READ_VECTOR) throw new EngineError(`binding '${specText}': '${nm}' is 2D and cannot be a composite part`);
      return ref;
    });
    return { spec: `${comp[1]}d(${parts.map(p => p.name).join(',')})`, composite: n === 4 ? 2 : 1, dims: n === 4 ? 2 : 1, parts, mods: [] };
  }
  const names = splitTop(text, '+').map(s => s.trim());
  // "PadLY+" splits into ["PadLY", ""]: re-join a trailing empty piece as a half-axis sign.
  if (names.length >= 2 && names[names.length - 1] === '') { names.pop(); names[names.length - 1] += '+'; }
  if (names.some(n => n === '')) throw new EngineError(`binding '${specText}': empty control name`);
  const refs = names.map(nm => {
    const ref = parseControl(nm, resolve);
    if (!ref) throw new EngineError(`binding '${specText}': unknown control '${nm}'`);
    return ref;
  });
  const main = refs[refs.length - 1];
  const mods = refs.slice(0, -1);
  for (const m of mods) if (m.read === READ_VECTOR) throw new EngineError(`binding '${specText}': '${m.name}' cannot be a modifier`);
  if (main.ctrl === -1 && main.name === 'None') throw new EngineError(`binding '${specText}': None is only valid as a composite part`);
  let dims: 1 | 2 = main.read === READ_VECTOR ? 2 : 1;
  if (main.pending === undefined && main.name.startsWith('Touch:') && !/\.[xy]$/.test(main.name) && dimsOf) {
    if (dimsOf(main.name.slice(6)) === 2) { main.read = READ_VECTOR; main.ctrl2 = main.ctrl + 1; dims = 2; }
  }
  return { spec: refs.map(r => r.name).join('+'), composite: 0, dims, parts: [main], mods };
}

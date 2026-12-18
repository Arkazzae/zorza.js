// Integer ids for physical keys, mouse buttons and standard gamepad controls,
// and the flat control-id space that bindings read (see input.ts).
//
// Keys are identified by KeyboardEvent.code (the physical position, layout
// independent). Text uses KeyboardEvent.key and lives in Keyboard.text.

import { EngineError } from '../core/assert.ts';

/** W3C UI Events `code` values. Index 0 is reserved for unknown codes. */
export const KEY_CODES = [
  'Unidentified',
  'Escape', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'F13', 'F14', 'F15', 'F16', 'F17', 'F18', 'F19', 'F20', 'F21', 'F22', 'F23', 'F24',
  'Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0',
  'Minus', 'Equal', 'Backspace',
  'Tab', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight', 'Backslash',
  'CapsLock', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote', 'Enter',
  'ShiftLeft', 'IntlBackslash', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash', 'ShiftRight',
  'ControlLeft', 'MetaLeft', 'AltLeft', 'Space', 'AltRight', 'MetaRight', 'ContextMenu', 'ControlRight',
  'IntlRo', 'IntlYen', 'Convert', 'NonConvert', 'KanaMode', 'Lang1', 'Lang2', 'Fn',
  'PrintScreen', 'ScrollLock', 'Pause', 'Insert', 'Home', 'PageUp', 'Delete', 'End', 'PageDown', 'Help',
  'ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight',
  'NumLock', 'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadEnter', 'NumpadDecimal',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  'NumpadEqual', 'NumpadComma', 'NumpadParenLeft', 'NumpadParenRight',
  'BrowserBack', 'BrowserForward', 'BrowserRefresh', 'BrowserStop', 'BrowserSearch', 'BrowserFavorites', 'BrowserHome',
  'AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp', 'MediaTrackNext', 'MediaTrackPrevious', 'MediaStop', 'MediaPlayPause',
  'MediaSelect', 'LaunchMail', 'LaunchApp1', 'LaunchApp2', 'Power', 'Sleep', 'WakeUp', 'Eject',
  // Virtual keys: held while either the left or the right key is held.
  'Shift', 'Control', 'Alt', 'Meta',
] as const;

export type KeyCodeName = (typeof KEY_CODES)[number];

/** Key slots, including room for codes a browser reports that the table lacks. */
export const KEY_CAPACITY = 256;

const keyIndices = new Map<string, number>();
for (let i = 0; i < KEY_CODES.length; i++) keyIndices.set(KEY_CODES[i], i);
let nextExtraKey = KEY_CODES.length;
const extraNames: string[] = [];

/** Key index by name, e.g. `Key.KeyW`. Resolve at load time; queries take the integer. */
export const Key = Object.fromEntries(KEY_CODES.map((c, i) => [c, i])) as { readonly [K in KeyCodeName]: number };

export const KEY_SHIFT = Key.Shift;
export const KEY_CONTROL = Key.Control;
export const KEY_ALT = Key.Alt;
export const KEY_META = Key.Meta;

/** Index of a `code`, or −1. Does not allocate. */
export function keyIndex(code: string): number {
  const i = keyIndices.get(code);
  return i === undefined ? -1 : i;
}

/**
 * Index of a `code`, registering codes the table lacks (once per code, so only the first
 * press of an exotic key allocates). Returns 0 (Unidentified) when the table is full.
 */
export function keyIndexOrRegister(code: string): number {
  const i = keyIndices.get(code);
  if (i !== undefined) return i;
  if (code === '' || nextExtraKey >= KEY_CAPACITY) return 0;
  const n = nextExtraKey++;
  keyIndices.set(code, n);
  extraNames.push(code);
  return n;
}

export function keyName(index: number): string {
  if (index >= 0 && index < KEY_CODES.length) return KEY_CODES[index];
  const extra = extraNames[index - KEY_CODES.length];
  return extra ?? 'Unidentified';
}

/** Virtual modifier index for a sided modifier key, or −1. */
export function virtualModifierOf(index: number): number {
  if (index === Key.ShiftLeft || index === Key.ShiftRight) return KEY_SHIFT;
  if (index === Key.ControlLeft || index === Key.ControlRight) return KEY_CONTROL;
  if (index === Key.AltLeft || index === Key.AltRight) return KEY_ALT;
  if (index === Key.MetaLeft || index === Key.MetaRight) return KEY_META;
  return -1;
}

export function isModifierKey(index: number): boolean {
  return index >= KEY_SHIFT && index <= KEY_META || virtualModifierOf(index) >= 0;
}

// ---------------------------------------------------------------- mouse

/** Mouse buttons as in MouseEvent.button. */
export const MOUSE_LEFT = 0;
export const MOUSE_MIDDLE = 1;
export const MOUSE_RIGHT = 2;
export const MOUSE_BACK = 3;
export const MOUSE_FORWARD = 4;
export const MOUSE_BUTTONS = 5;

/**
 * MouseEvent.buttons has right and middle swapped relative to MouseEvent.button
 * (bit 1 is right, bit 2 is middle). Returns a mask indexed by `button`.
 */
export function buttonsToMask(buttons: number): number {
  return (buttons & 0b11001) | ((buttons & 2) << 1) | ((buttons & 4) >> 1);
}

// ---------------------------------------------------------------- gamepad

/** Standard-mapping buttons (https://w3c.github.io/gamepad/#remapping). */
export const PAD_A = 0, PAD_B = 1, PAD_X = 2, PAD_Y = 3;
export const PAD_LB = 4, PAD_RB = 5, PAD_LT = 6, PAD_RT = 7;
export const PAD_SELECT = 8, PAD_START = 9, PAD_LS = 10, PAD_RS = 11;
export const PAD_UP = 12, PAD_DOWN = 13, PAD_LEFT = 14, PAD_RIGHT = 15, PAD_HOME = 16, PAD_TOUCHPAD = 17;
export const PAD_BUTTON_NAMES = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Select', 'Start', 'LS', 'RS', 'Up', 'Down', 'Left', 'Right', 'Home', 'Touchpad'] as const;
/** Standard-mapping axes. Y axes follow the Gamepad API (+1 is down) on the device layer. */
export const PAD_LX = 0, PAD_LY = 1, PAD_RX = 2, PAD_RY = 3;
export const PAD_AXIS_NAMES = ['LX', 'LY', 'RX', 'RY'] as const;

export const MAX_PADS = 4;
export const PAD_BUTTON_SLOTS = 20;
export const PAD_AXIS_SLOTS = 8;

// ---------------------------------------------------------------- pointer types

export const POINTER_MOUSE = 0;
export const POINTER_PEN = 1;
export const POINTER_TOUCH = 2;
/** Masks for options that accept several pointer types. */
export const MASK_MOUSE = 1, MASK_PEN = 2, MASK_TOUCH = 4, MASK_ALL_POINTERS = 7;

// ---------------------------------------------------------------- control-id space
//
// Every input a binding can read has one slot in Input.controls (Float32Array) and
// Input.controlEdges (Uint8Array, CONTROL_PRESSED | CONTROL_RELEASED). The device
// layer writes it once per frame, already gated by focus, UI claims and text fields;
// touch controls write their reserved range. Bindings are plain loops over ids.

export const CONTROL_PRESSED = 1;
export const CONTROL_RELEASED = 2;

export const CTRL_KEY_BASE = 0;
export const CTRL_MOUSE_BASE = CTRL_KEY_BASE + KEY_CAPACITY;           // 5 buttons
/** Primary pointer in contact (left mouse button, pen tip or a touch) and not owned by a helper. */
export const CTRL_POINTER = CTRL_MOUSE_BASE + 8;
export const CTRL_WHEEL_UP = CTRL_POINTER + 1;     // notches this frame, as a pulse
export const CTRL_WHEEL_DOWN = CTRL_WHEEL_UP + 1;
export const CTRL_WHEEL_LEFT = CTRL_WHEEL_UP + 2;
export const CTRL_WHEEL_RIGHT = CTRL_WHEEL_UP + 3;
export const CTRL_WHEEL_X = CTRL_WHEEL_UP + 4;     // signed notches, +right
export const CTRL_WHEEL_Y = CTRL_WHEEL_UP + 5;     // signed notches, +up (away from the user)
export const CTRL_MOUSE_X = CTRL_WHEEL_UP + 6;     // CSS px this frame, +right
export const CTRL_MOUSE_Y = CTRL_WHEEL_UP + 7;     // CSS px this frame, +up
/** Per pad: PAD_BUTTON_SLOTS button values, then PAD_AXIS_SLOTS axis values (y up). Pad index MAX_PADS is "any pad". */
export const CTRL_PAD_BASE = CTRL_WHEEL_UP + 8;
export const PAD_CONTROL_STRIDE = PAD_BUTTON_SLOTS + PAD_AXIS_SLOTS;
export const CTRL_TOUCH_BASE = CTRL_PAD_BASE + (MAX_PADS + 1) * PAD_CONTROL_STRIDE;
export const TOUCH_CONTROL_SLOTS = 64;
export const CONTROL_COUNT = CTRL_TOUCH_BASE + TOUCH_CONTROL_SLOTS;

/** Control id of a gamepad button; pad = −1 means any pad. */
export function padButtonControl(pad: number, button: number): number {
  return CTRL_PAD_BASE + (pad < 0 ? MAX_PADS : pad) * PAD_CONTROL_STRIDE + button;
}

/** Control id of a gamepad axis (y axes are +up here); pad = −1 means any pad. */
export function padAxisControl(pad: number, axis: number): number {
  return CTRL_PAD_BASE + (pad < 0 ? MAX_PADS : pad) * PAD_CONTROL_STRIDE + PAD_BUTTON_SLOTS + axis;
}

/** Device class of a control id, used for blocking and claims. */
export const CLASS_KEYBOARD = 1, CLASS_POINTER = 2, CLASS_GAMEPAD = 4, CLASS_TOUCH = 8;

export function controlClass(id: number): number {
  if (id < CTRL_MOUSE_BASE) return CLASS_KEYBOARD;
  if (id < CTRL_PAD_BASE) return CLASS_POINTER;
  if (id < CTRL_TOUCH_BASE) return CLASS_GAMEPAD;
  return CLASS_TOUCH;
}

// ---------------------------------------------------------------- pointer owners
//
// Helpers that take a pointer write their id into PointerState.owner; the others
// leave owned pointers alone, so one touch never drives two things.

export const OWNER_NONE = 0;
export const OWNER_TOUCH_CONTROLS = 1;
export const OWNER_LOOK = 2;
export const OWNER_GESTURES = 3;
export const OWNER_DRAG = 4;
/** First id free for game code. */
export const OWNER_USER = 16;

// ---------------------------------------------------------------- names (the game-facing form of the ids above)

/** A KeyboardEvent.code, a key the queries take by name. */
export type KeyName = KeyCodeName;
export type MouseButtonName = 'left' | 'middle' | 'right' | 'back' | 'forward';
export type PadButtonName = (typeof PAD_BUTTON_NAMES)[number];
export type PadAxisName = (typeof PAD_AXIS_NAMES)[number];
export type StickName = 'left' | 'right';
export type DeviceName = 'keyboard' | 'pointer' | 'gamepad' | 'touch';
export type PointerTypeName = 'mouse' | 'pen' | 'touch';

const MOUSE_NAMES: readonly MouseButtonName[] = ['left', 'middle', 'right', 'back', 'forward'];
const indexOfName = (list: readonly string[]): Map<string, number> => new Map(list.map((n, i) => [n, i]));
const mouseIndices = indexOfName(MOUSE_NAMES), padButtonIndices = indexOfName(PAD_BUTTON_NAMES), padAxisIndices = indexOfName(PAD_AXIS_NAMES);
const DEVICE_BITS: Record<DeviceName, number> = { keyboard: CLASS_KEYBOARD, pointer: CLASS_POINTER, gamepad: CLASS_GAMEPAD, touch: CLASS_TOUCH };
const POINTER_BITS: Record<PointerTypeName, number> = { mouse: MASK_MOUSE, pen: MASK_PEN, touch: MASK_TOUCH };

/** Key index of a name; throws for a name that is no KeyboardEvent.code the table knows or the browser reported. */
export function keyOf(name: string): number {
  const i = keyIndices.get(name);
  if (i === undefined) throw new EngineError(`input: unknown key '${name}' (a KeyboardEvent.code such as 'KeyW' or 'Space')`);
  return i;
}
export function mouseButtonOf(name: string): number {
  const i = mouseIndices.get(name);
  if (i === undefined) throw new EngineError(`input: unknown mouse button '${name}' (left, middle, right, back or forward)`);
  return i;
}
export function padButtonOf(name: string): number {
  const i = padButtonIndices.get(name);
  if (i === undefined) throw new EngineError(`input: unknown pad button '${name}' (${PAD_BUTTON_NAMES.join(', ')})`);
  return i;
}
export function padAxisOf(name: string): number {
  const i = padAxisIndices.get(name);
  if (i === undefined) throw new EngineError(`input: unknown pad axis '${name}' (LX, LY, RX or RY)`);
  return i;
}
export function stickOf(name: string): number {
  if (name === 'left') return 0;
  if (name === 'right') return 1;
  throw new EngineError(`input: unknown stick '${name}' (left or right)`);
}
/** Bit b for mouse button b, for each name. */
export function mouseMaskOf(names: readonly MouseButtonName[]): number {
  let m = 0;
  for (const n of names) m |= 1 << mouseButtonOf(n);
  return m;
}
/** CLASS_* bits of device names. */
export function deviceMaskOf(names: readonly DeviceName[]): number {
  let m = 0;
  for (const n of names) { const b = DEVICE_BITS[n]; if (b === undefined) throw new EngineError(`input: unknown device '${n}' (keyboard, pointer, gamepad or touch)`); m |= b; }
  return m;
}
/** MASK_* bits of pointer type names. */
export function pointerMaskOf(names: readonly PointerTypeName[]): number {
  let m = 0;
  for (const n of names) { const b = POINTER_BITS[n]; if (b === undefined) throw new EngineError(`input: unknown pointer type '${n}' (mouse, pen or touch)`); m |= b; }
  return m;
}
export const POINTER_TYPE_NAMES: readonly PointerTypeName[] = ['mouse', 'pen', 'touch'];

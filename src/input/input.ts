// The device layer: DOM listeners append raw records to a queue; beginFrame()
// applies them in order and writes one stable snapshot that everything else
// reads until the next beginFrame():
//
//   keyboard / mouse / pointers / pads   device state and gameplay-gated views
//   controls / controlEdges              flat control-id space (codes.ts) for bindings
//   processors                           touch controls, look, gestures, action maps,
//                                        run inside beginFrame() in a fixed order
//
// Frame semantics: a press and a release inside one frame are both applied, so
// `pressed` and `released` are each true for exactly one frame and the control
// value is 1 for that frame. With `fixedStep`, call beginTick() at the start of
// every simulation tick: held and axis values are the same in every tick of a
// frame, control and action edges go to the first tick only and carry over when
// a frame runs none. Per-frame quantities (mouse and wheel motion, look deltas,
// gestures, hover and drag) are not latched: read them once per frame, or bind
// wheel steps to button actions (WheelUp / WheelDown), whose edges are.
//
// Nothing here allocates per frame. Listeners allocate only what the browser
// hands them (events, getCoalescedEvents() arrays); getGamepads() allocates its
// array, so it is called only after a gamepad has been seen.

import { EngineError } from '../core/assert.ts';
import { holdTouchAction } from '../scene/touch-action.ts';
import {
  CONTROL_COUNT, CONTROL_PRESSED, CONTROL_RELEASED, CTRL_MOUSE_BASE, CTRL_MOUSE_X, CTRL_MOUSE_Y, CTRL_POINTER, CTRL_TOUCH_BASE,
  CTRL_WHEEL_DOWN, CTRL_WHEEL_LEFT, CTRL_WHEEL_RIGHT, CTRL_WHEEL_UP, CTRL_WHEEL_X, CTRL_WHEEL_Y, KEY_CAPACITY, MAX_PADS,
  MOUSE_BUTTONS, PAD_AXIS_SLOTS, PAD_BUTTON_SLOTS, PAD_LT, PAD_RT, POINTER_MOUSE, TOUCH_CONTROL_SLOTS, buttonsToMask,
  keyIndexOrRegister, keyName, keyOf, mouseButtonOf, padAxisControl, padAxisOf, padButtonControl, padButtonOf, stickOf,
  POINTER_TYPE_NAMES, type KeyName, type MouseButtonName, type PadAxisName, type PadButtonName, type PointerTypeName, type StickName,
} from './codes.ts';
import {
  DEFAULT_UI_SELECTOR, isUiTarget, type InputDocumentLike, type ElementLike, type KeyEventLike, type Listener, type NavigatorLike,
  type ListenerTarget, type PointerEventLike, type ResizeObserverFactory, type ResizeObserverLike, type WheelEventLike, type WindowLike,
} from './host.ts';
import {
  applyKeyDown, applyKeyUp, beginKeyboardFrame, createKeyboardState, reconcileModifiers, releaseAllKeys, resetKeyboard, syncKey,
  type KeyboardState,
} from './keyboard.ts';
import {
  applyPointer, applyPointerCancel, applyPointerLeave, applyPointerSample, beginPointerFrame, cancelAllPointers, countPointers,
  createPointerState, pointerTypeCode, releaseMouseButtons, resetPointers, setPointerArea, syncPointer, type PointerState,
} from './pointer.ts';
import {
  clearPadEdges, createPadState, defaultPadSettings, pollPads, processPads, resetPads, rumble, type PadSettings, type PadState,
} from './gamepad.ts';
import {
  EV_BLUR, EV_CONTEXT_MENU, EV_FOCUS, EV_KEY_DOWN, EV_KEY_UP, EV_LOCK_CHANGE, EV_LOCK_ERROR, EV_PTR_CANCEL, EV_PTR_DOWN,
  EV_PTR_LEAVE, EV_PTR_MOVE, EV_PTR_SAMPLE, EV_PTR_UP, EV_RESET, EV_RESIZE, EV_SYNC_KEY, EV_SYNC_POINTER, EV_TEXT_FOCUS,
  EV_VISIBILITY, EV_WHEEL, LOCK_ERR_BLOCKED, LOCK_ERR_NOT_SUPPORTED, LOCK_ERR_OTHER, LOCK_ERR_SECURITY, LOCK_ERR_UNAVAILABLE, MOD_ALT, MOD_CTRL,
  MOD_KNOWN, MOD_META, MOD_SHIFT, P_BUTTON, P_BUTTONS, P_HEIGHT, P_MODIFIERS, P_MOVE_X, P_MOVE_Y, P_PRESSURE, P_PRIMARY, P_TILT_X, P_TILT_Y,
  P_TWIST, P_TYPE, P_WIDTH, P_X, P_Y, PAYLOAD, POINTER_FIELDS, clearScratch, createQueue, push, type EventQueue,
} from './queue.ts';
import {
  TAG_PRELUDE, actionHistory, beginBlock, createReplayer, endBlock, historyFields, peekTag, readBlock, rewindReplayer, writeEvent, writeHistory, writePad,
  type Recorder, type Replayer,
} from './recorder.ts';
import { createInputStats, type InputStats } from './stats.ts';

/** What the page's UI can take from the game: one device or all of them. */
export type ClaimName = 'keyboard' | 'pointer' | 'gamepad' | 'all';
const claimBits = (what: ClaimName): number => {
  const b = what === 'keyboard' ? 1 : what === 'pointer' ? 2 : what === 'gamepad' ? 4 : what === 'all' ? 7 : 0;
  if (b === 0) throw new EngineError(`input: unknown claim '${String(what)}' (keyboard, pointer, gamepad or all)`);
  return b;
};
const CLAIM_KEYBOARD = 1, CLAIM_POINTER = 2, CLAIM_GAMEPAD = 4;

/** The DOM events that carry user activation. */
export type GestureKind = 'pointerdown' | 'pointerup' | 'keydown';
/** Why the last pointer lock request failed ('' after a success). */
export type LockErrorName = '' | 'blocked' | 'security' | 'not-supported' | 'unavailable' | 'other';
/** By LOCK_ERR_* code (queue.ts). */
const LOCK_NAMES: readonly LockErrorName[] = ['', 'security', 'not-supported', 'other', 'unavailable', 'blocked'];
/**
 * Called synchronously inside a DOM event handler, where user activation is available. `pointerType` is '' for a key,
 * `key` is '' for a pointer.
 */
export type GestureHook = (kind: GestureKind, pointerType: PointerTypeName | '', key: string) => void;

/** One wheel notch in CSS px (Chrome on Windows and Linux reports 100 per notch). */
export const WHEEL_NOTCH_PX = 100;
/** WheelEvent.DOM_DELTA_LINE in CSS px: three lines (Firefox's notch) make one notch. */
export const WHEEL_LINE_PX = WHEEL_NOTCH_PX / 3;

export interface InputOptions {
  /** Pointer and wheel target, usually the canvas. Omit (or null) for keyboard/gamepad only, or for replays. */
  element?: ElementLike | null;
  /** Keyboard, focus and resize events. Defaults to globalThis.window when there is one. */
  window?: WindowLike | null;
  document?: InputDocumentLike | null;
  navigator?: NavigatorLike | null;
  resizeObserver?: ResizeObserverFactory | null;
  /** Clock for lock errors and CPU timing (ms). Defaults to performance.now. */
  now?: () => number;
  /** Queue records per frame (default 1024), coalesced samples per frame (1024), pointer slots (16). */
  events?: number;
  samples?: number;
  pointers?: number;
  /** Suppress the browser menu on right-click and long-press over the element (default true). */
  preventContextMenu?: boolean;
  /** Stop wheel and trackpad gestures from scrolling or zooming the page (default true). */
  preventWheel?: boolean;
  /** 'bound' (default): prevent the browser action of keys bound in an enabled action context. */
  preventKeys?: 'bound' | 'all' | 'none';
  /** Set touch-action: none and disable selection and callouts on the element (default true). */
  touchAction?: boolean;
  /** setPointerCapture on pointer down, so drags continue outside the element (default true). */
  capture?: boolean;
  /** Read getCoalescedEvents() for every sample of a move (default true). */
  coalesced?: boolean;
  /** Focus the element on pointer down, taking the keyboard away from DOM fields (default true). */
  focusOnPointerDown?: boolean;
  /** Elements that own the keyboard when focused and whose pointer events are not game input. */
  uiSelector?: string;
  /** Latch edges for fixed-timestep simulation (see beginTick). */
  fixedStep?: boolean;
  /** Measure beginFrame() CPU time into stats (default true; two clock reads per frame). */
  timing?: boolean;
  /** While no gamepad is known, call getGamepads() every this many frames in case gamepadconnected never fires (default 60; 0 = never). */
  padProbeInterval?: number;
  pads?: Partial<PadSettings>;
  /** Area in CSS px when there is no element. */
  width?: number;
  height?: number;
}

export interface KeyboardView {
  readonly state: KeyboardState;
  /** Held for gameplay: false while a DOM control has focus, the keyboard is claimed, or the press belonged to the UI. */
  held(key: KeyName): boolean;
  /** Pressed / released this frame (this tick with fixedStep). */
  pressed(key: KeyName): boolean;
  released(key: KeyName): boolean;
  /** An OS auto-repeat arrived this frame. */
  repeated(key: KeyName): boolean;
  /** Physical state, ignoring focus and claims. */
  rawHeld(key: KeyName): boolean;
  /** Seconds since the press (event time to frame time), 0 when not held. */
  heldFor(key: KeyName): number;
  /** Event timestamp of the last press, ms. */
  pressTime(key: KeyName): number;
}

export interface MouseView {
  /** A mouse has been seen. */
  present: boolean;
  x: number;
  y: number;
  ndcX: number;
  ndcY: number;
  /** Position change this frame, CSS px. */
  dx: number;
  dy: number;
  /** movementX/Y summed this frame (pointer lock motion). */
  moveX: number;
  moveY: number;
  inside: boolean;
  /** Wheel this frame in CSS px, WheelEvent signs (+y scrolls down), and in notches. */
  scrollX: number;
  scrollY: number;
  stepsX: number;
  stepsY: number;
  /** Ctrl + wheel / trackpad pinch this frame: natural-log zoom, + = in. */
  zoom: number;
  held(button: MouseButtonName): boolean;
  pressed(button: MouseButtonName): boolean;
  released(button: MouseButtonName): boolean;
}

export interface PadView {
  readonly state: PadState;
  readonly settings: PadSettings;
  /** Connected pads. */
  count: number;
  /** Gamepad `pad` (0 for the first) is connected. */
  connected(pad: number): boolean;
  // Without `pad`, the reads below answer for every gamepad together: a button is held when it is held on any of them,
  // an axis or a button value is the one furthest from rest, a stick is the one pushed furthest. A pad number that is
  // not connected gives false or 0.
  /** Processed axis, Gamepad API sign (+1 down / right). */
  axis(axis: PadAxisName, pad?: number): number;
  /** A stick after the radial dead zone; y is +1 up. */
  stickX(stick: StickName, pad?: number): number;
  stickY(stick: StickName, pad?: number): number;
  /** Button value 0..1 (triggers analogue). */
  button(button: PadButtonName, pad?: number): number;
  held(button: PadButtonName, pad?: number): boolean;
  pressed(button: PadButtonName, pad?: number): boolean;
  released(button: PadButtonName, pad?: number): boolean;
  connectedNow(pad: number): boolean;
  disconnectedNow(pad: number): boolean;
  id(pad: number): string;
  /** Rumbles gamepad `pad`, or every connected one without it; true when at least one gamepad took the effect. */
  rumble(strong: number, weak: number, ms: number, pad?: number): boolean;
}

export interface InputProcessor {
  /** Lower runs first: touch controls 100, look 200, gestures 300, action maps 400. */
  readonly order: number;
  update(input: Input): void;
  /** Fixed-step mode: start of a simulation tick. */
  tick?(): void;
  /** Silent state reset (replay start and end). */
  reset?(): void;
}

export interface Input {
  readonly keyboard: KeyboardView;
  readonly mouse: MouseView;
  readonly pointers: PointerState;
  readonly pads: PadView;
  /** Control values by id (codes.ts), gated by focus, claims and DOM controls. */
  readonly controls: Float32Array;
  /** CONTROL_PRESSED / CONTROL_RELEASED by control id, this frame (this tick with fixedStep). */
  readonly controlEdges: Uint8Array;
  /** Edges of this frame (equal to controlEdges unless fixedStep). */
  readonly frameEdges: Uint8Array;
  readonly stats: InputStats;
  /** Keys whose default browser action is prevented (action maps fill it). */
  readonly keyPrevent: Uint8Array;
  readonly queue: EventQueue;
  readonly fixedStep: boolean;
  readonly element: ElementLike | null;
  /** Frame time in ms (the recorded time during a replay), seconds since the previous frame (≤ 0.1), frames begun. */
  time: number;
  dt: number;
  frame: number;
  focused: boolean;
  visible: boolean;
  /** A DOM text field or other control has keyboard focus. */
  textFocused: boolean;
  /** Element size in CSS px and the device pixel ratio. */
  width: number;
  height: number;
  dpr: number;
  /** Pointer lock is active on the element. */
  locked: boolean;
  /** Why the last lock request failed ('' after a success). */
  lockError: LockErrorName;
  /** Name and message of the last lock failure, as the browser reported it. */
  lockErrorName: string;
  lockErrorMessage: string;
  /** Pointer lock has succeeded at least once. */
  lockEverSucceeded: boolean;
  /** Blocked this frame (focus in a DOM control, or claims). */
  keyboardBlocked: boolean;
  pointerBlocked: boolean;
  padBlocked: boolean;
  /** Full screen was requested in the current gesture, which used up its activation. */
  activationUsed: boolean;
  replaying: boolean;
  recording: boolean;
  /** Recorded frames consumed by the current replay. */
  replayFrame: number;
  beginFrame(now?: number): void;
  beginTick(): void;
  /** Reference-counted: the page's UI takes keyboard, pointer or gamepad input, or all three. */
  claim(what: ClaimName): void;
  release(what: ClaimName): void;
  claimed(what: ClaimName): boolean;
  onGesture(hook: GestureHook): void;
  /** Call inside a gesture. Returns false when the browser has no pointer lock. Results arrive as events. */
  requestPointerLock(unadjustedMovement?: boolean): boolean;
  exitPointerLock(): void;
  /** Call inside a gesture. Marks the gesture's activation as used, so a lock request waits for the next one. */
  requestFullscreen(target?: ElementLike): boolean;
  /** Starts recording into `rec` (appends a prelude that restores the current state). */
  record(rec: Recorder): void;
  stopRecording(): void;
  /** Replays a recording: from the next beginFrame() on, live events are ignored. */
  replay(bytes: Uint8Array, options?: { loop?: boolean; onEnd?: () => void }): void;
  stopReplay(): void;
  /** FNV-1a hash of devices, controls and the action values and transitions for the frame. */
  stateHash(): number;
  /** Sets the area without an element (queued, applied at the next frame). */
  setArea(width: number, height: number, dpr?: number): void;
  /** Re-reads the element's position and size (call after moving it without a resize). */
  refreshRect(): void;
  addProcessor(p: InputProcessor): void;
  removeProcessor(p: InputProcessor): void;
  /** Reserves `count` control ids in the touch range under a name; returns the first id. */
  defineControl(name: string, count: number): number;
  /** Control id registered under `name`, or −1. */
  controlByName(name: string): number;
  /** Number of ids registered under `name` (2 for a stick), or 0. */
  controlSize(name: string): number;
  /** Bumped when named controls change. */
  readonly controlsVersion: number;
  /** Silent reset of all device state (no edges). */
  resetState(): void;
  detach(): void;
}

function globalOf<T>(name: string): T | null {
  const g = globalThis as Record<string, unknown>;
  return (g[name] as T | undefined) ?? null;
}

const FNV_OFFSET = 0x811c9dc5, FNV_PRIME = 0x01000193;

export function createInput(options: InputOptions = {}): Input {
  const element = options.element ?? null;
  const win: WindowLike | null = options.window !== undefined ? options.window : globalOf<WindowLike>('window');
  const doc: InputDocumentLike | null = options.document !== undefined ? options.document : globalOf<InputDocumentLike>('document');
  const nav: NavigatorLike | null = options.navigator !== undefined ? options.navigator : globalOf<NavigatorLike>('navigator');
  const injectedNow = options.now ?? null;
  const hasPerformance = typeof performance !== 'undefined';
  const perf = injectedNow ?? (hasPerformance ? () => performance.now() : () => Date.now());
  const uiSelector = options.uiSelector ?? DEFAULT_UI_SELECTOR;
  const fixedStep = options.fixedStep ?? false;
  const preventKeys = options.preventKeys ?? 'bound';
  const capture = options.capture ?? true;
  const coalesced = options.coalesced ?? true;
  const focusOnDown = options.focusOnPointerDown ?? true;
  const preventMenu = options.preventContextMenu ?? true;
  const preventWheel = options.preventWheel ?? true;
  const timing = options.timing ?? true;
  const padProbe = options.padProbeInterval ?? 60;

  const q = createQueue(options.events ?? 1024);
  const kb = createKeyboardState();
  const ptr = createPointerState(options.pointers ?? 16, options.samples ?? 1024);
  const pads = createPadState({ ...defaultPadSettings(), ...options.pads });
  const stats = createInputStats();
  const controls = new Float32Array(CONTROL_COUNT);
  const frameEdges = new Uint8Array(CONTROL_COUNT);
  const pendingEdges = fixedStep ? new Uint8Array(CONTROL_COUNT) : frameEdges;
  const controlEdges = fixedStep ? new Uint8Array(CONTROL_COUNT) : frameEdges;
  const keyPrevent = new Uint8Array(KEY_CAPACITY);
  const claims = new Int32Array(3);
  const processors: InputProcessor[] = [];
  const hooks: GestureHook[] = [];
  const named = new Map<string, number>();
  const namedSize = new Map<string, number>();
  let nextControl = CTRL_TOUCH_BASE;

  let recorder: Recorder | null = null;
  let replayer: Replayer | null = null;
  let replayLoop = false, replayHasTime = false;
  let replayEnd: (() => void) | null = null;
  let lockPending = false, lockUnadjusted = false;
  // Chrome rejects the request's promise and then fires pointerlockerror for the same
  // failure; the rejection names the cause, so the event that follows it is not counted.
  let lockEventAfterRejection = false;
  let unadjustedRefused = false;
  let rectLeft = 0, rectTop = 0, rectW = options.width ?? 0, rectH = options.height ?? 0, rectDpr = 1;
  // The element's own pixels in a pixel of the page: 1 unless a transform or zoom scales it.
  let perPageX = 1, perPageY = 1;
  let ro: ResizeObserverLike | null = null;

  const unadjustedOptions = { unadjustedMovement: true };
  const focusOptions = { preventScroll: true };

  const mouse: MouseView = {
    present: false, x: 0, y: 0, ndcX: 0, ndcY: 0, dx: 0, dy: 0, moveX: 0, moveY: 0, inside: false,
    scrollX: 0, scrollY: 0, stepsX: 0, stepsY: 0, zoom: 0,
    held: n => { const b = mouseButtonOf(n); return ptr.mouse >= 0 && !input.pointerBlocked && ((ptr.buttons[ptr.mouse] >> b) & 1) === 1; },
    pressed: n => (controlEdges[CTRL_MOUSE_BASE + mouseButtonOf(n)] & CONTROL_PRESSED) !== 0,
    released: n => (controlEdges[CTRL_MOUSE_BASE + mouseButtonOf(n)] & CONTROL_RELEASED) !== 0,
  };

  const keyboard: KeyboardView = {
    state: kb,
    held: n => { const k = keyOf(n); return kb.down[k] === 1 && kb.owner[k] === 0 && !input.keyboardBlocked; },
    pressed: n => (controlEdges[keyOf(n)] & CONTROL_PRESSED) !== 0,
    released: n => (controlEdges[keyOf(n)] & CONTROL_RELEASED) !== 0,
    repeated: n => { const k = keyOf(n); return kb.repeatCount[k] > 0 && kb.owner[k] === 0 && !input.keyboardBlocked; },
    rawHeld: n => kb.down[keyOf(n)] === 1,
    heldFor: n => { const k = keyOf(n); return kb.down[k] === 1 ? Math.max(0, (input.time - kb.pressTime[k]) * 0.001) : 0; },
    pressTime: n => kb.pressTime[keyOf(n)],
  };

  const anyStick = (stick: number): number => {
    let best = -1, bm = -1;
    for (let i = 0; i < MAX_PADS; i++) {
      if (!pads.connected[i]) continue;
      const o = i * PAD_AXIS_SLOTS + stick * 2;
      const m = pads.axes[o] * pads.axes[o] + pads.axes[o + 1] * pads.axes[o + 1];
      if (m > bm) { bm = m; best = i; }
    }
    return best;
  };
  const padOk = (i: number): boolean => i >= 0 && i < MAX_PADS && pads.connected[i] === 1;
  // Edges outlive the connection (the release on the frame a pad leaves), so no connected check; the index must stay
  // inside the pad blocks or `padButtonControl` lands in the "any pad" block or the touch controls.
  const padEdgeOk = (i: number): boolean => i < 0 || (i < MAX_PADS && (i | 0) === i);
  // A stick is an axis pair inside the pad's own block; beyond it the offset lands in the next pad's axes.
  const padOut = new Float64Array(1);
  const PV_AXIS = 0, PV_STICK_X = 1, PV_STICK_Y = 2, PV_BUTTON = 3;
  const padView: PadView = {
    state: pads, settings: pads.settings, count: 0,
    connected: i => padOk(i),
    // The readers that return a fraction are a call and a typed-array read: the work is in padValue, which writes the
    // value into padOut. V8 inlines the small reader where a game calls it, and a fraction that leaves a call it does
    // not inline is a new heap number (measured: three of eight reads in one function boxed with the work inline).
    axis: (n, i = -1) => { padValue(PV_AXIS, padAxisOf(n), i); return padOut[0]; },
    stickX: (n, i = -1) => { padValue(PV_STICK_X, stickOf(n), i); return padOut[0]; },
    stickY: (n, i = -1) => { padValue(PV_STICK_Y, stickOf(n), i); return padOut[0]; },
    button: (n, i = -1) => { padValue(PV_BUTTON, padButtonOf(n), i); return padOut[0]; },
    held: (n, i = -1) => { const b = padButtonOf(n); return !input.padBlocked && (i < 0 ? anyHeld(b) : padOk(i) && ((pads.held[i] >>> b) & 1) === 1); },
    pressed: (n, i = -1) => { const b = padButtonOf(n); return padEdgeOk(i) && (controlEdges[padButtonControl(i, b)] & CONTROL_PRESSED) !== 0; },
    released: (n, i = -1) => { const b = padButtonOf(n); return padEdgeOk(i) && (controlEdges[padButtonControl(i, b)] & CONTROL_RELEASED) !== 0; },
    connectedNow: i => i >= 0 && i < MAX_PADS && pads.connectedEdge[i] === 1,
    disconnectedNow: i => i >= 0 && i < MAX_PADS && pads.connectedEdge[i] === 2,
    id: i => i >= 0 && i < MAX_PADS ? pads.ids[i] : '',
    rumble: (strong, weak, ms, i = -1) => {
      if (input.replaying) return false;
      if (i >= 0) return rumble(pads, i, strong, weak, ms);
      let any = false;
      for (let p = 0; p < MAX_PADS; p++) if (pads.connected[p] && rumble(pads, p, strong, weak, ms)) any = true;
      return any;
    },
  };
  /** Writes into padOut[0] axis `k`, stick `k`'s x or y (y up), or button `k`'s value, of pad `i` (−1: any pad). */
  function padValue(what: number, k: number, i: number): void {
    if (input.padBlocked) { padOut[0] = 0; return; }
    let v = 0;
    if (what === PV_AXIS) { if (i < 0) { anyValue(pads.axes, PAD_AXIS_SLOTS, k); return; } if (padOk(i)) v = pads.axes[i * PAD_AXIS_SLOTS + k]; }
    else if (what === PV_BUTTON) { if (i < 0) { anyValue(pads.buttons, PAD_BUTTON_SLOTS, k); return; } if (padOk(i)) v = pads.buttons[i * PAD_BUTTON_SLOTS + k]; }
    else {
      const p = i < 0 ? anyStick(k) : i;
      if (padOk(p)) v = what === PV_STICK_X ? pads.axes[p * PAD_AXIS_SLOTS + k * 2] : -pads.axes[p * PAD_AXIS_SLOTS + k * 2 + 1];
    }
    padOut[0] = v;
  }
  /** Writes into padOut[0] the value of slot `k` furthest from rest over the connected pads (0 while the gamepads are claimed). */
  function anyValue(values: Float32Array, stride: number, k: number): void {
    let best = 0;
    if (!input.padBlocked) {
      for (let i = 0; i < MAX_PADS; i++) {
        if (!pads.connected[i]) continue;
        const v = values[i * stride + k];
        if ((v < 0 ? -v : v) > (best < 0 ? -best : best)) best = v;
      }
    }
    padOut[0] = best;
  }
  function anyHeld(b: number): boolean {
    for (let i = 0; i < MAX_PADS; i++) if (pads.connected[i] && (pads.held[i] >>> b) & 1) return true;
    return false;
  }

  // ------------------------------------------------------------ ingestion

  const mods = (e: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }): number =>
    MOD_KNOWN | (e.shiftKey ? MOD_SHIFT : 0) | (e.ctrlKey ? MOD_CTRL : 0) | (e.altKey ? MOD_ALT : 0) | (e.metaKey ? MOD_META : 0);

  function fillPointer(e: PointerEventLike): Float32Array {
    const s = clearScratch(q);
    s[P_TYPE] = pointerTypeCode(e.pointerType);
    s[P_X] = (e.clientX - rectLeft) * perPageX;
    s[P_Y] = (e.clientY - rectTop) * perPageY;
    s[P_BUTTONS] = buttonsToMask(e.buttons | 0);
    s[P_BUTTON] = e.button | 0;
    s[P_PRESSURE] = e.pressure ?? 0;
    s[P_TILT_X] = e.tiltX ?? 0;
    s[P_TILT_Y] = e.tiltY ?? 0;
    s[P_TWIST] = e.twist ?? 0;
    s[P_WIDTH] = e.width ?? 1;
    s[P_HEIGHT] = e.height ?? 1;
    s[P_PRIMARY] = e.isPrimary === false ? 0 : 1;
    s[P_MOVE_X] = e.movementX ?? 0;
    s[P_MOVE_Y] = e.movementY ?? 0;
    s[P_MODIFIERS] = mods(e);
    return s;
  }

  const runHooks = (kind: GestureKind, pointerType: PointerTypeName | '', key: string): void => {
    input.activationUsed = false;
    for (let i = 0; i < hooks.length; i++) hooks[i](kind, pointerType, key);
  };

  const fromUi = (e: { target?: unknown }): boolean => element !== null && e.target !== element && e.target !== undefined && isUiTarget(e.target, uiSelector);

  const onPointerDown: Listener = (e: PointerEventLike) => {
    if (fromUi(e)) return;
    refreshRect();
    if (capture && element?.setPointerCapture) { try { element.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ } }
    if (focusOnDown && element?.focus && doc && doc.activeElement !== element) { try { element.focus(focusOptions); } catch { /* not focusable */ } }
    fillPointer(e);
    push(q, EV_PTR_DOWN, e.pointerId, e.timeStamp, POINTER_FIELDS);
    runHooks('pointerdown', POINTER_TYPE_NAMES[pointerTypeCode(e.pointerType)], '');
  };

  const onPointerMove: Listener = (e: PointerEventLike) => {
    if (coalesced && typeof e.getCoalescedEvents === 'function') {
      const list = e.getCoalescedEvents();
      const n = list.length;
      // The last coalesced sample is the event itself.
      for (let i = 0; i < n - 1; i++) {
        const c = list[i];
        const s = clearScratch(q);
        s[0] = (c.clientX - rectLeft) * perPageX; s[1] = (c.clientY - rectTop) * perPageY; s[2] = c.pressure ?? 0;
        push(q, EV_PTR_SAMPLE, e.pointerId, c.timeStamp, 3);
      }
    }
    fillPointer(e);
    push(q, EV_PTR_MOVE, e.pointerId, e.timeStamp, POINTER_FIELDS);
  };

  const onPointerUp: Listener = (e: PointerEventLike) => {
    fillPointer(e);
    push(q, EV_PTR_UP, e.pointerId, e.timeStamp, POINTER_FIELDS);
    runHooks('pointerup', POINTER_TYPE_NAMES[pointerTypeCode(e.pointerType)], '');
  };

  const onPointerCancel: Listener = (e: PointerEventLike) => {
    clearScratch(q);
    push(q, EV_PTR_CANCEL, e.pointerId, e.timeStamp, 0);
  };

  const onPointerLeave: Listener = (e: PointerEventLike) => {
    clearScratch(q);
    push(q, EV_PTR_LEAVE, e.pointerId, e.timeStamp, 0);
  };

  const onWheel: Listener = (e: WheelEventLike) => {
    if (fromUi(e)) return;
    if (preventWheel && e.preventDefault) e.preventDefault();
    const unit = e.deltaMode === 1 ? WHEEL_LINE_PX : e.deltaMode === 2 ? (rectH > 0 ? rectH : 800) : 1;
    const s = clearScratch(q);
    s[0] = e.deltaX * unit; s[1] = e.deltaY * unit; s[2] = (e.deltaZ ?? 0) * unit; s[3] = e.ctrlKey ? 1 : 0;
    push(q, EV_WHEEL, 0, e.timeStamp, 4);
  };

  const onContextMenu: Listener = (e: { target?: unknown; timeStamp: number; preventDefault?(): void }) => {
    if (fromUi(e)) return;
    if (preventMenu && e.preventDefault) e.preventDefault();
    const s = clearScratch(q);
    s[0] = preventMenu ? 1 : 0;
    push(q, EV_CONTEXT_MENU, 0, e.timeStamp, 1);
  };

  const keyChar = (e: KeyEventLike): number => {
    const key = e.key;
    if (!key || e.ctrlKey || e.metaKey) return 0;
    const n = key.length;
    if (n === 1) return key.charCodeAt(0);
    if (n === 2) { const c = key.codePointAt(0) ?? 0; return c > 0xffff ? c : 0; }
    return 0;
  };

  const shouldPrevent = (k: number, e: KeyEventLike, ui: number): boolean =>
    !ui && !e.metaKey && (preventKeys === 'all' || (preventKeys === 'bound' && keyPrevent[k] === 1));

  const onKeyDown: Listener = (e: KeyEventLike) => {
    if (e.isComposing) return;
    const k = keyIndexOrRegister(e.code);
    if (k === 0) return;
    const ui = claims[0] > 0 || isUiTarget(e.target, uiSelector) ? 1 : 0;
    const s = clearScratch(q);
    s[0] = e.repeat ? 1 : 0; s[1] = keyChar(e); s[2] = mods(e); s[3] = ui;
    push(q, EV_KEY_DOWN, k, e.timeStamp, 4);
    if (shouldPrevent(k, e, ui) && e.preventDefault) e.preventDefault();
    if (!e.repeat && e.code !== 'Escape') runHooks('keydown', '', keyName(k));
  };

  const onKeyUp: Listener = (e: KeyEventLike) => {
    const k = keyIndexOrRegister(e.code);
    if (k === 0) return;
    const s = clearScratch(q);
    s[0] = mods(e);
    push(q, EV_KEY_UP, k, e.timeStamp, 1);
    if (shouldPrevent(k, e, isUiTarget(e.target, uiSelector) ? 1 : 0) && e.preventDefault) e.preventDefault();
  };

  const isWindowEvent = (e: { target?: unknown }): boolean => e.target === undefined || e.target === null || e.target === win;
  const onBlur: Listener = (e: { target?: unknown; timeStamp: number }) => {
    if (!isWindowEvent(e)) return;
    clearScratch(q);
    push(q, EV_BLUR, 0, e.timeStamp ?? perf(), 0);
  };
  const onFocus: Listener = (e: { target?: unknown; timeStamp: number }) => {
    if (!isWindowEvent(e)) return;
    clearScratch(q);
    push(q, EV_FOCUS, 0, e.timeStamp ?? perf(), 0);
  };
  const onVisibility: Listener = (e: { timeStamp: number }) => {
    const s = clearScratch(q);
    s[0] = !doc || doc.visibilityState !== 'hidden' ? 1 : 0;
    push(q, EV_VISIBILITY, 0, e.timeStamp ?? perf(), 1);
  };
  const onLockChange: Listener = (e: { timeStamp: number }) => {
    const s = clearScratch(q);
    s[0] = doc && element && doc.pointerLockElement === element ? 1 : 0;
    push(q, EV_LOCK_CHANGE, 0, e.timeStamp ?? perf(), 1);
  };
  const pushLockError = (code: number, time: number): void => {
    const s = clearScratch(q);
    s[0] = code;
    push(q, EV_LOCK_ERROR, 0, time, 1);
  };
  const onLockError: Listener = (e: { timeStamp: number }) => {
    // A promise-returning request reports through its rejection, which names the cause;
    // the event may come before it (ignored while pending) or after it (ignored once).
    if (lockPending) return;
    if (lockEventAfterRejection) { lockEventAfterRejection = false; return; }
    input.lockErrorName = 'pointerlockerror'; input.lockErrorMessage = '';
    pushLockError(LOCK_ERR_OTHER, e.timeStamp ?? perf());
  };
  let textFocusState = false;
  const setTextFocus = (focused: boolean, time: number): void => {
    if (focused === textFocusState) return;
    textFocusState = focused;
    const s = clearScratch(q);
    s[0] = focused ? 1 : 0;
    push(q, EV_TEXT_FOCUS, 0, time, 1);
  };
  const onFocusIn: Listener = (e: { target?: unknown; timeStamp: number }) => {
    setTextFocus(e.target !== element && isUiTarget(e.target, uiSelector), e.timeStamp ?? perf());
  };
  const onFocusOut: Listener = (e: { relatedTarget?: unknown; timeStamp: number }) => {
    setTextFocus(e.relatedTarget !== element && isUiTarget(e.relatedTarget, uiSelector), e.timeStamp ?? perf());
  };
  const onPadConnected: Listener = () => { pads.known = true; };
  const onResize: Listener = () => { refreshRect(); };

  function refreshRect(): void {
    const dpr = win && typeof win.devicePixelRatio === 'number' && win.devicePixelRatio > 0 ? win.devicePixelRatio : 1;
    let w = rectW, h = rectH;
    if (element) {
      const r = element.getBoundingClientRect();
      const { offsetWidth, offsetHeight, clientWidth = offsetWidth, clientHeight = offsetHeight } = element;
      // A scale changes the rectangle, not the element's own sizes. Less than a pixel between them is their rounding.
      perPageX = offsetWidth !== undefined && r.width > 0 && Math.abs(r.width - offsetWidth) >= 1 ? offsetWidth / r.width : 1;
      perPageY = offsetHeight !== undefined && r.height > 0 && Math.abs(r.height - offsetHeight) >= 1 ? offsetHeight / r.height : 1;
      // Positions and sizes start inside the border. An unscaled element keeps the fraction its rectangle has.
      rectLeft = r.left + (element.clientLeft ?? 0) / perPageX;
      rectTop = r.top + (element.clientTop ?? 0) / perPageY;
      w = perPageX !== 1 ? clientWidth! : offsetWidth === undefined ? r.width : Math.max(0, r.width - (offsetWidth - clientWidth!));
      h = perPageY !== 1 ? clientHeight! : offsetHeight === undefined ? r.height : Math.max(0, r.height - (offsetHeight - clientHeight!));
    }
    if (w !== rectW || h !== rectH || dpr !== rectDpr) {
      rectW = w; rectH = h; rectDpr = dpr;
      const s = clearScratch(q);
      s[0] = w; s[1] = h; s[2] = dpr;
      push(q, EV_RESIZE, 0, perf(), 3);
    }
  }

  // ------------------------------------------------------------ pointer lock and full screen

  // Decided here, where the message is known, so replays (which keep only the code) agree.
  const BLOCKED_MESSAGE = /sandbox|allow-pointer-lock|permission|policy|not allowed|denied/i;
  const classifyLockError = (e: unknown): number => {
    const o = e && typeof e === 'object' ? e as { name?: unknown; message?: unknown } : null;
    const name = o ? String(o.name ?? '') : '';
    if (name === 'SecurityError') return BLOCKED_MESSAGE.test(String(o?.message ?? '')) ? LOCK_ERR_BLOCKED : LOCK_ERR_SECURITY;
    return name === 'NotSupportedError' ? LOCK_ERR_NOT_SUPPORTED : LOCK_ERR_OTHER;
  };
  const noteLockError = (e: unknown): void => {
    const o = e && typeof e === 'object' ? e as { name?: unknown; message?: unknown } : null;
    input.lockErrorName = o ? String(o.name ?? 'Error') : String(e);
    input.lockErrorMessage = o ? String(o.message ?? '') : '';
  };
  const onLockResolved = (): void => { lockPending = false; };
  const onLockRejected = (e: unknown): void => {
    lockPending = false;
    lockEventAfterRejection = true;
    noteLockError(e);
    const code = classifyLockError(e);
    if (code === LOCK_ERR_NOT_SUPPORTED && lockUnadjusted && element?.requestPointerLock) {
      // unadjustedMovement is not available here: ask again for plain movement, and from now on.
      lockUnadjusted = false;
      unadjustedRefused = true;
      issueLock(false);
      return;
    }
    pushLockError(code, perf());
  };
  function issueLock(unadjusted: boolean): void {
    let r: Promise<void> | void;
    try {
      r = unadjusted ? element!.requestPointerLock!(unadjustedOptions) : element!.requestPointerLock!();
    } catch (e) {
      noteLockError(e);
      pushLockError(classifyLockError(e), perf());
      return;
    }
    lockEventAfterRejection = false;
    if (r && typeof (r as Promise<void>).then === 'function') {
      lockPending = true;
      lockUnadjusted = unadjusted;
      (r as Promise<void>).then(onLockResolved, onLockRejected);
    }
  }

  // ------------------------------------------------------------ frame

  function applyEvents(): void {
    const d = q.data;
    for (let i = 0; i < q.count; i++) {
      const kind = q.kind[i], code = q.code[i], o = i * PAYLOAD;
      kb.clock[0] = q.time[i];
      ptr.clock[0] = q.time[i];
      switch (kind) {
        case EV_KEY_DOWN:
          reconcileModifiers(kb, d[o + 2]);
          applyKeyDown(kb, code, d[o + 1], d[o + 3]);
          break;
        case EV_KEY_UP:
          applyKeyUp(kb, code);
          reconcileModifiers(kb, d[o]);
          break;
        case EV_PTR_DOWN: case EV_PTR_MOVE: case EV_PTR_UP:
          reconcileModifiers(kb, d[o + P_MODIFIERS]);
          applyPointer(ptr, kind === EV_PTR_DOWN ? 'down' : kind === EV_PTR_MOVE ? 'move' : 'up', code, d, o);
          break;
        case EV_PTR_SAMPLE: applyPointerSample(ptr, code, d, o); break;
        case EV_PTR_CANCEL: applyPointerCancel(ptr, code); break;
        case EV_PTR_LEAVE: applyPointerLeave(ptr, code); break;
        case EV_WHEEL:
          if (d[o + 3]) ptr.zoom -= d[o + 1] * 0.01;
          else { ptr.wheelX += d[o]; ptr.wheelY += d[o + 1]; ptr.wheelZ += d[o + 2]; }
          break;
        case EV_BLUR:
          input.focused = false;
          releaseAllKeys(kb);
          cancelAllPointers(ptr);
          break;
        case EV_FOCUS: input.focused = true; break;
        case EV_VISIBILITY:
          input.visible = d[o] === 1;
          if (!input.visible) { releaseAllKeys(kb); cancelAllPointers(ptr); }
          break;
        case EV_LOCK_CHANGE:
          input.locked = d[o] === 1;
          if (input.locked) { input.lockError = ''; input.lockEverSucceeded = true; }
          break;
        case EV_LOCK_ERROR: input.lockError = LOCK_NAMES[d[o]] ?? 'other'; stats.lockErrors++; break;
        case EV_RESIZE:
          input.width = d[o]; input.height = d[o + 1]; input.dpr = d[o + 2] || 1;
          setPointerArea(ptr, input.width, input.height, input.dpr);
          break;
        case EV_CONTEXT_MENU: if (!d[o]) releaseMouseButtons(ptr); break;
        case EV_TEXT_FOCUS: input.textFocused = d[o] === 1; break;
        case EV_RESET: resetDevices(false); break;
        case EV_SYNC_KEY: syncKey(kb, code, d[o]); break;
        case EV_SYNC_POINTER: syncPointer(ptr, code, d, o); break;
      }
    }
    stats.events = q.count;
    stats.eventsTotal += q.count;
    q.count = 0;
  }

  function writeControls(): void {
    const c = controls, e = frameEdges;
    c.fill(0);
    e.fill(0);
    input.keyboardBlocked = input.textFocused || claims[0] > 0;
    input.pointerBlocked = claims[1] > 0;
    input.padBlocked = claims[2] > 0;
    if (!input.keyboardBlocked) {
      for (let k = 0; k < KEY_CAPACITY; k++) {
        if (kb.owner[k]) continue;
        const pc = kb.pressCount[k], rc = kb.releaseCount[k];
        if (kb.down[k] || pc) c[k] = 1;
        if (pc) e[k] |= CONTROL_PRESSED;
        if (rc) e[k] |= CONTROL_RELEASED;
      }
    }
    if (!input.pointerBlocked) {
      const m = ptr.mouse;
      if (m >= 0) {
        const held = ptr.buttons[m], pr = ptr.pressed[m], rl = ptr.released[m];
        for (let b = 0; b < MOUSE_BUTTONS; b++) {
          const id = CTRL_MOUSE_BASE + b;
          if (((held | pr) >> b) & 1) c[id] = 1;
          if ((pr >> b) & 1) e[id] |= CONTROL_PRESSED;
          if ((rl >> b) & 1) e[id] |= CONTROL_RELEASED;
        }
        c[CTRL_MOUSE_X] = ptr.moveX[m];
        c[CTRL_MOUSE_Y] = -ptr.moveY[m];
      }
      let contact = 0, began = 0, lifted = 0;
      for (let s = 0; s < ptr.capacity; s++) {
        if (!ptr.used[s] || ptr.owner[s]) continue;
        if (ptr.type[s] === POINTER_MOUSE) {
          if ((ptr.buttons[s] | ptr.pressed[s]) & 1) contact = 1;
          if (ptr.pressed[s] & 1) began = 1;
          if (ptr.released[s] & 1) lifted = 1;
        } else {
          if (ptr.contact[s] || ptr.began[s]) contact = 1;
          if (ptr.began[s]) began = 1;
          if (ptr.lifted[s]) lifted = 1;
        }
      }
      c[CTRL_POINTER] = contact;
      e[CTRL_POINTER] = (began ? CONTROL_PRESSED : 0) | (lifted ? CONTROL_RELEASED : 0);
      const sx = ptr.wheelX / WHEEL_NOTCH_PX, sy = ptr.wheelY / WHEEL_NOTCH_PX;
      c[CTRL_WHEEL_X] = sx; c[CTRL_WHEEL_Y] = -sy;
      if (sy < 0) { c[CTRL_WHEEL_UP] = -sy; e[CTRL_WHEEL_UP] = CONTROL_PRESSED | CONTROL_RELEASED; }
      if (sy > 0) { c[CTRL_WHEEL_DOWN] = sy; e[CTRL_WHEEL_DOWN] = CONTROL_PRESSED | CONTROL_RELEASED; }
      if (sx < 0) { c[CTRL_WHEEL_LEFT] = -sx; e[CTRL_WHEEL_LEFT] = CONTROL_PRESSED | CONTROL_RELEASED; }
      if (sx > 0) { c[CTRL_WHEEL_RIGHT] = sx; e[CTRL_WHEEL_RIGHT] = CONTROL_PRESSED | CONTROL_RELEASED; }
    }
    if (!input.padBlocked) {
      const any = padButtonControl(-1, 0);
      for (let i = 0; i < MAX_PADS; i++) {
        if (!pads.connected[i] && !pads.released[i]) continue;
        const bo = i * PAD_BUTTON_SLOTS, ao = i * PAD_AXIS_SLOTS;
        const held = pads.held[i], pr = pads.pressed[i], rl = pads.released[i], std = pads.standard[i];
        const base = padButtonControl(i, 0);
        for (let b = 0; b < PAD_BUTTON_SLOTS; b++) {
          const isTrigger = std && (b === PAD_LT || b === PAD_RT);
          const v = isTrigger ? pads.buttons[bo + b] : (held >>> b) & 1;
          const ed = ((pr >>> b) & 1 ? CONTROL_PRESSED : 0) | ((rl >>> b) & 1 ? CONTROL_RELEASED : 0);
          c[base + b] = v;
          e[base + b] = ed;
          if (v > c[any + b]) c[any + b] = v;
          e[any + b] |= ed;
        }
        const abase = padAxisControl(i, 0), aany = padAxisControl(-1, 0);
        for (let a = 0; a < PAD_AXIS_SLOTS; a++) {
          let v = pads.axes[ao + a];
          if (std && (a === 1 || a === 3)) v = -v;
          c[abase + a] = v;
          const cur = c[aany + a];
          if ((v < 0 ? -v : v) > (cur < 0 ? -cur : cur)) c[aany + a] = v;
        }
      }
    }
  }

  function updateMouseView(): void {
    const m = ptr.mouse;
    mouse.present = m >= 0;
    if (m >= 0) {
      mouse.x = ptr.x[m]; mouse.y = ptr.y[m]; mouse.ndcX = ptr.ndcX[m]; mouse.ndcY = ptr.ndcY[m];
      mouse.dx = ptr.dx[m]; mouse.dy = ptr.dy[m]; mouse.moveX = ptr.moveX[m]; mouse.moveY = ptr.moveY[m];
      mouse.inside = ptr.inside[m] === 1;
    } else {
      mouse.dx = 0; mouse.dy = 0; mouse.moveX = 0; mouse.moveY = 0; mouse.inside = false;
    }
    mouse.scrollX = ptr.wheelX; mouse.scrollY = ptr.wheelY;
    mouse.stepsX = ptr.wheelX / WHEEL_NOTCH_PX; mouse.stepsY = ptr.wheelY / WHEEL_NOTCH_PX;
    mouse.zoom = ptr.zoom;
  }

  function writePrelude(rec: Recorder): void {
    beginBlock(rec, TAG_PRELUDE, input.time);
    const s = q.scratch;
    s.fill(0);
    // Distinguish a previous frame at timestamp zero from a recording started before frame one.
    writeEvent(rec, EV_RESET, input.frame ? 1 : 0, input.time, s, 0);
    s[0] = input.width; s[1] = input.height; s[2] = input.dpr;
    writeEvent(rec, EV_RESIZE, 0, input.time, s, 0);
    s.fill(0);
    writeEvent(rec, input.focused ? EV_FOCUS : EV_BLUR, 0, input.time, s, 0);
    s[0] = input.visible ? 1 : 0; writeEvent(rec, EV_VISIBILITY, 0, input.time, s, 0);
    s[0] = input.textFocused ? 1 : 0; writeEvent(rec, EV_TEXT_FOCUS, 0, input.time, s, 0);
    s[0] = input.locked ? 1 : 0; writeEvent(rec, EV_LOCK_CHANGE, 0, input.time, s, 0);
    for (let k = 0; k < KEY_CAPACITY; k++) {
      if (!kb.down[k]) continue;
      s[0] = kb.owner[k];
      writeEvent(rec, EV_SYNC_KEY, k, input.time, s, 0);
    }
    for (let p = 0; p < ptr.capacity; p++) {
      if (!ptr.used[p] || ptr.ended[p]) continue;
      s.fill(0);
      s[P_TYPE] = ptr.type[p]; s[P_X] = ptr.x[p]; s[P_Y] = ptr.y[p]; s[P_BUTTONS] = ptr.buttons[p];
      s[P_PRESSURE] = ptr.pressure[p]; s[P_TILT_X] = ptr.tiltX[p]; s[P_TILT_Y] = ptr.tiltY[p]; s[P_TWIST] = ptr.twist[p];
      s[P_WIDTH] = ptr.width[p]; s[P_HEIGHT] = ptr.height[p]; s[P_PRIMARY] = ptr.primary[p];
      // Sync records reuse the button, modifiers and movement fields for the owner, slot and press origin.
      s[P_BUTTON] = ptr.owner[p]; s[P_MODIFIERS] = p + 1;
      s[P_MOVE_X] = ptr.downX[p]; s[P_MOVE_Y] = ptr.downY[p];
      writeEvent(rec, EV_SYNC_POINTER, ptr.id[p], ptr.downTime[p], s, 0);
    }
    for (let i = 0; i < MAX_PADS; i++) writePad(rec, pads, i, true);
    endBlock(rec, input.frame ? writeHistory(rec, historyFields(processors, fixedStep ? pendingEdges : undefined)) : 0);
  }

  /** Keep restored pads and pending tick edges during the prelude's RESET event. */
  function resetDevices(withPads = true): void {
    resetKeyboard(kb);
    resetPointers(ptr);
    if (withPads) {
      resetPads(pads);
      pendingEdges.fill(0);
      controlEdges.fill(0);
    }
    input.focused = false; input.visible = true; input.textFocused = false; input.locked = false; input.lockError = '';
    setPointerArea(ptr, input.width, input.height, input.dpr);
  }

  const flagBytes = new Float32Array(8);
  const hashViews: Uint8Array[] = [
    kb.down, ptr.used, ptr.type, ptr.buttons, ptr.pressed, ptr.released, ptr.contact, ptr.began, ptr.lifted, ptr.ended,
    pads.connected, pads.standard, frameEdges,
    ...[ptr.id, ptr.x, ptr.y, ptr.moveX, ptr.moveY, ptr.pressure, pads.axes, pads.buttons, pads.held, controls, flagBytes]
      .map(a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength)),
  ];

  function stateHash(actions = true): number {
    const f = flagBytes;
    f[0] = input.focused ? 1 : 0; f[1] = input.visible ? 1 : 0; f[2] = input.textFocused ? 1 : 0; f[3] = input.locked ? 1 : 0;
    f[4] = input.width; f[5] = input.height; f[6] = LOCK_NAMES.indexOf(input.lockError); f[7] = kb.held;
    let h = FNV_OFFSET | 0;
    for (let v = 0; v < hashViews.length; v++) {
      const b = hashViews[v];
      for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], FNV_PRIME);
    }
    if (actions) for (let p = 0; p < processors.length; p++) {
      const views = actionHistory.get(processors[p])?.hashViews;
      if (!views) continue;
      for (let v = 0; v < views.length; v++) {
        const b = views[v];
        for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], FNV_PRIME);
      }
    }
    // 30 bits: always a small integer, so returning it never allocates; 0 means "unchecked".
    return (h & 0x3fffffff) || 1;
  }

  function startReplayBlock(): boolean {
    const rp = replayer!;
    if (rp.done) {
      if (!replayLoop) { finishReplay(); return false; }
      rewindReplayer(rp);
      applyPreludeIfAny();
    }
    stats.ignored += q.count;
    q.count = 0;
    if (!readBlock(rp, q, pads)) { finishReplay(); return false; }
    return true;
  }

  function applyPreludeIfAny(): void {
    const rp = replayer!;
    resetDevices();
    for (let i = 0; i < processors.length; i++) processors[i].reset?.();
    replayHasTime = false;
    if (peekTag(rp) !== TAG_PRELUDE) return;
    q.count = 0;
    readBlock(rp, q, pads, rp.version >= 2 ? historyFields(processors, fixedStep ? pendingEdges : undefined) : undefined);
    input.time = rp.now;
    // Older recordings did not use the reset code. A nonzero time still identifies a prior frame.
    replayHasTime = rp.now !== 0 || (q.count > 0 && q.kind[0] === EV_RESET && q.code[0] === 1);
    applyEvents();
    processPads(pads);
    clearPadEdges(pads);
    beginKeyboardFrame(kb);
    beginPointerFrame(ptr);
    pads.rawDirty.fill(0);
  }

  function finishReplay(): void {
    const cb = replayEnd;
    replayer = null; replayEnd = null;
    input.replaying = false;
    resetDevices();
    for (let i = 0; i < processors.length; i++) processors[i].reset?.();
    pushInitialState();
    if (cb) cb();
  }

  function beginFrame(now?: number): void {
    // performance.now() called directly stays an unboxed double in optimised code; through a closure it may be boxed.
    const t0 = !timing ? 0 : injectedNow === null && hasPerformance ? performance.now() : perf();
    let frameNow = now ?? (timing ? t0 : perf());
    beginKeyboardFrame(kb);
    beginPointerFrame(ptr);
    let hasPrevious = stats.frame !== 0;
    if (input.replaying && startReplayBlock()) {
      hasPrevious = replayHasTime;
      replayHasTime = true;
      frameNow = replayer!.now;
      input.replayFrame++;
      stats.replayFrame = input.replayFrame;
    } else {
      // Pads are normally announced by gamepadconnected; while none is known, look once
      // in a while too (getGamepads() allocates its array, so not every frame).
      if (!pads.known && padProbe > 0 && stats.frame > 0 && stats.frame % padProbe === 0) probePads();
      pollPads(pads, nav);
    }
    const prev = input.time;
    input.time = frameNow;
    let dt = hasPrevious ? (frameNow - prev) * 0.001 : 0;
    if (!(dt > 0)) dt = 0; else if (dt > 0.1) dt = 0.1;
    input.dt = dt;
    input.frame++;
    stats.frame = input.frame;

    if (recorder) {
      beginBlock(recorder, 2, frameNow);
      for (let i = 0; i < q.count; i++) writeEvent(recorder, q.kind[i], q.code[i], q.time[i], q.data, i * PAYLOAD);
      for (let i = 0; i < MAX_PADS; i++) if (pads.rawDirty[i]) writePad(recorder, pads, i, false);
    }
    stats.dropped = q.dropped; stats.droppedSamples = q.droppedSamples + ptr.samples.dropped;
    stats.queueHighWater = q.highWater;
    applyEvents();
    processPads(pads);
    pads.rawDirty.fill(0);
    writeControls();
    updateMouseView();
    countPointers(ptr);
    padView.count = pads.count;
    for (let i = 0; i < processors.length; i++) processors[i].update(input);
    if (fixedStep) for (let i = 0; i < CONTROL_COUNT; i++) pendingEdges[i] |= frameEdges[i];

    if (recorder) {
      endBlock(recorder, stateHash());
      stats.recordBytes = recorder.length;
      stats.recordFull = recorder.full;
    }
    // Version 1 hashes covered devices and controls only.
    if (input.replaying && replayer && replayer.hash !== 0 && stateHash(replayer.version >= 2) !== replayer.hash) stats.replayMismatches++;

    stats.coalesced = ptr.coalesced;
    stats.coalescedTotal += ptr.coalesced;
    stats.samples = ptr.samples.count;
    stats.activePointers = ptr.active;
    stats.touches = ptr.touches;
    stats.gamepads = pads.count;
    stats.keysHeld = kb.held;
    stats.locked = input.locked;
    stats.focused = input.focused;
    stats.visible = input.visible;
    stats.textFocused = input.textFocused;
    stats.claims = (claims[0] > 0 ? CLAIM_KEYBOARD : 0) | (claims[1] > 0 ? CLAIM_POINTER : 0) | (claims[2] > 0 ? CLAIM_GAMEPAD : 0);
    if (timing) {
      stats.cpuMs = (injectedNow === null && hasPerformance ? performance.now() : perf()) - t0;
      stats.cpuMean += (stats.cpuMs - stats.cpuMean) * (stats.frame < 240 ? 1 / stats.frame : 1 / 240);
    }
  }

  function beginTick(): void {
    if (!fixedStep) return;
    controlEdges.set(pendingEdges);
    pendingEdges.fill(0);
    for (let i = 0; i < processors.length; i++) processors[i].tick?.();
  }

  // ------------------------------------------------------------ object

  const input: Input = {
    keyboard, mouse, pointers: ptr, pads: padView, controls, controlEdges, frameEdges, stats, keyPrevent, queue: q, fixedStep, element,
    time: 0, dt: 0, frame: 0, focused: false, visible: true, textFocused: false,
    width: rectW, height: rectH, dpr: 1,
    locked: false, lockError: '', lockErrorName: '', lockErrorMessage: '', lockEverSucceeded: false,
    keyboardBlocked: false, pointerBlocked: false, padBlocked: false, activationUsed: false,
    replaying: false, recording: false, replayFrame: 0,
    beginFrame, beginTick,
    claim(what) {
      const mask = claimBits(what);
      if (mask & CLAIM_KEYBOARD) claims[0]++;
      if (mask & CLAIM_POINTER) claims[1]++;
      if (mask & CLAIM_GAMEPAD) claims[2]++;
    },
    release(what) {
      const mask = claimBits(what);
      if (mask & CLAIM_KEYBOARD && claims[0] > 0) claims[0]--;
      if (mask & CLAIM_POINTER && claims[1] > 0) claims[1]--;
      if (mask & CLAIM_GAMEPAD && claims[2] > 0) claims[2]--;
    },
    claimed(what) {
      const mask = claimBits(what);
      return (mask & CLAIM_KEYBOARD && claims[0] > 0) || (mask & CLAIM_POINTER && claims[1] > 0) || (mask & CLAIM_GAMEPAD && claims[2] > 0) ? true : false;
    },
    onGesture(hook) { hooks.push(hook); },
    requestPointerLock(unadjusted = true) {
      if (input.replaying) return false;
      if (!element || typeof element.requestPointerLock !== 'function') {
        input.lockErrorName = 'NotAvailable'; input.lockErrorMessage = '';
        pushLockError(LOCK_ERR_UNAVAILABLE, perf());
        return false;
      }
      stats.lockRequests++;
      issueLock(unadjusted && !unadjustedRefused);
      return true;
    },
    exitPointerLock() {
      if (doc && element && doc.pointerLockElement === element && doc.exitPointerLock) doc.exitPointerLock();
    },
    requestFullscreen(target) {
      const t = target ?? element;
      if (input.replaying || !t || typeof t.requestFullscreen !== 'function') return false;
      input.activationUsed = true;
      try {
        const r = t.requestFullscreen();
        if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(() => {});
      } catch { return false; }
      return true;
    },
    record(rec) {
      recorder = rec;
      input.recording = true;
      writePrelude(rec);
    },
    stopRecording() { recorder = null; input.recording = false; },
    replay(bytes, opts = {}) {
      replayer = createReplayer(bytes);
      replayLoop = opts.loop ?? false;
      replayEnd = opts.onEnd ?? null;
      input.replaying = true;
      input.replayFrame = 0;
      q.count = 0;
      applyPreludeIfAny();
    },
    stopReplay() { if (replayer) { replayEnd = null; finishReplay(); } },
    stateHash,
    setArea(width, height, dpr = 1) {
      rectW = width; rectH = height; rectDpr = dpr;
      const s = clearScratch(q);
      s[0] = width; s[1] = height; s[2] = dpr;
      push(q, EV_RESIZE, 0, perf(), 3);
    },
    refreshRect,
    addProcessor(p) {
      processors.push(p);
      processors.sort((a, b) => a.order - b.order);
    },
    removeProcessor(p) {
      const i = processors.indexOf(p);
      if (i >= 0) processors.splice(i, 1);
    },
    defineControl(name, count) {
      if (named.has(name)) throw new EngineError(`input: control '${name}' is already defined`);
      if (nextControl + count > CTRL_TOUCH_BASE + TOUCH_CONTROL_SLOTS) throw new EngineError('input: no room for more named controls');
      const id = nextControl;
      nextControl += count;
      named.set(name, id);
      namedSize.set(name, count);
      (input as { controlsVersion: number }).controlsVersion++;
      return id;
    },
    controlByName(name) { return named.get(name) ?? -1; },
    controlSize(name) { return namedSize.get(name) ?? 0; },
    controlsVersion: 0,
    resetState() { resetDevices(); },
    detach,
  };

  // ------------------------------------------------------------ attach

  const listeners: [ListenerTarget, string, Listener, AddEventListenerOptions | boolean][] = [];
  const on = (t: ListenerTarget | null, type: string, fn: Listener, opts: AddEventListenerOptions | boolean = false): void => {
    if (!t) return;
    t.addEventListener(type, fn, opts);
    listeners.push([t, type, fn, opts]);
  };

  let releaseTouch: (() => void) | null = null;
  if (element) {
    on(element, 'pointerdown', onPointerDown);
    on(element, 'pointermove', onPointerMove);
    on(element, 'pointerup', onPointerUp);
    on(element, 'pointercancel', onPointerCancel);
    on(element, 'pointerleave', onPointerLeave);
    on(element, 'wheel', onWheel, { passive: false });
    on(element, 'contextmenu', onContextMenu);
    if (options.touchAction ?? true) {
      const st = element.style;
      if (st) {
        releaseTouch = holdTouchAction(element as unknown as HTMLElement);
        st.setProperty('user-select', 'none');
        st.setProperty('-webkit-user-select', 'none');
        st.setProperty('-webkit-touch-callout', 'none');
        st.setProperty('-webkit-tap-highlight-color', 'transparent');
      }
    }
    if (focusOnDown && element.hasAttribute && element.setAttribute && !element.hasAttribute('tabindex')) {
      element.setAttribute('tabindex', '-1');
      element.style?.setProperty('outline', 'none');
    }
    const factory = options.resizeObserver !== undefined ? options.resizeObserver
      : typeof ResizeObserver !== 'undefined' ? (cb: () => void) => new ResizeObserver(cb) : null;
    if (factory) { ro = factory(() => refreshRect()); ro.observe(element); }
  }
  on(win, 'keydown', onKeyDown);
  on(win, 'keyup', onKeyUp);
  on(win, 'blur', onBlur);
  on(win, 'focus', onFocus);
  on(win, 'resize', onResize);
  on(win, 'scroll', onResize, { capture: true, passive: true });
  on(win, 'gamepadconnected', onPadConnected);
  on(doc, 'visibilitychange', onVisibility);
  on(doc, 'pointerlockchange', onLockChange);
  on(doc, 'pointerlockerror', onLockError);
  on(doc, 'focusin', onFocusIn);
  on(doc, 'focusout', onFocusOut);

  /** Size, focus, visibility and text focus as the DOM reports them now (at attach and after a replay). */
  function pushInitialState(): void {
    const t = perf();
    const s = clearScratch(q);
    s[0] = rectW; s[1] = rectH; s[2] = rectDpr;
    push(q, EV_RESIZE, 0, t, 3);
    if (doc) {
      clearScratch(q);
      push(q, doc.hasFocus && doc.hasFocus() ? EV_FOCUS : EV_BLUR, 0, t, 0);
      clearScratch(q)[0] = doc.visibilityState === 'hidden' ? 0 : 1;
      push(q, EV_VISIBILITY, 0, t, 1);
      textFocusState = doc.activeElement !== element && isUiTarget(doc.activeElement, uiSelector);
      clearScratch(q)[0] = textFocusState ? 1 : 0;
      push(q, EV_TEXT_FOCUS, 0, t, 1);
    } else if (win === null) {
      // No DOM: a headless input is focused unless told otherwise.
      clearScratch(q);
      push(q, EV_FOCUS, 0, t, 0);
    }
  }

  // Initial state, applied by the first beginFrame().
  if (element) refreshRect();
  pushInitialState();
  function probePads(): void {
    if (!nav || pads.unavailable || typeof nav.getGamepads !== 'function') return;
    try {
      const list = nav.getGamepads();
      for (let i = 0; i < list.length; i++) if (list[i]) pads.known = true;
    } catch { pads.unavailable = true; }
  }
  probePads();

  function detach(): void {
    for (const [t, type, fn, opts] of listeners) t.removeEventListener(type, fn, opts);
    listeners.length = 0;
    if (ro) { ro.disconnect(); ro = null; }
    releaseTouch?.();
    releaseTouch = null;
    input.exitPointerLock();
  }

  return input;
}

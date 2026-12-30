// Named actions over the control snapshot: buttons, 1D axes and 2D axes bound
// to any mix of controls, with composites, modifiers, per-binding processing,
// interactions, layered contexts with consumption, run-time rebinding with
// conflict detection, and bindings saved as small JSON.
//
//   const map  = createActionMap(input)
//   const play = map.context('gameplay')
//   const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false })
//   const move = map.action('move', { kind: 'axis2', context: play, bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'PadLStick'] })
//   const jump = map.action('jump', { context: play, bindings: ['Space', 'PadA'] })
//   // per frame, after input.beginFrame(now):
//   if (jump.pressed) …; const mx = move.x, my = move.y; menu.enabled = true
//
// Actions and contexts are objects of their map: their getters read the map's arrays by index on every call, so the
// arrays can grow (a new action replaces them) without an object going stale. Actions are never removed.
//
// Evaluation happens inside input.beginFrame() (the map is an input processor),
// over typed arrays compiled from the bindings whenever they change.
//
// Contexts are evaluated from the highest priority down. A binding that is
// active consumes its controls for lower contexts; an exclusive context blocks
// everything below it; `block` blocks device classes below it. A modified
// binding (Control+KeyS) that fires consumes its key for the rest of its own
// context too, so a plain KeyS binding does not fire with it. A button binding
// fires only for a press it saw begin while its context was enabled and the
// control was not taken by a higher context, so the key that opens a menu
// does not also trigger the menu's own binding on the next frame.

import { EngineError } from '../core/assert.ts';
import {
  CLASS_GAMEPAD, CLASS_KEYBOARD, CLASS_POINTER, CONTROL_COUNT, CONTROL_PRESSED, CONTROL_RELEASED, CTRL_MOUSE_BASE,
  CTRL_WHEEL_DOWN, CTRL_WHEEL_LEFT, CTRL_WHEEL_RIGHT, CTRL_WHEEL_UP, KEY_CAPACITY, MAX_PADS, MOUSE_BUTTONS, PAD_AXIS_NAMES,
  PAD_AXIS_SLOTS, PAD_BUTTON_NAMES, PAD_BUTTON_SLOTS, controlClass, deviceMaskOf, isModifierKey, keyName, keyOf, padAxisControl,
  padButtonControl, virtualModifierOf, type DeviceName, type KeyName,
} from './codes.ts';
import { READ_HALF_NEG, READ_HALF_POS, READ_VECTOR, parseBinding, type ParsedBinding } from './binding-spec.ts';
import type { Input, InputProcessor } from './input.ts';
import { actionHistory } from './recorder.ts';

const ACTION_BUTTON = 0;
const ACTION_AXIS = 1;
const ACTION_AXIS2 = 2;
const KIND_NAMES: readonly ActionKind[] = ['button', 'axis', 'axis2'];
export type ActionKind = 'button' | 'axis' | 'axis2';
export type Interaction = 'press' | 'tap' | 'doubleTap' | 'hold' | 'longPress';

/** Action edge bits. */
const EDGE_PRESSED = 1;
const EDGE_RELEASED = 2;
const EDGE_TAP = 4;
const EDGE_DOUBLE_TAP = 8;
const EDGE_LONG_PRESS = 16;

const MODE_PRESS = 0, MODE_TAP = 1, MODE_DOUBLE = 2, MODE_HOLD = 3, MODE_LONG = 4;
const MODES: Record<Interaction, number> = { press: MODE_PRESS, tap: MODE_TAP, doubleTap: MODE_DOUBLE, hold: MODE_HOLD, longPress: MODE_LONG };

export interface ContextOptions {
  /** Higher runs first and can consume or block lower contexts (default 0). */
  priority?: number;
  /** Lower contexts receive nothing while this one is enabled (a modal menu). */
  exclusive?: boolean;
  /** Devices lower contexts stop receiving, e.g. a text-entry context blocks ['keyboard']. */
  block?: readonly DeviceName[];
  /** Active bindings take their controls from lower contexts (default true). */
  consume?: boolean;
  /** Contexts that can be enabled together share a group; conflicts are reported within a group (default 0). */
  group?: number;
  enabled?: boolean;
}

export interface ActionOptions {
  kind?: ActionKind;
  /** A context of the same map (default: the context called 'default', made with priority 0 when first needed). */
  context?: ActionContext;
  /** Initial bindings, used as this action's defaults for saving and restoring user changes. */
  bindings?: readonly BindingItem[];
  /** What `held` and `pressed` mean for this action (default 'press'). `tapped`, `doubleTapped` and `longPressed` work for every action. */
  interaction?: Interaction;
  /** Seconds: longest press that counts as a tap (0.25), longest gap for a double tap (0.3), hold and long-press time (0.5). */
  tapTime?: number;
  doubleTapTime?: number;
  holdTime?: number;
  /** Axis actions are `held` from this magnitude (0.5). */
  actuation?: number;
}

export interface BindingOptions {
  scale?: number;
  /** Negate a 1D value, or both components of a 2D value. */
  invert?: boolean;
  invertX?: boolean;
  invertY?: boolean;
  /** Axial (1D) or radial (2D) dead zone applied by this binding, with rescaling (default 0). */
  deadZone?: number;
  /** Analogue value from which a button binding is active (0.5). */
  pressPoint?: number;
  /** 2d() composites: keep diagonals at length 1 (default true). */
  normalize?: boolean;
}

export type BindingItem = string | ({ s: string } & BindingOptions);
export interface SavedBindings { v: 1; actions: Record<string, BindingItem[]> }

export interface Conflict {
  action: Action;
  slot: number;
  spec: string;
  /** The control both bindings use. */
  control: string;
}

export type ConflictPolicy = 'allow' | 'reject' | 'swap' | 'replace';

export interface RebindResult {
  ok: boolean;
  spec: string;
  /** What the new binding collided with, as it was before the call. */
  conflicts: Conflict[];
  /**
   * The entries of `conflicts` whose binding was deleted, not rewritten (a plain binding under `replace`, or a swap
   * that had nothing to give it). `[]` when nothing was deleted, and on failure.
   */
  removed: Conflict[];
  error?: string;
}

export interface CaptureOptions {
  /** Replace one part of a composite: 0..3 for 2d (up, down, left, right), 0..1 for 1d. */
  part?: number;
  /** Devices to listen to (default keyboard, pointer and gamepad). */
  devices?: readonly DeviceName[];
  /** Key that cancels (default Escape; null = none). */
  cancelKey?: KeyName | null;
  policy?: ConflictPolicy;
  onDone?: (result: RebindResult | null) => void;
}

export type CaptureState = 'idle' | 'listening' | 'done' | 'cancelled';

interface BindingDef { spec: string; options: BindingOptions; parsed: ParsedBinding }
interface ActionDef {
  name: string; kind: number; context: number; mode: number;
  tapMs: number; doubleMs: number; holdMs: number; actuation: number;
  bindings: BindingDef[]; defaults: BindingDef[];
}
interface ContextDef { name: string; priority: number; exclusive: boolean; block: number; consume: boolean; group: number }

/** A layer of actions: higher priority runs first and can consume or block lower ones. */
export interface ActionContext {
  readonly name: string;
  /** Disabled contexts read nothing; their bindings wait for a fresh press after they are enabled again. */
  enabled: boolean;
  priority: number;
}

/**
 * A named action. With fixedStep, transitions follow the tick except for pressedThisFrame.
 * Reads allocate nothing. The object stays valid for the life of its map.
 */
export interface Action {
  readonly name: string;
  readonly kind: ActionKind;
  readonly context: ActionContext;
  /** Started this frame (this tick with fixedStep) by a press, tap, double tap or long press. */
  readonly pressed: boolean;
  /** Started in the latest beginFrame(), even with fixedStep. Reading this leaves pending tick edges intact. */
  readonly pressedThisFrame: boolean;
  readonly released: boolean;
  /** Active by the action's interaction: for 'press' (the default) while a binding is down, for 'hold' after holdTime. */
  readonly held: boolean;
  /** Button: 0..1 (analogue triggers keep their value); axis: −1..1. */
  readonly value: number;
  readonly x: number;
  readonly y: number;
  readonly tapped: boolean;
  readonly doubleTapped: boolean;
  readonly longPressed: boolean;
  /** Seconds the action's input has been held (0 when not). */
  readonly heldTime: number;
  /** Adds a binding; returns its slot. Throws on an invalid spec. */
  bind(spec: string, options?: BindingOptions): number;
  /** The current bindings, a new array on every read (for settings screens). */
  readonly bindings: BindingItem[];
  /** Replaces binding `slot` (or one composite part) and reports conflicts; `slot` = bindings.length adds one. */
  setBinding(slot: number, spec: string, options?: { part?: number; policy?: ConflictPolicy; binding?: BindingOptions }): RebindResult;
  removeBinding(slot: number): void;
  resetBindings(): void;
  /** Bindings that would fire together with this action's slot (all of its slots when slot is omitted). */
  conflicts(slot?: number): Conflict[];
  /** Listens for the next input and binds it to `slot` (see CaptureOptions). */
  capture(slot: number, options?: CaptureOptions): void;
}

export interface ActionMap extends InputProcessor {
  readonly input: Input;
  context(name: string, options?: ContextOptions): ActionContext;
  action(name: string, options?: ActionOptions): Action;
  /** The action called `name`; throws when there is none. */
  get(name: string): Action;
  /** The context called `name`; throws when there is none. */
  getContext(name: string): ActionContext;
  /** Restores every action's declared bindings. */
  resetBindings(): void;
  /** Every conflict in the map, once per pair. */
  allConflicts(): Conflict[][];
  cancelCapture(): void;
  /** Read-only. */
  captureState: CaptureState;
  captureResult: RebindResult | null;
  /** Bindings that differ from the declared defaults, as a small JSON value. */
  save(): SavedBindings;
  /** Applies saved bindings; unknown actions and invalid specs are skipped and reported. */
  load(saved: unknown): string[];
}

function sameOptions(a: BindingOptions, b: BindingOptions): boolean {
  return (a.scale ?? 1) === (b.scale ?? 1) && !!a.invert === !!b.invert && !!a.invertX === !!b.invertX && !!a.invertY === !!b.invertY &&
    (a.deadZone ?? 0) === (b.deadZone ?? 0) && (a.pressPoint ?? 0.5) === (b.pressPoint ?? 0.5) && (a.normalize ?? true) === (b.normalize ?? true);
}

function cleanOptions(o: BindingOptions | undefined): BindingOptions {
  const r: BindingOptions = {};
  if (!o) return r;
  if (o.scale !== undefined && o.scale !== 1) r.scale = o.scale;
  if (o.invert) r.invert = true;
  if (o.invertX) r.invertX = true;
  if (o.invertY) r.invertY = true;
  if (o.deadZone) r.deadZone = o.deadZone;
  if (o.pressPoint !== undefined && o.pressPoint !== 0.5) r.pressPoint = o.pressPoint;
  if (o.normalize === false) r.normalize = false;
  return r;
}

const PART_NAMES2 = ['up', 'down', 'left', 'right'];
const MOUSE_SPECS = ['MouseLeft', 'MouseMiddle', 'MouseRight', 'MouseBack', 'MouseForward'];
const WHEEL_CTRLS = [CTRL_WHEEL_UP, CTRL_WHEEL_DOWN, CTRL_WHEEL_LEFT, CTRL_WHEEL_RIGHT];
const WHEEL_SPECS = ['WheelUp', 'WheelDown', 'WheelLeft', 'WheelRight'];

/** Cold paths of one action map, for its objects. */
interface MapOps {
  context(a: number): ActionContext;
  bindings(a: number): BindingItem[];
  bind(a: number, spec: string, options?: BindingOptions): number;
  setBinding(a: number, slot: number, spec: string, o?: { part?: number; policy?: ConflictPolicy; binding?: BindingOptions }): RebindResult;
  removeBinding(a: number, slot: number): void;
  resetBindings(a: number): void;
  conflicts(a: number, slot?: number): Conflict[];
  capture(a: number, slot: number, o: CaptureOptions): void;
  setEnabled(c: number, on: boolean): void;
  priority(c: number): number;
  setPriority(c: number, p: number): void;
}

/**
 * What the objects of one action map read. growActions() replaces the arrays, so the objects read them through this
 * record on every call and never keep one. One class for every map, so the reads stay on one shape.
 */
class MapCore {
  readonly input: Input;
  readonly ops: MapOps;
  aKind = new Uint8Array(0);
  aEdges = new Uint8Array(0);
  aFrameEdges = new Uint8Array(0);
  aActive = new Uint8Array(0);
  aVal = new Float32Array(0);
  aRaw = new Uint8Array(0);
  aPressStart = new Float64Array(0);
  ctxEnabled = new Uint8Array(0);
  constructor(input: Input, ops: MapOps) { this.input = input; this.ops = ops; }
}

class ContextObject implements ActionContext {
  readonly core: MapCore;
  readonly i: number;
  readonly name: string;
  constructor(core: MapCore, i: number, name: string) { this.core = core; this.i = i; this.name = name; }
  get enabled(): boolean { return this.core.ctxEnabled[this.i] === 1; }
  set enabled(on: boolean) { this.core.ops.setEnabled(this.i, on); }
  get priority(): number { return this.core.ops.priority(this.i); }
  set priority(p: number) { this.core.ops.setPriority(this.i, p); }
}

class ActionObject implements Action {
  readonly core: MapCore;
  readonly i: number;
  readonly name: string;
  constructor(core: MapCore, i: number, name: string) { this.core = core; this.i = i; this.name = name; }
  get kind(): ActionKind { return KIND_NAMES[this.core.aKind[this.i]]; }
  get context(): ActionContext { return this.core.ops.context(this.i); }
  get pressed(): boolean { return (this.core.aEdges[this.i] & EDGE_PRESSED) !== 0; }
  get pressedThisFrame(): boolean { return (this.core.aFrameEdges[this.i] & EDGE_PRESSED) !== 0; }
  get released(): boolean { return (this.core.aEdges[this.i] & EDGE_RELEASED) !== 0; }
  get held(): boolean { return this.core.aActive[this.i] === 1; }
  get value(): number { return this.core.aVal[this.i * 2]; }
  get x(): number { return this.core.aVal[this.i * 2]; }
  get y(): number { return this.core.aVal[this.i * 2 + 1]; }
  get tapped(): boolean { return (this.core.aEdges[this.i] & EDGE_TAP) !== 0; }
  get doubleTapped(): boolean { return (this.core.aEdges[this.i] & EDGE_DOUBLE_TAP) !== 0; }
  get longPressed(): boolean { return (this.core.aEdges[this.i] & EDGE_LONG_PRESS) !== 0; }
  get heldTime(): number { const c = this.core; return c.aRaw[this.i] ? (c.input.time - c.aPressStart[this.i]) * 0.001 : 0; }
  get bindings(): BindingItem[] { return this.core.ops.bindings(this.i); }
  bind(spec: string, options?: BindingOptions): number { return this.core.ops.bind(this.i, spec, options); }
  setBinding(slot: number, spec: string, o?: { part?: number; policy?: ConflictPolicy; binding?: BindingOptions }): RebindResult {
    return this.core.ops.setBinding(this.i, slot, spec, o);
  }
  removeBinding(slot: number): void { this.core.ops.removeBinding(this.i, slot); }
  resetBindings(): void { this.core.ops.resetBindings(this.i); }
  conflicts(slot?: number): Conflict[] { return this.core.ops.conflicts(this.i, slot); }
  capture(slot: number, o: CaptureOptions = {}): void { this.core.ops.capture(this.i, slot, o); }
}

export function createActionMap(input: Input): ActionMap {
  const contexts: ContextDef[] = [];
  const actions: ActionDef[] = [];
  const names = new Map<string, number>();
  const ctxNames = new Map<string, number>();
  let ctxEnabled = new Uint8Array(32);

  // Per action state.
  let aCount = 0;
  let aKind = new Uint8Array(0), aMode = new Uint8Array(0);
  let aVal = new Float32Array(0);           // 2 per action
  let aAccMag = new Float32Array(0), aAccX = new Float32Array(0), aAccY = new Float32Array(0);
  let aRaw = new Uint8Array(0), aActive = new Uint8Array(0), aLong = new Uint8Array(0), aDoubled = new Uint8Array(0);
  let aPressStart = new Float64Array(0), aLastTap = new Float64Array(0);
  let aTap = new Float64Array(0), aDouble = new Float64Array(0), aHold = new Float64Array(0), aActuation = new Float32Array(0);
  let aFrameEdges = new Uint8Array(0), aPending = new Uint8Array(0), aEdges = new Uint8Array(0);

  // Compiled entries (one per control a binding reads: composite parts are separate entries).
  let eCount = 0;
  let eAction = new Int32Array(0), eCtx = new Int32Array(0), eBinding = new Int32Array(0);
  let eCtrl = new Int32Array(0), eCtrl2 = new Int32Array(0), eRead = new Uint8Array(0), ePart = new Uint8Array(0);
  let eMod0 = new Int32Array(0), eMod1 = new Int32Array(0), eModCount = new Uint8Array(0), eExtraMods = new Int32Array(0);
  let eArmed = new Uint8Array(0), eChord = new Uint8Array(0), ePrev = new Float32Array(0);
  // Compiled bindings.
  let bCount = 0;
  let bAction = new Int32Array(0), bComposite = new Uint8Array(0), bDims = new Uint8Array(0), bNormalize = new Uint8Array(0);
  let bScale = new Float32Array(0), bInvX = new Uint8Array(0), bInvY = new Uint8Array(0), bDead = new Float32Array(0), bPress = new Float32Array(0);
  let bX = new Float32Array(0), bY = new Float32Array(0);
  let compositeList = new Int32Array(0), compositeCount = 0;
  let mods3: number[][] = [];
  // Contexts in evaluation order, with their entry ranges.
  let ctxOrder = new Int32Array(0), ctxStart = new Int32Array(0), ctxEnd = new Int32Array(0);

  const consumed = new Uint8Array(CONTROL_COUNT);
  const pendingConsume = new Int32Array(CONTROL_COUNT);
  let pendingCount = 0;
  const myPrevent = new Uint8Array(KEY_CAPACITY);

  let dirty = true;
  let compiledVersion = -1;
  const history = {
    hashViews: [] as Uint8Array[],
    fields() {
      if (dirty || compiledVersion !== input.controlsVersion) compile();
      // Armed bindings and chords distinguish a held input from one suppressed by another context.
      const state = [aRaw, aActive, aLong, aDoubled, aPressStart, aLastTap, eArmed, eChord, ePrev];
      if (input.fixedStep) state.push(aPending, aEdges);
      return state;
    },
  };

  // Capture.
  let capAction = -1, capSlot = 0, capOpts: CaptureOptions = {}, capDevices = 0, capCancel = -1;
  let capMod = -1;
  /** Control taken by a finished capture for the rest of its frame. */
  let swallow = -1;
  const capAxisPrev = new Float32Array((MAX_PADS + 1) * PAD_AXIS_SLOTS);

  const resolve = (n: string): number => input.controlByName(n);
  const dimsOf = (n: string): number => input.controlSize(n);
  const parse = (spec: string): ParsedBinding => parseBinding(spec, resolve, dimsOf);

  function checkDims(a: ActionDef, p: ParsedBinding): void {
    if (a.kind === ACTION_AXIS2 && p.dims !== 2) throw new EngineError(`action '${a.name}' is 2D: bind a 2D source (2d(…), a stick, MouseDelta or a touch stick), not '${p.spec}'`);
  }

  function addDefaultBinding(action: ActionDef, spec: string, options?: BindingOptions): number {
    const parsed = parse(spec);
    checkDims(action, parsed);
    const binding = { spec: parsed.spec, options: cleanOptions(options), parsed };
    action.bindings.push(binding);
    action.defaults.push({ ...binding });
    return action.bindings.length - 1;
  }

  function growActions(): void {
    const n = actions.length;
    const g8 = (a: Uint8Array, k = 1) => { const b = new Uint8Array(n * k); b.set(a.subarray(0, Math.min(a.length, n * k))); return b; };
    const g32 = (a: Float32Array, k = 1) => { const b = new Float32Array(n * k); b.set(a.subarray(0, Math.min(a.length, n * k))); return b; };
    const g64 = (a: Float64Array, fill = 0) => { const b = new Float64Array(n).fill(fill); b.set(a.subarray(0, Math.min(a.length, n))); return b; };
    aKind = g8(aKind); aMode = g8(aMode); aVal = g32(aVal, 2);
    aAccMag = g32(aAccMag); aAccX = g32(aAccX); aAccY = g32(aAccY);
    aRaw = g8(aRaw); aActive = g8(aActive); aLong = g8(aLong); aDoubled = g8(aDoubled);
    aPressStart = g64(aPressStart); aLastTap = g64(aLastTap, -Infinity);
    aTap = g64(aTap); aDouble = g64(aDouble); aHold = g64(aHold); aActuation = g32(aActuation);
    aFrameEdges = g8(aFrameEdges);
    aPending = input.fixedStep ? g8(aPending) : aFrameEdges;
    aEdges = input.fixedStep ? g8(aEdges) : aFrameEdges;
    core.aKind = aKind; core.aEdges = aEdges; core.aFrameEdges = aFrameEdges;
    core.aActive = aActive; core.aVal = aVal; core.aRaw = aRaw; core.aPressStart = aPressStart;
    history.hashViews = [aRaw, aActive, aFrameEdges, new Uint8Array(aVal.buffer), new Uint8Array(aPressStart.buffer)];
    for (let i = 0; i < n; i++) {
      const a = actions[i];
      aKind[i] = a.kind; aMode[i] = a.mode; aTap[i] = a.tapMs; aDouble[i] = a.doubleMs; aHold[i] = a.holdMs; aActuation[i] = a.actuation;
    }
    aCount = n;
  }

  function compile(): void {
    // Re-parse every binding so named controls defined since (touch controls) resolve.
    for (const a of actions) for (const b of a.bindings) {
      try { b.parsed = parse(b.spec); } catch { /* keep the previous parse */ }
    }
    const allB: { a: number; def: BindingDef }[] = [];
    actions.forEach((a, actionIndex) => a.bindings.forEach(def => allB.push({ a: actionIndex, def })));
    bCount = allB.length;
    bAction = new Int32Array(bCount); bComposite = new Uint8Array(bCount); bDims = new Uint8Array(bCount); bNormalize = new Uint8Array(bCount);
    bScale = new Float32Array(bCount); bInvX = new Uint8Array(bCount); bInvY = new Uint8Array(bCount); bDead = new Float32Array(bCount); bPress = new Float32Array(bCount);
    bX = new Float32Array(bCount); bY = new Float32Array(bCount);
    const comps: number[] = [];
    interface E { a: number; b: number; ctx: number; pri: number; mods: number; ref: ParsedBinding['parts'][0]; part: number; modRefs: number[] }
    const list: E[] = [];
    allB.forEach(({ a, def }, bi) => {
      const p = def.parsed, o = def.options;
      bAction[bi] = a; bComposite[bi] = p.composite; bDims[bi] = p.dims; bNormalize[bi] = o.normalize === false ? 0 : 1;
      bScale[bi] = o.scale ?? 1;
      bInvX[bi] = o.invert || o.invertX ? 1 : 0;
      bInvY[bi] = o.invert || o.invertY ? 1 : 0;
      bDead[bi] = o.deadZone ?? 0;
      bPress[bi] = o.pressPoint ?? 0.5;
      if (p.composite) comps.push(bi);
      const ctx = actions[a].context;
      const modRefs = p.mods.map(m => m.ctrl).filter(c => c >= 0);
      p.parts.forEach((ref, k) => {
        list.push({ a, b: bi, ctx, pri: contexts[ctx].priority, mods: modRefs.length, ref, part: p.composite === 2 ? 1 + k : p.composite === 1 ? 5 + k : 0, modRefs });
      });
    });
    // Highest priority first; within a context, modified bindings before plain ones.
    list.sort((x, y) => y.pri - x.pri || x.ctx - y.ctx || y.mods - x.mods || x.b - y.b || x.part - y.part);
    eCount = list.length;
    eAction = new Int32Array(eCount); eCtx = new Int32Array(eCount); eBinding = new Int32Array(eCount);
    eCtrl = new Int32Array(eCount); eCtrl2 = new Int32Array(eCount); eRead = new Uint8Array(eCount); ePart = new Uint8Array(eCount);
    eMod0 = new Int32Array(eCount); eMod1 = new Int32Array(eCount); eModCount = new Uint8Array(eCount); eExtraMods = new Int32Array(eCount).fill(-1);
    eArmed = new Uint8Array(eCount); eChord = new Uint8Array(eCount); ePrev = new Float32Array(eCount);
    mods3 = [];
    list.forEach((e, i) => {
      eAction[i] = e.a; eCtx[i] = e.ctx; eBinding[i] = e.b;
      eCtrl[i] = e.ref.ctrl; eCtrl2[i] = e.ref.ctrl2; eRead[i] = e.ref.read; ePart[i] = e.part;
      eModCount[i] = e.modRefs.length;
      eMod0[i] = e.modRefs.length > 0 ? e.modRefs[0] : -1;
      eMod1[i] = e.modRefs.length > 1 ? e.modRefs[1] : -1;
      if (e.modRefs.length > 2) { eExtraMods[i] = mods3.length; mods3.push(e.modRefs.slice(2)); }
    });
    compositeList = Int32Array.from(comps); compositeCount = comps.length;
    const order = contexts.map((_, i) => i).sort((x, y) => contexts[y].priority - contexts[x].priority || x - y);
    ctxOrder = Int32Array.from(order);
    ctxStart = new Int32Array(contexts.length); ctxEnd = new Int32Array(contexts.length);
    for (let i = eCount - 1; i >= 0; i--) ctxStart[eCtx[i]] = i;
    for (let i = 0; i < eCount; i++) ctxEnd[eCtx[i]] = i + 1;
    compiledVersion = input.controlsVersion;
    dirty = false;
    updatePrevent();
  }

  function updatePrevent(): void {
    const kp = input.keyPrevent;
    for (let k = 0; k < KEY_CAPACITY; k++) if (myPrevent[k]) { kp[k] = 0; myPrevent[k] = 0; }
    for (let i = 0; i < eCount; i++) {
      if (!ctxEnabled[eCtx[i]]) continue;
      const c = eCtrl[i];
      if (c >= 0 && c < KEY_CAPACITY && !isModifierKey(c)) { kp[c] = 1; myPrevent[c] = 1; }
    }
  }

  const ctl = input.controls;

  function modsHeld(i: number, blockAll: boolean, blockMask: number): boolean {
    const n = eModCount[i];
    if (n === 0) return true;
    if (blockAll) return false;
    const m0 = eMod0[i];
    if (m0 < 0 || ctl[m0] <= 0.5 || (blockMask & controlClass(m0))) return false;
    if (n > 1) {
      const m1 = eMod1[i];
      if (m1 < 0 || ctl[m1] <= 0.5 || (blockMask & controlClass(m1))) return false;
    }
    if (n > 2) {
      const extra = mods3[eExtraMods[i]];
      for (let k = 0; k < extra.length; k++) if (ctl[extra[k]] <= 0.5) return false;
    }
    return true;
  }

  function flushPending(): void {
    for (let i = 0; i < pendingCount; i++) consumed[pendingConsume[i]] = 1;
    pendingCount = 0;
  }

  /** Value being processed: [x, y]. A scratch array, because doubles passed as arguments are boxed. */
  const v2 = new Float64Array(2);

  function feed(a: number, dims: number): void {
    const x = v2[0], y = v2[1];
    const kind = aKind[a];
    if (kind === ACTION_BUTTON) {
      const m = dims === 2 ? Math.sqrt(x * x + y * y) : x < 0 ? -x : x;
      if (m > aAccMag[a]) aAccMag[a] = m;
    } else if (kind === ACTION_AXIS) {
      const cur = aAccX[a];
      if ((x < 0 ? -x : x) > (cur < 0 ? -cur : cur)) aAccX[a] = x;
    } else {
      const cx = aAccX[a], cy = aAccY[a];
      if (x * x + y * y > cx * cx + cy * cy) { aAccX[a] = x; aAccY[a] = y; }
    }
  }

  /** Applies binding b's dead zone, inversion and scale to v2, then feeds its action. */
  function process(b: number, dims: number): void {
    const dz = bDead[b], s = bScale[b];
    let x = v2[0], y = v2[1];
    if (dims === 2) {
      if (dz > 0) {
        const m = Math.sqrt(x * x + y * y);
        if (m <= dz) { x = 0; y = 0; } else { const t = Math.min(1, (m - dz) / (1 - dz)) / m; x *= t; y *= t; }
      }
      if (bInvX[b]) x = -x;
      if (bInvY[b]) y = -y;
      v2[0] = x * s; v2[1] = y * s;
    } else {
      if (dz > 0) {
        const m = x < 0 ? -x : x;
        x = m <= dz ? 0 : (x < 0 ? -1 : 1) * Math.min(1, (m - dz) / (1 - dz));
      }
      if (bInvX[b]) x = -x;
      v2[0] = x * s; v2[1] = 0;
    }
    feed(bAction[b], dims);
  }

  /** ePrev[i] = the entry's physical magnitude (written in place: returned doubles are boxed). */
  function trackPrev(i: number): void {
    const ctrl = eCtrl[i];
    if (ctrl < 0) { ePrev[i] = 0; return; }
    const read = eRead[i];
    const v = ctl[ctrl];
    if (read === READ_VECTOR) { const w = ctl[eCtrl2[i]]; ePrev[i] = Math.sqrt(v * v + w * w); }
    else if (read === READ_HALF_POS) ePrev[i] = v > 0 ? v : 0;
    else if (read === READ_HALF_NEG) ePrev[i] = v < 0 ? -v : 0;
    else ePrev[i] = v < 0 ? -v : v;
  }

  function evaluate(): void {
    consumed.fill(0);
    if (swallow >= 0) { consumed[swallow] = 1; swallow = -1; }
    pendingCount = 0;
    aAccMag.fill(0); aAccX.fill(0); aAccY.fill(0);
    for (let i = 0; i < compositeCount; i++) { const b = compositeList[i]; bX[b] = 0; bY[b] = 0; }
    const edges = input.frameEdges;
    let blockAll = false, blockMask = 0;
    for (let oi = 0; oi < ctxOrder.length; oi++) {
      const c = ctxOrder[oi];
      const start = ctxStart[c], end = ctxEnd[c];
      if (!ctxEnabled[c]) {
        // Keep following the physical value, so enabling the context while a key is
        // held does not look like a fresh press.
        for (let i = start; i < end; i++) { eArmed[i] = 0; eChord[i] = 0; trackPrev(i); }
        continue;
      }
      const consume = contexts[c].consume;
      for (let i = start; i < end; i++) {
        const ctrl = eCtrl[i];
        if (ctrl < 0) continue;
        const read = eRead[i], ctrl2 = eCtrl2[i];
        let vx = ctl[ctrl], vy = 0;
        if (read === READ_VECTOR) vy = ctl[ctrl2];
        else if (read === READ_HALF_POS) vx = vx > 0 ? vx : 0;
        else if (read === READ_HALF_NEG) vx = vx < 0 ? -vx : 0;
        const phys = read === READ_VECTOR ? Math.sqrt(vx * vx + vy * vy) : vx < 0 ? -vx : vx;
        const suppressed = blockAll || (blockMask & controlClass(ctrl)) !== 0 || consumed[ctrl] === 1 || (ctrl2 >= 0 && consumed[ctrl2] === 1);
        const b = eBinding[i], a = eAction[i];
        const pp = bPress[b];
        const pressedEdge = (edges[ctrl] & CONTROL_PRESSED) !== 0 || (ePrev[i] <= pp && phys > pp);
        let on: boolean;
        if (eModCount[i] > 0) {
          if (suppressed || phys <= pp || !modsHeld(i, blockAll, blockMask)) eChord[i] = 0;
          else if (!eChord[i] && pressedEdge) eChord[i] = 1;
          on = eChord[i] === 1;
          // A fired chord takes its key from every later binding, in this context too.
          if (on) { consumed[ctrl] = 1; if (ctrl2 >= 0) consumed[ctrl2] = 1; }
        } else if (aKind[a] === ACTION_BUTTON && ePart[i] === 0) {
          if (phys <= pp) eArmed[i] = 1;
          else if (suppressed) eArmed[i] = 0;
          on = !suppressed && phys > pp && (eArmed[i] === 1 || pressedEdge);
          if (on) eArmed[i] = 1;
        } else {
          on = !suppressed;
        }
        ePrev[i] = phys;
        if (!on || phys === 0) continue;
        if (consume) {
          pendingConsume[pendingCount++] = ctrl;
          if (ctrl2 >= 0) pendingConsume[pendingCount++] = ctrl2;
        }
        const part = ePart[i];
        if (part === 0) { v2[0] = vx; v2[1] = vy; process(b, read === READ_VECTOR ? 2 : 1); }
        else if (part === 1) bY[b] += phys;
        else if (part === 2) bY[b] -= phys;
        else if (part === 3 || part === 5) bX[b] -= phys;
        else bX[b] += phys;
      }
      // Consumption and blocking apply to the contexts below this one.
      flushPending();
      const cd = contexts[c];
      if (cd.exclusive) blockAll = true;
      blockMask |= cd.block;
    }
    for (let k = 0; k < compositeCount; k++) {
      const b = compositeList[k];
      let x = bX[b], y = bY[b];
      if (x === 0 && y === 0) continue;
      if (bComposite[b] === 2) {
        if (bNormalize[b]) { const m = Math.sqrt(x * x + y * y); if (m > 1) { x /= m; y /= m; } }
        v2[0] = x; v2[1] = y;
        process(b, 2);
      } else {
        v2[0] = x > 1 ? 1 : x < -1 ? -1 : x; v2[1] = 0;
        process(b, 1);
      }
    }
  }

  function interactions(): void {
    const now = input.time;
    for (let a = 0; a < aCount; a++) {
      const kind = aKind[a];
      let raw: boolean;
      if (kind === ACTION_BUTTON) { aVal[a * 2] = aAccMag[a]; aVal[a * 2 + 1] = 0; raw = aAccMag[a] > 0; }
      else if (kind === ACTION_AXIS) { const v = aAccX[a]; aVal[a * 2] = v; aVal[a * 2 + 1] = 0; raw = (v < 0 ? -v : v) >= aActuation[a]; }
      else {
        const x = aAccX[a], y = aAccY[a];
        aVal[a * 2] = x; aVal[a * 2 + 1] = y;
        raw = x * x + y * y >= aActuation[a] * aActuation[a];
      }
      let pulse = 0;
      const was = aRaw[a] === 1;
      if (raw && !was) {
        aPressStart[a] = now;
        aLong[a] = 0;
        if (now - aLastTap[a] <= aDouble[a]) { pulse |= EDGE_DOUBLE_TAP; aLastTap[a] = -Infinity; aDoubled[a] = 1; }
      } else if (!raw && was) {
        if (!aLong[a] && now - aPressStart[a] <= aTap[a]) {
          pulse |= EDGE_TAP;
          // The release that ends a double tap does not open another double-tap window.
          aLastTap[a] = aDoubled[a] ? -Infinity : now;
        }
        aDoubled[a] = 0;
      }
      if (raw && !aLong[a] && now - aPressStart[a] >= aHold[a]) { aLong[a] = 1; pulse |= EDGE_LONG_PRESS; }
      aRaw[a] = raw ? 1 : 0;
      let active: boolean;
      switch (aMode[a]) {
        case MODE_TAP: active = (pulse & EDGE_TAP) !== 0; break;
        case MODE_DOUBLE: active = (pulse & EDGE_DOUBLE_TAP) !== 0; break;
        case MODE_HOLD: active = raw && aLong[a] === 1; break;
        case MODE_LONG: active = (pulse & EDGE_LONG_PRESS) !== 0; break;
        default: active = raw;
      }
      const prevActive = aActive[a] === 1;
      aActive[a] = active ? 1 : 0;
      const e = pulse | (active && !prevActive ? EDGE_PRESSED : 0) | (!active && prevActive ? EDGE_RELEASED : 0);
      if (input.fixedStep) { aFrameEdges[a] = e; aPending[a] |= e; } else aFrameEdges[a] = e;
    }
  }

  // ------------------------------------------------------------ capture

  function finishCapture(spec: string | null, consumeCtrl: number): void {
    const done = capOpts.onDone;
    if (spec === null) { map.captureState = 'cancelled'; map.captureResult = null; }
    else {
      map.captureResult = setBinding(capAction, capSlot, spec, { part: capOpts.part, policy: capOpts.policy });
      map.captureState = 'done';
      if (dirty || compiledVersion !== input.controlsVersion) compile();
    }
    // The captured press must not also trigger a binding in this frame; suppression
    // disarms the bindings, so they wait for the key to be released.
    swallow = consumeCtrl;
    if (done) done(map.captureResult);
  }

  function pollCapture(): void {
    const e = input.frameEdges, c = input.controls;
    const dev = capDevices, cancel = capCancel;
    const kind = actions[capAction].kind;
    const wantsPart = capOpts.part !== undefined;
    if (dev & CLASS_KEYBOARD) {
      if (cancel >= 0 && e[cancel] & CONTROL_PRESSED) { finishCapture(null, cancel); return; }
      for (let k = 1; k < KEY_CAPACITY; k++) {
        if (!(e[k] & CONTROL_PRESSED)) continue;
        if (isModifierKey(k)) { if (capMod < 0) capMod = virtualModifierOf(k) >= 0 ? virtualModifierOf(k) : k; continue; }
        if (kind === ACTION_AXIS2 && !wantsPart) continue;
        const mod = capMod >= 0 && c[capMod] > 0 ? keyName(capMod) + '+' : '';
        finishCapture((wantsPart ? '' : mod) + keyName(k), k);
        return;
      }
      if (capMod >= 0 && e[capMod] & CONTROL_RELEASED && !(kind === ACTION_AXIS2 && !wantsPart)) { finishCapture(keyName(capMod), capMod); return; }
    }
    if (dev & CLASS_POINTER && !(kind === ACTION_AXIS2 && !wantsPart)) {
      for (let b = 0; b < MOUSE_BUTTONS; b++) {
        if (e[CTRL_MOUSE_BASE + b] & CONTROL_PRESSED) {
          finishCapture(MOUSE_SPECS[b], CTRL_MOUSE_BASE + b);
          return;
        }
      }
      for (let w = 0; w < 4; w++) if (e[WHEEL_CTRLS[w]] & CONTROL_PRESSED) { finishCapture(WHEEL_SPECS[w], WHEEL_CTRLS[w]); return; }
    }
    if (dev & CLASS_GAMEPAD) {
      for (let b = 0; b < PAD_BUTTON_SLOTS; b++) {
        const id = padButtonControl(-1, b);
        if (e[id] & CONTROL_PRESSED && !(kind === ACTION_AXIS2 && !wantsPart)) {
          finishCapture(b < PAD_BUTTON_NAMES.length ? `Pad${PAD_BUTTON_NAMES[b]}` : `PadButton${b}`, id);
          return;
        }
      }
      for (let ax = 0; ax < PAD_AXIS_SLOTS; ax++) {
        const id = padAxisControl(-1, ax), v = c[id], prev = capAxisPrev[ax];
        capAxisPrev[ax] = v;
        if (Math.abs(v) < 0.6 || Math.abs(prev) >= 0.6) continue;
        const nm = ax < PAD_AXIS_NAMES.length ? `Pad${PAD_AXIS_NAMES[ax]}` : `PadAxis${ax}`;
        let spec: string;
        if (kind === ACTION_AXIS2 && !wantsPart) { if (ax > 3) continue; spec = ax < 2 ? 'PadLStick' : 'PadRStick'; }
        else if (kind === ACTION_AXIS && !wantsPart) spec = nm;
        else spec = nm + (v > 0 ? '+' : '-');
        finishCapture(spec, id);
        return;
      }
    }
  }

  // ------------------------------------------------------------ conflicts

  interface Trigger { ctrl: number; mods: string; name: string }
  function triggers(def: BindingDef): Trigger[] {
    const p = def.parsed;
    const mods = p.mods.map(m => m.ctrl).sort((x, y) => x - y).join(',');
    const out: Trigger[] = [];
    for (const part of p.parts) {
      if (part.ctrl < 0) continue;
      out.push({ ctrl: part.ctrl, mods, name: part.name });
      if (part.ctrl2 >= 0) out.push({ ctrl: part.ctrl2, mods, name: part.name });
    }
    return out;
  }
  const complementary = (x: number, y: number): boolean =>
    (x === MODE_TAP && (y === MODE_HOLD || y === MODE_LONG)) || (y === MODE_TAP && (x === MODE_HOLD || x === MODE_LONG));

  function conflictsFor(a: number, def: BindingDef, skipSlot: number): Conflict[] {
    const out: Conflict[] = [];
    const mine = triggers(def);
    const ad = actions[a];
    const group = contexts[ad.context].group;
    actions.forEach((other, oa) => {
      if (contexts[other.context].group !== group) return;
      if (complementary(ad.mode, other.mode)) return;
      other.bindings.forEach((ob, slot) => {
        if (oa === a && slot === skipSlot) return;
        const theirs = triggers(ob);
        for (const t of mine) {
          const hit = theirs.find(u => u.ctrl === t.ctrl && u.mods === t.mods);
          if (hit) { out.push({ action: objs[oa], slot, spec: ob.spec, control: hit.name }); return; }
        }
      });
    });
    return out;
  }

  function replacePart(spec: ParsedBinding, part: number, name: string): string {
    const parts = spec.parts.map(p => p.name);
    parts[part] = name;
    return `${spec.composite === 2 ? '2d' : '1d'}(${parts.join(',')})`;
  }

  // ------------------------------------------------------------ objects

  const objs: ActionObject[] = [];
  const ctxObjs: ContextObject[] = [];
  /** The index of an action in a conflict, which this map made from its own objects. */
  const indexOf = (a: Action): number => (a as ActionObject).i;

  const ops: MapOps = {
    context: a => ctxObjs[actions[a].context],
    bindings: a => actions[a].bindings.map(b => Object.keys(b.options).length ? { s: b.spec, ...b.options } : b.spec),
    bind(a, spec, options) { const slot = addDefaultBinding(actions[a], spec, options); dirty = true; return slot; },
    setBinding: (a, slot, spec, o) => setBinding(a, slot, spec, o),
    removeBinding(a, slot) { const d = actions[a]; if (slot >= 0 && slot < d.bindings.length) { d.bindings.splice(slot, 1); dirty = true; } },
    resetBindings(a) { resetOne(actions[a]); dirty = true; },
    conflicts(a, slot) {
      const d = actions[a];
      if (slot !== undefined) return d.bindings[slot] ? conflictsFor(a, d.bindings[slot], slot) : [];
      return d.bindings.flatMap((b, k) => conflictsFor(a, b, k));
    },
    capture(a, slot, o) {
      capDevices = o.devices ? deviceMaskOf(o.devices) : CLASS_KEYBOARD | CLASS_POINTER | CLASS_GAMEPAD;
      capCancel = o.cancelKey === null ? -1 : keyOf(o.cancelKey ?? 'Escape');
      capAction = a; capSlot = slot; capOpts = o; map.captureState = 'listening'; map.captureResult = null; capMod = -1;
      capAxisPrev.fill(0);
      for (let ax = 0; ax < PAD_AXIS_SLOTS; ax++) capAxisPrev[ax] = input.controls[padAxisControl(-1, ax)];
    },
    setEnabled(c, on) {
      const v = on ? 1 : 0;
      if (ctxEnabled[c] === v) return;
      ctxEnabled[c] = v;
      updatePrevent();
    },
    priority: c => contexts[c].priority,
    setPriority(c, p) {
      if (contexts[c].priority === p) return;
      contexts[c].priority = p;
      // Only evaluation order changes. Recompiling would lose held-key history.
      if (dirty) return;
      const from = ctxOrder.indexOf(c);
      let to = 0;
      for (let i = 0; i < ctxOrder.length; i++) {
        const other = ctxOrder[i], priority = contexts[other].priority;
        if (priority > p || (priority === p && other < c)) to++;
      }
      if (to < from) ctxOrder.copyWithin(to + 1, to, from);
      if (to > from) ctxOrder.copyWithin(from, from + 1, to + 1);
      ctxOrder[to] = c;
    },
  };
  const core = new MapCore(input, ops);
  core.ctxEnabled = ctxEnabled;

  const resetOne = (d: ActionDef): void => { d.bindings = d.defaults.map(b => ({ spec: b.spec, options: { ...b.options }, parsed: b.parsed })); };

  function setBinding(a: number, slot: number, spec: string, o: { part?: number; policy?: ConflictPolicy; binding?: BindingOptions } = {}): RebindResult {
    const d = actions[a];
    const policy = o.policy ?? 'allow';
    const old = d.bindings[slot];
    let parsed: ParsedBinding;
    let fullSpec = spec;
    try {
      if (o.part !== undefined) {
        if (!old || !old.parsed.composite) throw new EngineError(`slot ${slot} of '${d.name}' is not a composite`);
        if (o.part < 0 || o.part >= old.parsed.parts.length) throw new EngineError(`part ${o.part} out of range`);
        const ref = parseBinding(spec, resolve, dimsOf);
        if (ref.composite || ref.mods.length || ref.dims !== 1) throw new EngineError(`composite parts take one plain control, not '${spec}'`);
        fullSpec = replacePart(old.parsed, o.part, ref.spec);
      }
      parsed = parse(fullSpec);
      checkDims(d, parsed);
    } catch (err) {
      return { ok: false, spec: fullSpec, conflicts: [], removed: [], error: (err as Error).message };
    }
    const def: BindingDef = { spec: parsed.spec, options: o.binding ? cleanOptions(o.binding) : old ? { ...old.options } : {}, parsed };
    // Only the changed part matters for conflicts when replacing a composite part.
    const probe: BindingDef = o.part !== undefined
      ? { ...def, parsed: { ...parsed, parts: [parsed.parts[o.part]] } }
      : def;
    const conflicts = conflictsFor(a, probe, slot);
    const removed: Conflict[] = [];
    if (conflicts.length && policy === 'reject') return { ok: false, spec: def.spec, conflicts, removed, error: 'conflict' };
    if (conflicts.length && (policy === 'swap' || policy === 'replace')) {
      // Edits remove bindings, which shifts the slots of later conflicts; find each one by identity at the time.
      const targets = conflicts.map(cf => actions[indexOf(cf.action)].bindings[cf.slot]);
      conflicts.forEach((cf, i) => {
        const oi = indexOf(cf.action), od = actions[oi], ob = targets[i];
        const at = ob ? od.bindings.indexOf(ob) : -1;
        if (at < 0) return;
        let replacement: string | null = null;
        if (policy === 'swap' && old) {
          if (o.part !== undefined && ob.parsed.composite) {
            const pi = ob.parsed.parts.findIndex(p => p.name === cf.control);
            if (pi >= 0) replacement = replacePart(ob.parsed, pi, old.parsed.parts[o.part].name);
          } else if (o.part === undefined && ob.parsed.dims === old.parsed.dims) {
            replacement = old.spec;
          } else if (!ob.parsed.composite && o.part !== undefined) {
            replacement = old.parsed.parts[o.part].name === 'None' ? null : old.parsed.parts[o.part].name;
          }
        } else if (ob.parsed.composite) {
          const pi = ob.parsed.parts.findIndex(p => p.name === cf.control);
          if (pi >= 0) replacement = replacePart(ob.parsed, pi, 'None');
        }
        if (replacement !== null) {
          try { const rp = parse(replacement); checkDims(od, rp); od.bindings[at] = { spec: rp.spec, options: ob.options, parsed: rp }; return; }
          catch { /* falls through to the removal */ }
        }
        od.bindings.splice(at, 1);
        removed.push(cf);
      });
    }
    const oldAt = old ? d.bindings.indexOf(old) : -1;
    if (oldAt >= 0) d.bindings[oldAt] = def; else d.bindings.push(def);
    dirty = true;
    return { ok: true, spec: def.spec, conflicts, removed };
  }

  const map: ActionMap = {
    input,
    order: 400,
    captureState: 'idle',
    captureResult: null,

    context(name, o = {}) {
      if (ctxNames.has(name)) throw new EngineError(`context '${name}' already exists`);
      const id = contexts.length;
      if (id >= ctxEnabled.length) { const g = new Uint8Array(ctxEnabled.length * 2); g.set(ctxEnabled); ctxEnabled = g; core.ctxEnabled = g; }
      contexts.push({ name, priority: o.priority ?? 0, exclusive: o.exclusive ?? false, block: o.block ? deviceMaskOf(o.block) : 0, consume: o.consume ?? true, group: o.group ?? 0 });
      ctxEnabled[id] = o.enabled === false ? 0 : 1;
      ctxNames.set(name, id);
      const c = new ContextObject(core, id, name);
      ctxObjs.push(c);
      dirty = true;
      return c;
    },

    action(name, o = {}) {
      if (names.has(name)) throw new EngineError(`action '${name}' already exists`);
      if (o.context !== undefined && !(o.context instanceof ContextObject && o.context.core === core)) throw new EngineError(`action '${name}': its context belongs to another action map`);
      let context = o.context ? (o.context as ContextObject).i : ctxNames.get('default');
      if (context === undefined) context = (map.context('default') as ContextObject).i;
      const kind = o.kind === 'axis' ? ACTION_AXIS : o.kind === 'axis2' ? ACTION_AXIS2 : ACTION_BUTTON;
      const mode = MODES[o.interaction ?? 'press'];
      if (mode === undefined) throw new EngineError(`action '${name}': unknown interaction '${o.interaction}'`);
      const id = actions.length;
      const action: ActionDef = {
        name, kind, context, mode,
        tapMs: (o.tapTime ?? 0.25) * 1000, doubleMs: (o.doubleTapTime ?? 0.3) * 1000, holdMs: (o.holdTime ?? 0.5) * 1000,
        actuation: o.actuation ?? 0.5, bindings: [], defaults: [],
      };
      for (const binding of o.bindings ?? []) {
        if (typeof binding === 'string') addDefaultBinding(action, binding);
        else addDefaultBinding(action, binding.s, binding);
      }
      actions.push(action);
      names.set(name, id);
      growActions();
      const obj = new ActionObject(core, id, name);
      objs.push(obj);
      dirty = true;
      return obj;
    },

    get(name) { const h = names.get(name); if (h === undefined) throw new EngineError(`no action '${name}'`); return objs[h]; },
    getContext(name) { const h = ctxNames.get(name); if (h === undefined) throw new EngineError(`no context '${name}'`); return ctxObjs[h]; },

    resetBindings() { actions.forEach(resetOne); dirty = true; },

    allConflicts() {
      const seen = new Set<string>();
      const out: Conflict[][] = [];
      actions.forEach((d, a) => d.bindings.forEach((b, s) => {
        for (const c of conflictsFor(a, b, s)) {
          const key = [`${a}:${s}`, `${indexOf(c.action)}:${c.slot}`].sort().join('|');
          if (seen.has(key)) continue;
          seen.add(key);
          out.push([{ action: objs[a], slot: s, spec: b.spec, control: c.control }, c]);
        }
      }));
      return out;
    },

    cancelCapture() { if (map.captureState === 'listening') map.captureState = 'cancelled'; },

    save() {
      const out: Record<string, BindingItem[]> = {};
      for (const d of actions) {
        const same = d.bindings.length === d.defaults.length &&
          d.bindings.every((b, i) => b.spec === d.defaults[i].spec && sameOptions(b.options, d.defaults[i].options));
        if (same) continue;
        out[d.name] = d.bindings.map(b => Object.keys(b.options).length ? { s: b.spec, ...b.options } : b.spec);
      }
      return { v: 1, actions: out };
    },

    load(saved) {
      const problems: string[] = [];
      if (!saved || typeof saved !== 'object') return ['bindings: not an object'];
      const s = saved as { v?: unknown; actions?: unknown };
      if (s.v !== 1) return [`bindings: unsupported version ${String(s.v)}`];
      if (!s.actions || typeof s.actions !== 'object') return ['bindings: no actions'];
      for (const [name, items] of Object.entries(s.actions as Record<string, unknown>)) {
        const a = names.get(name);
        if (a === undefined) { problems.push(`unknown action '${name}'`); continue; }
        if (!Array.isArray(items)) { problems.push(`'${name}': bindings must be a list`); continue; }
        const d = actions[a];
        const next: BindingDef[] = [];
        for (const item of items) {
          const spec = typeof item === 'string' ? item : item && typeof item === 'object' && typeof (item as { s?: unknown }).s === 'string' ? (item as { s: string }).s : null;
          if (spec === null) { problems.push(`'${name}': invalid binding ${JSON.stringify(item)}`); continue; }
          try {
            const parsed = parse(spec);
            checkDims(d, parsed);
            const opts = typeof item === 'object' ? cleanOptions(item as BindingOptions) : {};
            next.push({ spec: parsed.spec, options: opts, parsed });
          } catch (err) { problems.push(`'${name}': ${(err as Error).message}`); }
        }
        d.bindings = next;
      }
      dirty = true;
      return problems;
    },

    update() {
      if (dirty || compiledVersion !== input.controlsVersion) compile();
      if (map.captureState === 'listening') pollCapture();
      evaluate();
      interactions();
    },
    tick() {
      if (!input.fixedStep) return;
      aEdges.set(aPending);
      aPending.fill(0);
    },
    reset() {
      aVal.fill(0); aRaw.fill(0); aActive.fill(0); aLong.fill(0); aDoubled.fill(0);
      aPressStart.fill(0); aLastTap.fill(-Infinity);
      aFrameEdges.fill(0); aPending.fill(0); aEdges.fill(0);
      eArmed.fill(0); eChord.fill(0); ePrev.fill(0);
    },
  };

  actionHistory.set(map, history);
  input.addProcessor(map);
  return map;
}

/** Names of composite parts, for rebinding UIs. */
export function partNames(composite: 1 | 2): readonly string[] {
  return composite === 2 ? PART_NAMES2 : ['negative', 'positive'];
}

// Gamepads: polled once per frame into raw arrays (or filled from a replay),
// then processed with dead zones into the values games read.

import { MAX_PADS, PAD_AXIS_SLOTS, PAD_BUTTON_SLOTS, PAD_LT, PAD_RT } from './codes.ts';
import type { GamepadLike, HapticLike, NavigatorLike } from './host.ts';

export interface PadSettings {
  /** Radial dead zone of each stick: magnitudes below inner read 0, above outer read 1. */
  stickInner: number;
  stickOuter: number;
  /** Axial dead zone for axes that are not part of a standard stick. */
  axisDeadZone: number;
  /** Trigger values below this read 0; the rest is rescaled to [0, 1]. */
  triggerDeadZone: number;
  /** A trigger counts as held from this value (and is released 0.05 below it). */
  triggerThreshold: number;
}

export function defaultPadSettings(): PadSettings {
  return { stickInner: 0.15, stickOuter: 0.95, axisDeadZone: 0.15, triggerDeadZone: 0.04, triggerThreshold: 0.5 };
}

export interface PadState {
  readonly settings: PadSettings;
  // Raw, as polled or replayed.
  readonly rawConnected: Uint8Array;
  readonly rawStandard: Uint8Array;
  readonly rawAxisCount: Uint8Array;
  readonly rawButtonCount: Uint8Array;
  readonly rawAxes: Float32Array;     // MAX_PADS × PAD_AXIS_SLOTS
  readonly rawButtons: Float32Array;  // MAX_PADS × PAD_BUTTON_SLOTS
  readonly rawPressed: Uint32Array;   // bit per button
  /** Raw values changed since the recorder last wrote them. */
  readonly rawDirty: Uint8Array;
  // Processed.
  readonly connected: Uint8Array;
  readonly standard: Uint8Array;
  readonly axes: Float32Array;        // dead-zoned; y axes keep the Gamepad API sign (+1 down)
  readonly buttons: Float32Array;     // 0..1, triggers dead-zoned and rescaled
  readonly held: Uint32Array;
  readonly pressed: Uint32Array;      // this frame
  readonly released: Uint32Array;
  readonly connectedEdge: Uint8Array; // 1 connected, 2 disconnected this frame
  count: number;
  /** Live Gamepad objects from the last poll (for rumble and ids); null in replays. */
  readonly objects: (GamepadLike | null)[];
  readonly ids: string[];
  /** navigator.getGamepads() threw or is missing. */
  unavailable: boolean;
  /** Seen a connection: polling runs only then, so an idle page never calls getGamepads(). */
  known: boolean;
  readonly effect: Record<string, number>;
  /** Settings copied into a typed array each frame: stick inner, outer, axis dead zone, trigger dead zone, threshold. */
  readonly zones: Float64Array;
}

export function createPadState(settings: PadSettings = defaultPadSettings()): PadState {
  return {
    settings,
    rawConnected: new Uint8Array(MAX_PADS), rawStandard: new Uint8Array(MAX_PADS),
    rawAxisCount: new Uint8Array(MAX_PADS), rawButtonCount: new Uint8Array(MAX_PADS),
    rawAxes: new Float32Array(MAX_PADS * PAD_AXIS_SLOTS), rawButtons: new Float32Array(MAX_PADS * PAD_BUTTON_SLOTS),
    rawPressed: new Uint32Array(MAX_PADS), rawDirty: new Uint8Array(MAX_PADS),
    connected: new Uint8Array(MAX_PADS), standard: new Uint8Array(MAX_PADS),
    axes: new Float32Array(MAX_PADS * PAD_AXIS_SLOTS), buttons: new Float32Array(MAX_PADS * PAD_BUTTON_SLOTS),
    held: new Uint32Array(MAX_PADS), pressed: new Uint32Array(MAX_PADS), released: new Uint32Array(MAX_PADS),
    connectedEdge: new Uint8Array(MAX_PADS), count: 0,
    objects: [null, null, null, null], ids: ['', '', '', ''],
    unavailable: false, known: false,
    effect: { duration: 0, startDelay: 0, strongMagnitude: 0, weakMagnitude: 0 },
    zones: new Float64Array(5),
  };
}

/** Radial dead zone with rescaling: writes the stick at out[o], out[o + 1]. */
export function radialDeadZone(out: Float32Array, o: number, x: number, y: number, inner: number, outer: number): void {
  const m = Math.sqrt(x * x + y * y);
  if (m <= inner || m === 0) { out[o] = 0; out[o + 1] = 0; return; }
  let t = (m - inner) / (outer - inner);
  if (t > 1) t = 1;
  const s = t / m;
  out[o] = x * s; out[o + 1] = y * s;
}

/** Axial dead zone with rescaling, sign preserved. */
export function axialDeadZone(v: number, inner: number, outer = 1): number {
  const a = v < 0 ? -v : v;
  if (a <= inner) return 0;
  let t = (a - inner) / (outer - inner);
  if (t > 1) t = 1;
  return v < 0 ? -t : t;
}

/**
 * In-place stick dead zone on out[o], out[o + 1] reading raw[o], raw[o + 1]. The frame
 * path uses this form: numbers passed to a non-inlined function as arguments are boxed.
 */
function stickInPlace(raw: Float32Array, out: Float32Array, o: number, inner: Float64Array): void {
  const x = raw[o], y = raw[o + 1];
  const m = Math.sqrt(x * x + y * y);
  if (m <= inner[0] || m === 0) { out[o] = 0; out[o + 1] = 0; return; }
  let t = (m - inner[0]) / (inner[1] - inner[0]);
  if (t > 1) t = 1;
  out[o] = x * t / m; out[o + 1] = y * t / m;
}

/** out[k] = axial dead zone of raw[k] with inner[2] (axis) or inner[3] (trigger, when trigger = 1). */
function axialInPlace(raw: Float32Array, rk: number, out: Float32Array, ok: number, inner: Float64Array, trigger: number): void {
  const v = raw[rk], dz = inner[2 + trigger];
  const a = v < 0 ? -v : v;
  if (a <= dz) { out[ok] = 0; return; }
  let t = (a - dz) / (1 - dz);
  if (t > 1) t = 1;
  out[ok] = v < 0 ? -t : t;
}

function store(st: PadState, i: number, gp: GamepadLike): void {
  const ao = i * PAD_AXIS_SLOTS, bo = i * PAD_BUTTON_SLOTS;
  const axes = gp.axes, buttons = gp.buttons;
  const na = axes.length < PAD_AXIS_SLOTS ? axes.length : PAD_AXIS_SLOTS;
  const nb = buttons.length < PAD_BUTTON_SLOTS ? buttons.length : PAD_BUTTON_SLOTS;
  let dirty = st.rawConnected[i] === 0 || st.rawAxisCount[i] !== na || st.rawButtonCount[i] !== nb;
  const std = gp.mapping === 'standard' ? 1 : 0;
  if (st.rawStandard[i] !== std) dirty = true;
  st.rawConnected[i] = 1; st.rawStandard[i] = std; st.rawAxisCount[i] = na; st.rawButtonCount[i] = nb;
  for (let a = 0; a < na; a++) {
    const v = Math.fround(axes[a]);
    if (st.rawAxes[ao + a] !== v) { st.rawAxes[ao + a] = v; dirty = true; }
  }
  let bits = 0;
  for (let b = 0; b < nb; b++) {
    const btn = buttons[b];
    const v = Math.fround(btn.value);
    if (st.rawButtons[bo + b] !== v) { st.rawButtons[bo + b] = v; dirty = true; }
    if (btn.pressed) bits |= 1 << b;
  }
  if (st.rawPressed[i] !== bits >>> 0) { st.rawPressed[i] = bits >>> 0; dirty = true; }
  if (dirty) st.rawDirty[i] = 1;
}

function storeDisconnected(st: PadState, i: number): void {
  if (st.rawConnected[i] === 0) return;
  st.rawConnected[i] = 0;
  st.rawDirty[i] = 1;
}

/**
 * Reads navigator.getGamepads() into the raw arrays. The browser allocates the
 * returned array (unavoidable with this API), so this runs only once a pad has
 * been seen; an idle page never calls it.
 */
export function pollPads(st: PadState, nav: NavigatorLike | null): void {
  if (!nav || st.unavailable || !st.known || typeof nav.getGamepads !== 'function') return;
  let list: ArrayLike<GamepadLike | null>;
  try {
    list = nav.getGamepads();
  } catch {
    st.unavailable = true;
    return;
  }
  const n = list.length;
  for (let i = 0; i < MAX_PADS; i++) {
    const gp = i < n ? list[i] : null;
    if (gp && gp.connected) {
      store(st, i, gp);
      st.objects[i] = gp;
      if (st.ids[i] !== gp.id) st.ids[i] = gp.id;
    } else {
      storeDisconnected(st, i);
      st.objects[i] = null;
    }
  }
}

/** Dead zones, trigger thresholds and button edges from the raw arrays. */
export function processPads(st: PadState): void {
  const s = st.settings, z = st.zones;
  z[0] = s.stickInner; z[1] = s.stickOuter; z[2] = s.axisDeadZone; z[3] = s.triggerDeadZone; z[4] = s.triggerThreshold;
  let count = 0;
  for (let i = 0; i < MAX_PADS; i++) {
    const ao = i * PAD_AXIS_SLOTS, bo = i * PAD_BUTTON_SLOTS;
    const was = st.connected[i], now = st.rawConnected[i];
    st.connectedEdge[i] = now && !was ? 1 : !now && was ? 2 : 0;
    st.connected[i] = now;
    st.standard[i] = st.rawStandard[i];
    const prev = st.held[i];
    if (!now) {
      st.axes.fill(0, ao, ao + PAD_AXIS_SLOTS);
      st.buttons.fill(0, bo, bo + PAD_BUTTON_SLOTS);
      st.held[i] = 0; st.pressed[i] = 0; st.released[i] = prev;
      continue;
    }
    count++;
    const na = st.rawAxisCount[i], nb = st.rawButtonCount[i];
    const raw = st.rawAxes, out = st.axes;
    let first = 0;
    if (st.standard[i] && na >= 4) {
      stickInPlace(raw, out, ao, z);
      stickInPlace(raw, out, ao + 2, z);
      first = 4;
    }
    for (let a = first; a < PAD_AXIS_SLOTS; a++) {
      if (a < na) axialInPlace(raw, ao + a, out, ao + a, z, 0); else out[ao + a] = 0;
    }
    let held = 0;
    const rp = st.rawPressed[i];
    for (let b = 0; b < PAD_BUTTON_SLOTS; b++) {
      if (b >= nb) { st.buttons[bo + b] = 0; continue; }
      if (st.standard[i] && (b === PAD_LT || b === PAD_RT)) {
        axialInPlace(st.rawButtons, bo + b, st.buttons, bo + b, z, 1);
        const t = st.buttons[bo + b];
        const wasHeld = (prev >>> b) & 1;
        if (wasHeld ? t >= z[4] - 0.05 : t >= z[4]) held |= 1 << b;
      } else {
        const v = st.rawButtons[bo + b];
        st.buttons[bo + b] = v;
        if ((rp >>> b) & 1 || v >= 0.5) held |= 1 << b;
      }
    }
    held >>>= 0;
    st.held[i] = held;
    st.pressed[i] = (held & ~prev) >>> 0;
    st.released[i] = (prev & ~held) >>> 0;
  }
  st.count = count;
}

export function clearPadEdges(st: PadState): void {
  st.pressed.fill(0); st.released.fill(0); st.connectedEdge.fill(0);
}

export function resetPads(st: PadState): void {
  st.rawConnected.fill(0); st.rawStandard.fill(0); st.rawAxisCount.fill(0); st.rawButtonCount.fill(0);
  st.rawAxes.fill(0); st.rawButtons.fill(0); st.rawPressed.fill(0); st.rawDirty.fill(0);
  st.connected.fill(0); st.standard.fill(0); st.axes.fill(0); st.buttons.fill(0);
  st.held.fill(0); st.pressed.fill(0); st.released.fill(0); st.connectedEdge.fill(0);
  st.count = 0;
  for (let i = 0; i < MAX_PADS; i++) st.objects[i] = null;
}

const ignore = (): void => {};

/**
 * Rumble on pad `i` (strong = low-frequency motor, weak = high-frequency), 0..1,
 * for `ms`. Returns false when the pad has no actuator the browser exposes.
 * The browser allocates a promise per call; call it on events, not every frame.
 */
export function rumble(st: PadState, i: number, strong: number, weak: number, ms: number): boolean {
  const gp = i >= 0 && i < MAX_PADS ? st.objects[i] : null;
  if (!gp) return false;
  const act = gp.vibrationActuator;
  if (act && typeof act.playEffect === 'function') {
    const e = st.effect;
    e.duration = ms; e.startDelay = 0;
    e.strongMagnitude = strong < 0 ? 0 : strong > 1 ? 1 : strong;
    e.weakMagnitude = weak < 0 ? 0 : weak > 1 ? 1 : weak;
    try { act.playEffect('dual-rumble', e).catch(ignore); return true; } catch { return false; }
  }
  const list = gp.hapticActuators;
  const h: HapticLike | undefined = list && list.length > 0 ? list[0] : undefined;
  if (h && typeof h.pulse === 'function') {
    try { const r = h.pulse(strong > weak ? strong : weak, ms); if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(ignore); return true; } catch { return false; }
  }
  return false;
}

export function stopRumble(st: PadState, i: number): void {
  const gp = i >= 0 && i < MAX_PADS ? st.objects[i] : null;
  const act = gp?.vibrationActuator as (HapticLike & { reset?(): Promise<unknown> }) | null | undefined;
  if (act && typeof act.reset === 'function') { try { act.reset().catch(ignore); } catch { /* ignore */ } }
}

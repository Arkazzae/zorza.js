// Virtual sticks and buttons for touch screens. Layout is normalised to the
// element's safe area (the element minus insets for notches and home
// indicators), sizes are CSS px. Each control registers named control ids, so
// actions bind them like any other input ('Touch:move', 'Touch:jump').
//
// The module never needs a DOM overlay: games draw the controls from the
// exposed arrays (centre, knob, radius, held). createTouchOverlay() provides
// a simple one: a canvas over the element, redrawn only when something moved.

import { EngineError } from '../core/assert.ts';
import {
  CONTROL_PRESSED, CONTROL_RELEASED, MASK_MOUSE, MASK_PEN, MASK_TOUCH, OWNER_TOUCH_CONTROLS, POINTER_MOUSE, POINTER_PEN,
  pointerMaskOf, type PointerTypeName,
} from './codes.ts';
import type { Input, InputProcessor } from './input.ts';

export const TOUCH_STICK = 0;
export const TOUCH_BUTTON = 1;

export interface TouchStickOptions {
  /** Centre in the safe area, normalised (0..1, y down). */
  x: number;
  y: number;
  /** Knob travel in CSS px (default 60). */
  radius?: number;
  /** Normalised activation zone [x0, y0, x1, y1]; default: a circle of 1.5 × radius around the centre. */
  zone?: [number, number, number, number];
  /** The stick re-centres where a touch begins inside its zone (default false). */
  floating?: boolean;
  /** Radial dead zone as a fraction of the radius (default 0.1). */
  deadZone?: number;
}

export interface TouchButtonOptions {
  x: number;
  y: number;
  /** CSS px (default 36); touches up to hitScale × radius away count (default 1.3). */
  radius?: number;
  hitScale?: number;
  /** A touch that slides onto the button presses it (default false). */
  slideIn?: boolean;
  /** Text an overlay draws on the button. */
  label?: string;
}

export interface TouchControlsOptions {
  /** 'auto' (default): shown after a touch, hidden after mouse or keyboard input. */
  visibility?: 'auto' | 'always' | 'never';
  /** Pointer types that use the controls (default ['touch']; add 'mouse' to try them with a mouse). */
  pointerTypes?: readonly PointerTypeName[];
  /** Insets in CSS px: top, right, bottom, left. */
  safeArea?: [number, number, number, number];
  /** Controls answer only while visible (default false: hidden controls still work, as on a phone without the overlay). */
  onlyWhenVisible?: boolean;
}

export interface TouchControls extends InputProcessor {
  /** Read-only, like `version` (plain fields: accessors would make this a slow dictionary-mode object). */
  count: number;
  readonly names: readonly string[];
  readonly labels: readonly string[];
  readonly kind: Uint8Array;
  /** Resolved layout, CSS px relative to the element. */
  readonly centerX: Float32Array;
  readonly centerY: Float32Array;
  readonly radius: Float32Array;
  /** Stick base (moves for floating sticks) and knob. */
  readonly originX: Float32Array;
  readonly originY: Float32Array;
  readonly knobX: Float32Array;
  readonly knobY: Float32Array;
  /** Stick value (−1..1, y up) or button value (0/1). */
  readonly valueX: Float32Array;
  readonly valueY: Float32Array;
  readonly held: Uint8Array;
  /** First control id of each control in input.controls (sticks use two). */
  readonly controlId: Int32Array;
  readonly safeArea: Float32Array;
  visible: boolean;
  visibility: 'auto' | 'always' | 'never';
  /** Bumped when anything an overlay draws changes. */
  version: number;
  stick(name: string, options: TouchStickOptions): number;
  button(name: string, options: TouchButtonOptions): number;
  setSafeArea(top: number, right: number, bottom: number, left: number): void;
  /** Index of a control by name, or −1. */
  index(name: string): number;
}

const MAX_CONTROLS = 32;

export function createTouchControls(input: Input, o: TouchControlsOptions = {}): TouchControls {
  const types = o.pointerTypes ? pointerMaskOf(o.pointerTypes) : MASK_TOUCH;
  const onlyVisible = o.onlyWhenVisible ?? false;
  const names: string[] = [], labels: string[] = [];
  const f = (): Float32Array => new Float32Array(MAX_CONTROLS);
  const kind = new Uint8Array(MAX_CONTROLS);
  const nx = f(), ny = f(), rad = f(), hit = f(), dead = f();
  const zone = new Float32Array(MAX_CONTROLS * 4);
  const hasZone = new Uint8Array(MAX_CONTROLS), floating = new Uint8Array(MAX_CONTROLS), slide = new Uint8Array(MAX_CONTROLS);
  const centerX = f(), centerY = f(), originX = f(), originY = f(), knobX = f(), knobY = f(), valueX = f(), valueY = f();
  const held = new Uint8Array(MAX_CONTROLS), pressedNow = new Uint8Array(MAX_CONTROLS), releasedNow = new Uint8Array(MAX_CONTROLS);
  const slot = new Int32Array(MAX_CONTROLS).fill(-1), pid = new Int32Array(MAX_CONTROLS);
  const controlId = new Int32Array(MAX_CONTROLS);
  const safe = new Float32Array(4);
  if (o.safeArea) safe.set(o.safeArea);
  let count = 0, laidW = -1, laidH = -1;

  const typeBit = (t: number): number => t === POINTER_MOUSE ? MASK_MOUSE : t === POINTER_PEN ? MASK_PEN : MASK_TOUCH;

  function layout(): void {
    const w = input.width, h = input.height;
    const left = safe[3], top = safe[0];
    const sw = Math.max(0, w - safe[1] - safe[3]), sh = Math.max(0, h - safe[0] - safe[2]);
    for (let i = 0; i < count; i++) {
      centerX[i] = left + nx[i] * sw;
      centerY[i] = top + ny[i] * sh;
      if (!held[i] || !floating[i]) { originX[i] = centerX[i]; originY[i] = centerY[i]; }
      if (!held[i]) { knobX[i] = originX[i]; knobY[i] = originY[i]; }
    }
    laidW = w; laidH = h;
    tc.version++;
  }

  function release(i: number): void {
    const p = input.pointers, s = slot[i];
    if (s >= 0 && p.owner[s] === OWNER_TOUCH_CONTROLS && p.id[s] === pid[i]) p.owner[s] = 0;
    slot[i] = -1;
    if (held[i]) { held[i] = 0; releasedNow[i] = 1; }
    valueX[i] = 0; valueY[i] = 0;
    tc.version++;
  }

  function track(i: number): void {
    const p = input.pointers, s = slot[i];
    if (kind[i] === TOUCH_BUTTON) {
      // A button stays held while its touch stays down, wherever it moves.
      return;
    }
    let dx = p.x[s] - originX[i], dy = p.y[s] - originY[i];
    const r = rad[i];
    const m = Math.sqrt(dx * dx + dy * dy);
    if (m > r) { dx *= r / m; dy *= r / m; }
    const nxk = originX[i] + dx, nyk = originY[i] + dy;
    if (nxk !== knobX[i] || nyk !== knobY[i]) { knobX[i] = nxk; knobY[i] = nyk; tc.version++; }
    const t = m > r ? 1 : m / r, dz = dead[i];
    if (t <= dz || m === 0) { valueX[i] = 0; valueY[i] = 0; }
    else {
      const k = (t - dz) / (1 - dz) / (m > r ? r : m);
      valueX[i] = dx * k; valueY[i] = -dy * k;
    }
  }

  const tc: TouchControls = {
    order: 100,
    count: 0,
    names, labels, kind, centerX, centerY, radius: rad, originX, originY, knobX, knobY, valueX, valueY, held, controlId,
    safeArea: safe,
    visible: o.visibility === 'always',
    visibility: o.visibility ?? 'auto',
    version: 0,

    stick(name, so) {
      if (count >= MAX_CONTROLS) throw new EngineError('touch controls: too many controls');
      const i = count++;
      tc.count = count;
      names.push(name); labels.push('');
      kind[i] = TOUCH_STICK; nx[i] = so.x; ny[i] = so.y; rad[i] = so.radius ?? 60; hit[i] = 1.5; dead[i] = so.deadZone ?? 0.1;
      floating[i] = so.floating ? 1 : 0;
      if (so.zone) { hasZone[i] = 1; zone.set(so.zone, i * 4); }
      controlId[i] = input.defineControl(name, 2);
      laidW = -1;
      return i;
    },
    button(name, bo) {
      if (count >= MAX_CONTROLS) throw new EngineError('touch controls: too many controls');
      const i = count++;
      tc.count = count;
      names.push(name); labels.push(bo.label ?? '');
      kind[i] = TOUCH_BUTTON; nx[i] = bo.x; ny[i] = bo.y; rad[i] = bo.radius ?? 36; hit[i] = bo.hitScale ?? 1.3;
      slide[i] = bo.slideIn ? 1 : 0;
      controlId[i] = input.defineControl(name, 1);
      laidW = -1;
      return i;
    },
    setSafeArea(top, right, bottom, left) {
      safe[0] = top; safe[1] = right; safe[2] = bottom; safe[3] = left;
      laidW = -1;
    },
    index(name) { return names.indexOf(name); },

    update() {
      if (input.width !== laidW || input.height !== laidH) layout();
      pressedNow.fill(0); releasedNow.fill(0);
      const p = input.pointers;
      // Visibility follows the last kind of input.
      if (tc.visibility === 'auto') {
        let touched = false, other = false;
        for (let s = 0; s < p.capacity; s++) {
          if (!p.used[s] || !p.began[s]) continue;
          if (p.type[s] === POINTER_MOUSE) other = true; else touched = true;
        }
        if (input.keyboard.state.presses > 0) other = true;
        const v = touched ? true : other ? false : tc.visible;
        if (v !== tc.visible) { tc.visible = v; tc.version++; }
      } else {
        const v = tc.visibility === 'always';
        if (v !== tc.visible) { tc.visible = v; tc.version++; }
      }
      const active = !input.pointerBlocked && (!onlyVisible || tc.visible);
      for (let i = 0; i < count; i++) {
        const s = slot[i];
        if (s < 0) continue;
        if (!active || !p.used[s] || p.id[s] !== pid[i] || p.owner[s] !== OWNER_TOUCH_CONTROLS || !p.contact[s]) {
          release(i);
          // The knob goes back to the centre here, not in release(): a release is rare, so V8 may run that function
          // unoptimised, where every fraction read from a typed array is a new heap number.
          originX[i] = centerX[i]; originY[i] = centerY[i];
          knobX[i] = originX[i]; knobY[i] = originY[i];
        } else track(i);
      }
      if (active) {
        for (let s = 0; s < p.capacity; s++) {
          if (!p.used[s] || p.owner[s] !== 0 || !p.contact[s] || !(types & typeBit(p.type[s]))) continue;
          // A touch that began this frame is judged where it went down (it may have moved since). The test is written
          // out here, not in a function: a fraction read in a function V8 has not optimised (one called rarely, or sent
          // back after inputs of other shapes) is a new heap number.
          const x = p.began[s] ? p.downX[s] : p.x[s], y = p.began[s] ? p.downY[s] : p.y[s];
          for (let i = 0; i < count; i++) {
            if (slot[i] >= 0) continue;
            if (!p.began[s] && !(kind[i] === TOUCH_BUTTON && slide[i])) continue;
            let inside: boolean;
            if (hasZone[i]) {
              const sw = Math.max(1, input.width - safe[1] - safe[3]), sh = Math.max(1, input.height - safe[0] - safe[2]);
              const u = (x - safe[3]) / sw, v = (y - safe[0]) / sh, z = i * 4;
              inside = u >= zone[z] && u <= zone[z + 2] && v >= zone[z + 1] && v <= zone[z + 3];
            } else {
              const dx = x - centerX[i], dy = y - centerY[i], r = rad[i] * hit[i];
              inside = dx * dx + dy * dy <= r * r;
            }
            if (!inside) continue;
            slot[i] = s; pid[i] = p.id[s];
            p.owner[s] = OWNER_TOUCH_CONTROLS;
            held[i] = 1; pressedNow[i] = 1;
            if (kind[i] === TOUCH_STICK && (floating[i] || hasZone[i])) {
              originX[i] = floating[i] ? x : centerX[i];
              originY[i] = floating[i] ? y : centerY[i];
            }
            if (kind[i] === TOUCH_BUTTON) { valueX[i] = 1; valueY[i] = 0; }
            track(i);
            tc.version++;
            break;
          }
        }
      }
      const c = input.controls, e = input.frameEdges;
      for (let i = 0; i < count; i++) {
        const id = controlId[i];
        const edge = (pressedNow[i] ? CONTROL_PRESSED : 0) | (releasedNow[i] ? CONTROL_RELEASED : 0);
        if (kind[i] === TOUCH_STICK) {
          c[id] = valueX[i]; c[id + 1] = valueY[i];
          e[id] = edge; e[id + 1] = edge;
        } else {
          c[id] = held[i] || pressedNow[i] ? 1 : 0;
          e[id] = edge;
        }
      }
    },
    reset() {
      for (let i = 0; i < count; i++) { slot[i] = -1; held[i] = 0; valueX[i] = 0; valueY[i] = 0; knobX[i] = originX[i] = centerX[i]; knobY[i] = originY[i] = centerY[i]; }
      tc.version++;
    },
  };

  input.addProcessor(tc);
  return tc;
}

/**
 * Safe-area insets (top, right, bottom, left) in CSS px from env(safe-area-inset-*),
 * read through a probe element. Call at load and on resize; it allocates.
 */
export function readSafeArea(doc: Document, out: Float32Array | number[] = new Float32Array(4)): Float32Array | number[] {
  const el = doc.createElement('div');
  el.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;' +
    'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
  doc.body.appendChild(el);
  const cs = getComputedStyle(el);
  out[0] = parseFloat(cs.paddingTop) || 0; out[1] = parseFloat(cs.paddingRight) || 0;
  out[2] = parseFloat(cs.paddingBottom) || 0; out[3] = parseFloat(cs.paddingLeft) || 0;
  el.remove();
  return out;
}

export interface TouchOverlay extends InputProcessor {
  readonly canvas: HTMLCanvasElement;
  detach(): void;
}

/**
 * A canvas over `container` that draws the controls while they are visible. It
 * ignores pointer events and redraws only when the controls or the size change.
 */
export function createTouchOverlay(tc: TouchControls, input: Input, container: HTMLElement): TouchOverlay {
  const canvas = container.ownerDocument.createElement('canvas');
  canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;touch-action:none';
  container.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  let drawn = -1, w = 0, h = 0, shown = false;
  const TAU = Math.PI * 2;
  const overlay: TouchOverlay = {
    order: 900,
    canvas,
    update() {
      const dpr = input.dpr;
      const bw = Math.max(1, Math.round(input.width * dpr)), bh = Math.max(1, Math.round(input.height * dpr));
      if (bw !== w || bh !== h) { canvas.width = w = bw; canvas.height = h = bh; drawn = -1; }
      if (!ctx || (drawn === tc.version && shown === tc.visible)) return;
      drawn = tc.version; shown = tc.visible;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, input.width, input.height);
      if (!tc.visible) return;
      ctx.lineWidth = 2;
      ctx.font = '600 15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < tc.count; i++) {
        const r = tc.radius[i];
        if (tc.kind[i] === TOUCH_STICK) {
          ctx.strokeStyle = 'rgba(255,255,255,0.45)';
          ctx.fillStyle = 'rgba(255,255,255,0.08)';
          ctx.beginPath(); ctx.arc(tc.originX[i], tc.originY[i], r, 0, TAU); ctx.fill(); ctx.stroke();
          ctx.fillStyle = tc.held[i] ? 'rgba(255,255,255,0.7)' : 'rgba(255,255,255,0.35)';
          ctx.beginPath(); ctx.arc(tc.knobX[i], tc.knobY[i], r * 0.45, 0, TAU); ctx.fill();
        } else {
          ctx.fillStyle = tc.held[i] ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.15)';
          ctx.strokeStyle = 'rgba(255,255,255,0.5)';
          ctx.beginPath(); ctx.arc(tc.centerX[i], tc.centerY[i], r, 0, TAU); ctx.fill(); ctx.stroke();
          const label = tc.labels[i];
          if (label) { ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillText(label, tc.centerX[i], tc.centerY[i]); }
        }
      }
    },
    detach() {
      input.removeProcessor(overlay);
      canvas.remove();
    },
  };
  input.addProcessor(overlay);
  return overlay;
}

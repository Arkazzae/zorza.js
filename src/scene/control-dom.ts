// The listeners the flight, map and arcball controls share: up to two pointers with capture, the claim hook, the
// wheel, the context menu and keys, and a remove that undoes all of it. Handlers run on input only, never per frame.

import type { PointerClaim } from './pointer-claim.ts';
import { at, locate } from './pointer-place.ts';

/** The pointers a control holds: `count` of them, their ids and last places on the element (pointer-place.ts). */
export interface HeldPointers {
  count: number;
  readonly ids: number[];
  readonly xs: number[];
  readonly ys: number[];
}

export interface ControlHandlers {
  /** The control's claim hook at the time of the press. */
  claim(): PointerClaim | null;
  /** A tool took a pointer: drop motion still in progress. */
  claimed(): void;
  /** A press with `held.count` pointers already down (0 or 1), at `at` (pointer-place.ts). Return false to leave it. */
  down(event: PointerEvent, held: HeldPointers): boolean;
  /** Pointer `index` moved by (dx, dy) CSS pixels; `held` has its new position. */
  move(event: PointerEvent, held: HeldPointers, index: number, dx: number, dy: number): void;
  /** A pointer left and `held` no longer has it. */
  up(event: PointerEvent, held: HeldPointers): void;
  wheel(event: WheelEvent): void;
  /** Whether the context menu is kept from opening. */
  menu(): boolean;
  keyDown(event: KeyboardEvent): void;
  keyUp?(event: KeyboardEvent): void;
  /** The key target lost focus: held keys will not report their release. */
  blur?(): void;
}

/** Listens on `element` and `keyTarget`; returns the function that removes it all. */
export function listenControl(element: HTMLElement, keyTarget: EventTarget, h: ControlHandlers): () => void {
  const held: HeldPointers = { count: 0, ids: [-1, -1], xs: [0, 0], ys: [0, 0] };
  const { ids, xs, ys } = held;
  const slot = (id: number): number => held.count > 0 && id === ids[0] ? 0 : held.count > 1 && id === ids[1] ? 1 : -1;
  const down = (e: PointerEvent): void => {
    const claim = h.claim();
    if (claim !== null && claim(e)) { h.claimed(); return; }
    if (held.count >= 2 || slot(e.pointerId) >= 0) return;
    locate(e, element);
    if (!h.down(e, held)) return;
    const s = held.count++;
    ids[s] = e.pointerId; xs[s] = at[0]; ys[s] = at[1];
    // Pointer Events: it throws while the pointer is locked, when every mouse event reaches the locked element anyway.
    try { element.setPointerCapture(e.pointerId); } catch { /* locked, or no such pointer */ }
  };
  const move = (e: PointerEvent): void => {
    const s = slot(e.pointerId);
    if (s < 0) return;
    locate(e, element);
    const dx = at[0] - xs[s], dy = at[1] - ys[s];
    xs[s] = at[0]; ys[s] = at[1];
    h.move(e, held, s, dx, dy);
  };
  const up = (e: PointerEvent): void => {
    const s = slot(e.pointerId);
    if (s < 0) return;
    if (element.hasPointerCapture(e.pointerId)) element.releasePointerCapture(e.pointerId);
    if (s === 0 && held.count === 2) { ids[0] = ids[1]; xs[0] = xs[1]; ys[0] = ys[1]; }
    held.count--;
    ids[held.count] = -1;
    h.up(e, held);
  };
  const wheel = (e: WheelEvent): void => h.wheel(e);
  const menu = (e: Event): void => { if (h.menu()) e.preventDefault(); };
  const keyDown = (e: Event): void => h.keyDown(e as KeyboardEvent);
  const keyUp = (e: Event): void => h.keyUp?.(e as KeyboardEvent);
  const blur = (): void => h.blur?.();

  const touchAction = element.style.touchAction;
  element.style.touchAction = 'none'; // the page must not scroll or zoom under a touch drag
  element.addEventListener('pointerdown', down);
  element.addEventListener('pointermove', move);
  element.addEventListener('pointerup', up);
  element.addEventListener('pointercancel', up);
  element.addEventListener('lostpointercapture', up);
  element.addEventListener('wheel', wheel, { passive: false });
  element.addEventListener('contextmenu', menu);
  keyTarget.addEventListener('keydown', keyDown);
  keyTarget.addEventListener('keyup', keyUp);
  keyTarget.addEventListener('blur', blur);
  return () => {
    element.removeEventListener('pointerdown', down);
    element.removeEventListener('pointermove', move);
    element.removeEventListener('pointerup', up);
    element.removeEventListener('pointercancel', up);
    element.removeEventListener('lostpointercapture', up);
    element.removeEventListener('wheel', wheel);
    element.removeEventListener('contextmenu', menu);
    keyTarget.removeEventListener('keydown', keyDown);
    keyTarget.removeEventListener('keyup', keyUp);
    keyTarget.removeEventListener('blur', blur);
    for (let s = 0; s < held.count; s++) if (element.hasPointerCapture(ids[s])) element.releasePointerCapture(ids[s]);
    ids[0] = ids[1] = -1; held.count = 0;
    element.style.touchAction = touchAction;
  };
}

/** Pixels per wheel unit for WheelEvent.deltaMode: pixels, lines, pages. */
export const wheelPixels = (e: WheelEvent): number => e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1);

// Pointer gestures: tap, double tap, long press, drag (one pointer) and
// pinch / rotate / pan (two touches), plus Ctrl+wheel and trackpad pinch as
// zoom. Thresholds are CSS px and seconds. Pointers owned by another helper
// (touch controls, look zone, picking drag) are ignored; a recognised drag or
// pinch takes its pointers so nothing else acts on them. A drag is never
// recognised in the frame its press began, so helpers the game updates after
// beginFrame() (picking drags) can take the pointer first.

import {
  MASK_ALL_POINTERS, MASK_MOUSE, MASK_PEN, MASK_TOUCH, OWNER_GESTURES, POINTER_MOUSE, POINTER_PEN, POINTER_TOUCH, mouseMaskOf, pointerMaskOf,
  POINTER_TYPE_NAMES, type MouseButtonName, type PointerTypeName,
} from './codes.ts';
import type { Input, InputProcessor } from './input.ts';

export interface GestureOptions {
  /** Most a tap may move (10 px) and last (0.25 s). */
  tapSlop?: number;
  tapTime?: number;
  /** Second tap within this time (0.3 s) and distance (30 px) of the first. */
  doubleTapTime?: number;
  doubleTapSlop?: number;
  /** Still for this long (0.5 s) is a long press. */
  longPressTime?: number;
  /** Movement that starts a drag (10 px). */
  dragThreshold?: number;
  /** Pointer types that make gestures (default all). */
  pointerTypes?: readonly PointerTypeName[];
  /** Mouse buttons that make gestures (default left). */
  mouseButtons?: readonly MouseButtonName[];
  /** Take the pointers of a recognised drag or pinch (default true). */
  claim?: boolean;
}

const IDLE = 0, PENDING = 1, DRAG = 2, PINCH = 3, WAIT = 4;

export interface Gestures extends InputProcessor {
  // Edges, true for one frame.
  tap: boolean;
  doubleTap: boolean;
  longPress: boolean;
  dragStart: boolean;
  dragEnd: boolean;
  /** The drag ended by cancel (pointer cancel, focus loss, another helper took the pointer, a second finger). */
  dragCancelled: boolean;
  pinchStart: boolean;
  pinchEnd: boolean;
  /** Position of the last tap, double tap, long press or drag sample, CSS px. */
  x: number;
  y: number;
  /** The kind of pointer that made the last gesture ('' before the first). */
  pointerType: PointerTypeName | '';
  dragging: boolean;
  dragStartX: number;
  dragStartY: number;
  /** Drag movement this frame and since the start. */
  dragDX: number;
  dragDY: number;
  dragTotalX: number;
  dragTotalY: number;
  pinching: boolean;
  /** Pinch distance ratio since the start, and this frame. */
  scale: number;
  scaleDelta: number;
  /** Twist in radians since the start, and this frame (counter-clockwise on screen is positive). */
  rotation: number;
  rotationDelta: number;
  centerX: number;
  centerY: number;
  /** Two-finger centroid movement this frame. */
  panX: number;
  panY: number;
  /** Zoom ratio this frame from pinch and Ctrl+wheel together (1 = none). */
  zoom: number;
  tapSlop: number;
  tapTime: number;
  doubleTapTime: number;
  doubleTapSlop: number;
  longPressTime: number;
  dragThreshold: number;
}

export function createGestures(input: Input, o: GestureOptions = {}): Gestures {
  const types = o.pointerTypes ? pointerMaskOf(o.pointerTypes) : MASK_ALL_POINTERS;
  const buttons = o.mouseButtons ? mouseMaskOf(o.mouseButtons) : 1;
  const claim = o.claim ?? true;
  let state = IDLE, s0 = -1, id0 = 0, s1 = -1, id1 = 0, longFired = false;
  // Doubles live in a typed array: closure variables holding doubles are boxed on every write.
  const v = new Float64Array(11);
  const START_X = 0, START_Y = 1, START_T = 2, TAP_T = 3, TAP_X = 4, TAP_Y = 5, D0 = 6, PREV_D = 7, PREV_A = 8, PREV_CX = 9, PREV_CY = 10;
  v[TAP_T] = -Infinity; v[D0] = 1; v[PREV_D] = 1;

  const p = input.pointers;
  const typeBit = (t: number): number => t === POINTER_MOUSE ? MASK_MOUSE : t === POINTER_PEN ? MASK_PEN : MASK_TOUCH;

  /** The slot is still the pointer we track and nobody else took it. */
  function valid(s: number, id: number): boolean {
    return s >= 0 && p.used[s] === 1 && p.id[s] === id && (p.owner[s] === 0 || p.owner[s] === OWNER_GESTURES);
  }
  function began(s: number): boolean {
    if (!p.used[s] || p.owner[s] !== 0 || !(types & typeBit(p.type[s]))) return false;
    return p.type[s] === POINTER_MOUSE ? (p.pressed[s] & buttons) !== 0 : p.began[s] === 1;
  }
  function lifted(s: number): boolean {
    return p.type[s] === POINTER_MOUSE ? (p.released[s] & buttons) !== 0 && (p.buttons[s] & buttons) === 0 : p.lifted[s] === 1;
  }
  function anyContact(): boolean {
    for (let s = 0; s < p.capacity; s++) {
      if (!p.used[s] || p.ended[s] || !(types & typeBit(p.type[s]))) continue;
      if (p.type[s] === POINTER_MOUSE ? (p.buttons[s] & buttons) !== 0 : p.contact[s] === 1) return true;
    }
    return false;
  }
  function releaseOwn(): void {
    if (s0 >= 0 && p.owner[s0] === OWNER_GESTURES && p.id[s0] === id0) p.owner[s0] = 0;
    if (s1 >= 0 && p.owner[s1] === OWNER_GESTURES && p.id[s1] === id1) p.owner[s1] = 0;
  }
  function startPinch(a: number, b: number): void {
    s0 = a; id0 = p.id[a]; s1 = b; id1 = p.id[b];
    const dx = p.x[b] - p.x[a], dy = p.y[b] - p.y[a];
    v[D0] = v[PREV_D] = Math.max(1, Math.sqrt(dx * dx + dy * dy));
    v[PREV_A] = Math.atan2(-dy, dx);
    v[PREV_CX] = (p.x[a] + p.x[b]) * 0.5; v[PREV_CY] = (p.y[a] + p.y[b]) * 0.5;
    g.scale = 1; g.rotation = 0; g.centerX = v[PREV_CX]; g.centerY = v[PREV_CY];
    g.pinching = true; g.pinchStart = true;
    if (claim) { p.owner[a] = OWNER_GESTURES; p.owner[b] = OWNER_GESTURES; }
    state = PINCH;
  }
  function endDrag(cancelled: boolean): void {
    g.dragging = false; g.dragEnd = true; g.dragCancelled = cancelled;
  }
  /** A second touch that began this frame, other than `s`. */
  function secondTouch(s: number): number {
    if (p.type[s] !== POINTER_TOUCH) return -1;
    for (let k = 0; k < p.capacity; k++) if (k !== s && p.type[k] === POINTER_TOUCH && began(k)) return k;
    return -1;
  }

  const g: Gestures = {
    order: 300,
    tap: false, doubleTap: false, longPress: false, dragStart: false, dragEnd: false, dragCancelled: false,
    pinchStart: false, pinchEnd: false, x: 0, y: 0, pointerType: '',
    dragging: false, dragStartX: 0, dragStartY: 0, dragDX: 0, dragDY: 0, dragTotalX: 0, dragTotalY: 0,
    pinching: false, scale: 1, scaleDelta: 1, rotation: 0, rotationDelta: 0, centerX: 0, centerY: 0, panX: 0, panY: 0, zoom: 1,
    tapSlop: o.tapSlop ?? 10, tapTime: o.tapTime ?? 0.25, doubleTapTime: o.doubleTapTime ?? 0.3, doubleTapSlop: o.doubleTapSlop ?? 30,
    longPressTime: o.longPressTime ?? 0.5, dragThreshold: o.dragThreshold ?? 10,

    update() {
      g.tap = false; g.doubleTap = false; g.longPress = false; g.dragStart = false; g.dragEnd = false; g.dragCancelled = false;
      g.pinchStart = false; g.pinchEnd = false; g.dragDX = 0; g.dragDY = 0; g.scaleDelta = 1; g.rotationDelta = 0; g.panX = 0; g.panY = 0;
      const now = input.time;
      if (input.pointerBlocked) {
        if (state === DRAG) endDrag(true);
        if (state === PINCH) { g.pinching = false; g.pinchEnd = true; }
        releaseOwn();
        state = anyContact() ? WAIT : IDLE;
      }
      if (state === WAIT && !anyContact()) state = IDLE;
      if (state === IDLE) {
        for (let s = 0; s < p.capacity; s++) {
          if (!began(s)) continue;
          const second = secondTouch(s);
          if (second >= 0) { startPinch(s, second); break; }
          s0 = s; id0 = p.id[s]; s1 = -1;
          v[START_X] = p.downX[s]; v[START_Y] = p.downY[s]; v[START_T] = now; longFired = false;
          g.pointerType = POINTER_TYPE_NAMES[p.type[s]];
          state = PENDING;
          // A press and release inside one frame still has to be judged below.
          break;
        }
      }
      if (state === PENDING) {
        if (!valid(s0, id0)) { state = IDLE; }
        else {
          const x = p.x[s0], y = p.y[s0];
          const dx = x - v[START_X], dy = y - v[START_Y], dist = Math.sqrt(dx * dx + dy * dy);
          const second = secondTouch(s0);
          if (second >= 0) startPinch(s0, second);
          else if (p.cancelled[s0]) state = IDLE;
          else if (lifted(s0)) {
            if (!longFired && dist <= g.tapSlop && now - v[START_T] <= g.tapTime * 1000) {
              g.tap = true; g.x = x; g.y = y;
              const tx = x - v[TAP_X], ty = y - v[TAP_Y];
              if (now - v[TAP_T] <= g.doubleTapTime * 1000 && tx * tx + ty * ty <= g.doubleTapSlop * g.doubleTapSlop) {
                g.doubleTap = true; v[TAP_T] = -Infinity;
              } else { v[TAP_T] = now; v[TAP_X] = x; v[TAP_Y] = y; }
            }
            state = anyContact() ? WAIT : IDLE;
          } else if (dist > g.dragThreshold && !p.began[s0]) {
            // Not in the press frame: the game's own picking (which runs after beginFrame)
            // gets the first chance to take the pointer.
            state = DRAG;
            g.dragging = true; g.dragStart = true;
            g.dragStartX = v[START_X]; g.dragStartY = v[START_Y];
            g.dragTotalX = dx; g.dragTotalY = dy; g.dragDX = dx; g.dragDY = dy;
            g.x = x; g.y = y;
            if (claim) p.owner[s0] = OWNER_GESTURES;
          } else if (!longFired && now - v[START_T] >= g.longPressTime * 1000) {
            longFired = true; g.longPress = true; g.x = x; g.y = y;
          }
        }
      } else if (state === DRAG) {
        if (!valid(s0, id0) || p.cancelled[s0]) { endDrag(true); releaseOwn(); state = anyContact() ? WAIT : IDLE; }
        else {
          const second = secondTouch(s0);
          if (second >= 0) { endDrag(true); startPinch(s0, second); }
          else {
            g.dragDX = p.dx[s0]; g.dragDY = p.dy[s0];
            g.x = p.x[s0]; g.y = p.y[s0];
            g.dragTotalX = g.x - g.dragStartX; g.dragTotalY = g.y - g.dragStartY;
            if (lifted(s0)) { endDrag(false); releaseOwn(); state = anyContact() ? WAIT : IDLE; }
          }
        }
      } else if (state === PINCH) {
        if (!valid(s0, id0) || !valid(s1, id1) || p.cancelled[s0] || p.cancelled[s1] || lifted(s0) || lifted(s1) || p.ended[s0] || p.ended[s1]) {
          g.pinching = false; g.pinchEnd = true;
          releaseOwn();
          state = anyContact() ? WAIT : IDLE;
        } else {
          const dx = p.x[s1] - p.x[s0], dy = p.y[s1] - p.y[s0];
          const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
          const a = Math.atan2(-dy, dx);
          let da = a - v[PREV_A];
          if (da > Math.PI) da -= 2 * Math.PI; else if (da < -Math.PI) da += 2 * Math.PI;
          const cx = (p.x[s0] + p.x[s1]) * 0.5, cy = (p.y[s0] + p.y[s1]) * 0.5;
          g.scaleDelta = d / v[PREV_D]; g.scale = d / v[D0];
          g.rotationDelta = da; g.rotation += da;
          g.panX = cx - v[PREV_CX]; g.panY = cy - v[PREV_CY];
          g.centerX = cx; g.centerY = cy;
          v[PREV_D] = d; v[PREV_A] = a; v[PREV_CX] = cx; v[PREV_CY] = cy;
        }
      }
      g.zoom = g.scaleDelta * (input.mouse.zoom !== 0 ? Math.exp(input.mouse.zoom) : 1);
    },

    reset() {
      state = IDLE; s0 = -1; s1 = -1; v[TAP_T] = -Infinity; longFired = false;
      g.dragging = false; g.pinching = false; g.scale = 1; g.rotation = 0; g.zoom = 1;
    },
  };

  input.addProcessor(g);
  return g;
}

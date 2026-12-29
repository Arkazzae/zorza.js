// Pointer events of scene objects (Instance.on, src/scene/instance.ts): the listeners on the canvas and the dispatcher.
// Loaded by a scene's first on(), so a game without events has none of this in its download or its frame.
//
// Each DOM pointer event is turned into a ray through the camera of the last frame that showed the scene in the canvas,
// picked against the meshes that say `pick: true` (Scene.pick), and handed to the listeners of the object hit, nearest
// first. 'pointerover' and 'pointerout' follow the object under each pointer; a touch has one only while it presses.
// 'click' is a down and an up on the same object. A listener may remove its object, or another one, or destroy the
// scene: each call first asks whether the object is still alive, and works on a copy of the listener list.

import type { viewAt } from '../scene-contract/views.ts';
import { fromNdc } from '../core/math/ray.ts';
import type { createMeshHit } from './instance-transform.ts';
import { at, locate, type PlacedElement } from './pointer-place.ts';
import type { Instance, InstanceEventType, InstancePointerEvent, ObjectRoot } from './instance.ts';

const DOWN = 0, UP = 1, MOVE = 2, OVER = 3, OUT = 4, CLICK = 5;
const NAMES: readonly InstanceEventType[] = ['pointerdown', 'pointerup', 'pointermove', 'pointerover', 'pointerout', 'click'];
const DOM_TYPES = ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'pointerleave'] as const;

/** What one pointer is over, what it pressed, and whether it is down. */
interface PointerState { over: Instance | null; pressed: Instance | null; down: boolean }

/** The fields of a DOM PointerEvent the dispatcher reads. */
export interface PointerInput {
  readonly type: string;
  readonly pointerId: number;
  readonly pointerType: string;
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
}

interface EventCanvas extends PlacedElement {
  addEventListener(type: string, fn: (e: PointerInput) => void): void;
  removeEventListener(type: string, fn: (e: PointerInput) => void): void;
  setPointerCapture?(id: number): void;
}

/**
 * What the dispatcher uses of modules every start has, handed over by instance.ts: an import of them from here would
 * split the files of every 3D start.
 */
export interface EventTools {
  readonly viewAt: typeof viewAt;
  readonly createMeshHit: typeof createMeshHit;
}

/** Installs the canvas listeners of `root`'s scene; stop() takes them off (the scene's destroy calls it). */
export function startEvents(root: ObjectRoot, { viewAt, createMeshHit }: EventTools): { stop(): void } {
  const canvas = root.ops.canvas as unknown as EventCanvas;
  if (typeof canvas.addEventListener !== 'function' || typeof canvas.getBoundingClientRect !== 'function') {
    console.error('[zorza] on: pointer events need an HTMLCanvasElement on the page; this canvas has none');
    return { stop() {} };
  }
  const pointers = new Map<number, PointerState>();
  const ray = new Float32Array(6), hit = createMeshHit();
  let x = 0, y = 0, button = -1, stopped = false;

  /** One event to the listeners of `o` (nothing for null, a removed object or one without them). */
  function emit(o: Instance | null, type: number): void {
    if (o === null || stopped || !o.alive) return;
    const list = o._on?.[type];
    if (list === undefined || list.length === 0) return;
    const found = hit.t < Infinity;
    const event: InstancePointerEvent = {
      type: NAMES[type], object: o,
      point: found ? [hit.point[0], hit.point[1], hit.point[2]] : [Number.NaN, Number.NaN, Number.NaN],
      normal: found ? [hit.normal[0], hit.normal[1], hit.normal[2]] : [Number.NaN, Number.NaN, Number.NaN],
      distance: hit.t, x, y, button,
    };
    for (const fn of list.slice()) {
      // An earlier listener may have removed the object or destroyed the scene.
      if (stopped || !o.alive) return;
      fn(event);
    }
  }

  function receive(e: PointerInput): void {
    if (stopped) return;
    if (root.dyn === null) { stop(); return; }
    // In the canvas's own CSS pixels, as InstancePointerEvent says, however the page scales or turns it.
    locate(e as unknown as MouseEvent, canvas);
    x = at[0]; y = at[1]; button = e.button;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const type = e.type, id = e.pointerId, touch = e.pointerType === 'touch';
    const leave = type === 'pointercancel' || type === 'pointerleave';
    const camera = root.ops.camera();
    let o: Instance | null = null;
    hit.t = Infinity;
    if (!leave && camera !== null && x >= 0 && y >= 0 && x < width && y < height) {
      if ('views' in camera) {
        const px = x * camera.width / width, py = y * camera.height / height;
        const i = viewAt(camera.views, camera.plan, px, py);
        if (i >= 0 && camera.views[i].pointerMatrix) {
          const v = camera.views[i], rect = camera.plan.rects[i];
          fromNdc(ray, v.pointerMatrix!, 2 * (px - rect.x) / rect.width - 1, 1 - 2 * (py - rect.y) / rect.height);
          if (root.ops.pick(ray, hit, v.mask)) o = hit.object;
        }
      } else {
        fromNdc(ray, camera.invViewProj, (x / width) * 2 - 1, 1 - (y / height) * 2);
        // A plain frame: what the camera draws.
        if (root.ops.pick(ray, hit, camera.mask)) o = hit.object;
      }
      if (o === null) hit.t = Infinity;
    }
    let p = pointers.get(id);
    if (p === undefined) { p = { over: null, pressed: null, down: false }; pointers.set(id, p); }
    if (type === 'pointerdown') p.down = true;
    // A touch is over something only while it presses.
    const now = !leave && (!touch || p.down) ? o : null;
    if (now !== p.over) {
      const was = p.over;
      p.over = now;
      emit(was, OUT);
      emit(now, OVER);
    }
    if (type === 'pointerdown') {
      p.pressed = o;
      if (o !== null) { try { canvas.setPointerCapture?.(id); } catch { /* a synthetic event has no pointer to capture */ } }
      emit(o, DOWN);
    } else if (type === 'pointermove') {
      emit(o, MOVE);
    } else if (type === 'pointerup') {
      const pressed = p.pressed;
      p.pressed = null; p.down = false;
      emit(o, UP);
      if (pressed !== null && pressed === o) emit(o, CLICK);
      if (touch && p.over !== null) { const was = p.over; p.over = null; emit(was, OUT); }
    } else {
      p.pressed = null; p.down = false;
    }
    if (p.over === null && !p.down) pointers.delete(id);
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    for (const t of DOM_TYPES) canvas.removeEventListener(t, receive);
    pointers.clear();
  }

  for (const t of DOM_TYPES) canvas.addEventListener(t, receive);
  return { stop };
}

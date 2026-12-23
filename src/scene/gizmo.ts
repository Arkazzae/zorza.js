// The transform gizmo (zorzajs/editing): translate, rotate and scale handles drawn as line sets over the scene, and the
// drag that turns pointer motion into a pose in the object's parent space.
//
// One gizmo works in one view: a camera, a canvas and optionally that view's rectangle. Its size on the screen is
// constant, its handles are met where they are drawn, and every drag is computed from the pose and the pointer at its
// press, so no error accumulates. A press that meets no handle is left to whatever else listens; claimPointer keeps the
// camera controls still during a drag.
//
// Per frame (update) it allocates nothing and uploads nothing while the camera, the object and the pointer rest.

import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { ViewRect } from '../scene-contract/views.ts';
import { checkVisibilityBits } from '../scene-contract/views.ts';
import type { Scene } from '../engine.ts';
import type { LineSet } from '../render/line-pass.ts';
import type { LinesDesc } from '../render/lines.ts';
import { checkView, readView, type EditingCanvas } from './editing-view.ts';
import {
  CENTRE, handleShapes, HIGHLIGHT, type GizmoHandle, type GizmoMode, type HandleShape,
} from './gizmo-handles.ts';
import {
  axisParameter, movedLocal, planeHit, pointerRay, projectPoint, quatAxisAngle, quatRotate, segmentDistance,
  snap, turnedLocal, unitsPerPixel,
} from './gizmo-math.ts';
import {
  copyTransform, createTarget, createTransform, targetOf, type GizmoObject, type GizmoTransform, type Target,
} from './gizmo-target.ts';

/** The axes the translate and rotate handles follow: the world's, or the object's own. */
export type GizmoSpace = 'world' | 'local';

/** Steps a drag moves in; 0 or absent is off. */
export interface GizmoSnap {
  /** Metres, along each axis of the gizmo, from where the drag began. @default 0 */
  translate?: number;
  /** Radians of a turn from where the drag began. @default 0 */
  rotate?: number;
  /** Steps of the scale factor: 0.25 gives 1, 1.25, 1.5 … @default 0 */
  scale?: number;
}

/**
 * One drag, from press to release. A new object for each drag, so it may be kept as an undo entry; `after` is updated
 * while the drag lasts.
 */
export interface GizmoChange {
  readonly object: GizmoObject;
  readonly mode: GizmoMode;
  readonly handle: GizmoHandle;
  /** The pose at the press, in the object's parent space. */
  readonly before: GizmoTransform;
  /** The pose now; after onCancel it equals `before` again, where that could be written back (GizmoOptions.onCancel). */
  readonly after: GizmoTransform;
  /** Whether `after` differs from `before`. */
  changed: boolean;
}

/** The canvas a gizmo listens on. */
export interface GizmoCanvas extends EditingCanvas {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  getBoundingClientRect(): { readonly left: number; readonly top: number };
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
  hasPointerCapture?(pointerId: number): boolean;
}

/** The settings of createGizmo. */
export interface GizmoOptions {
  /** The camera of the view the gizmo works in. */
  camera: Camera;
  /** The canvas that view draws into; the gizmo listens on it. */
  canvas: GizmoCanvas;
  /** The view's rectangle in output pixels, as CameraView.rect; read at every use. Null is the whole canvas. @default null */
  view?: ViewRect | null;
  /** Visibility bits of the gizmo's lines: camera views whose mask overlaps them draw it. @default every view */
  visibility?: number;
  /** Length of an axis handle in CSS pixels. @default 90 */
  size?: number;
  /** Line width in CSS pixels. @default 2.5 */
  width?: number;
  /** Which handles show. @default 'translate' */
  mode?: GizmoMode;
  /** The axes of the translate and rotate handles. Scale handles always follow the object. @default 'world' */
  space?: GizmoSpace;
  /** The steps a drag moves in. @default off */
  snap?: GizmoSnap;
  /** Where Escape and blur are heard: the window when there is one; null hears neither. @default window */
  keyTarget?: EventTarget | null;
  /** A press took a handle. */
  onStart?(change: GizmoChange): void;
  /** The pose changed during a drag. */
  onChange?(change: GizmoChange): void;
  /** The drag was released. */
  onEnd?(change: GizmoChange): void;
  /**
   * Escape, pointercancel, lost capture, blur, cancel(), or a change of the gizmo or of its object during the drag.
   * An object that was removed, linked into or out of a group, or bound to a body keeps what it has.
   */
  onCancel?(change: GizmoChange): void;
}

/** The handles of one view, made by createGizmo. */
export interface Gizmo {
  /** Moves `object` from now on; a drag in progress is cancelled first. */
  attach(object: GizmoObject): void;
  /** Cancels a drag and hides the gizmo. */
  detach(): void;
  /** The attached object; null without one, and once it was removed. */
  readonly object: GizmoObject | null;
  /** Writing mode, space, camera or view cancels a drag in progress. */
  mode: GizmoMode;
  /** The axes of the translate and rotate handles. */
  space: GizmoSpace;
  /** The camera of the view. */
  camera: Camera;
  /** The view's rectangle in output pixels; null is the whole canvas. */
  view: ViewRect | null;
  /** Read at each pointer move: change it, or its members, at any time (a held Ctrl, say). */
  snap: GizmoSnap;
  /** Whether a handle is held. */
  readonly dragging: boolean;
  /** The handle under the pointer, or held; null without one. */
  readonly handle: GizmoHandle | null;
  /**
   * Give it to a camera control's claimPointer (createOrbit, createFlight, createMapControls, createArcball): it takes
   * the presses that meet a handle. The gizmo listens on the canvas itself too, and works without it.
   */
  readonly claimPointer: (event: PointerEvent) => boolean;
  /** Call once a frame before the engine draws: keeps the handles at the object and at their size on the screen. */
  update(): void;
  /** Puts the object back where the drag began. A call without a drag does nothing. */
  cancel(): void;
  /** Cancels, removes the listeners and frees the line sets. A second call does nothing. */
  remove(): void;
  /** False after remove. */
  readonly alive: boolean;
}

/** Pixels within which a press meets a handle: a mouse or pen, and a finger. */
const REACH = 7, TOUCH_REACH = 16;

interface Handle {
  readonly shape: HandleShape;
  readonly mode: GizmoMode;
  readonly set: LineSet;
  readonly desc: { kind: 'segments'; positions: Float32Array; color: readonly number[]; size: number };
  /** The world matrix last given to the set, and whether one was. */
  readonly world: Float32Array;
  placed: boolean;
}

interface Drag {
  readonly pointerId: number;
  readonly target: Target;
  readonly shape: HandleShape;
  readonly change: GizmoChange;
}

/**
 * Creates a transform gizmo for one view. It shows nothing until attach names an object. Call update once a frame.
 *
 * @param scene A scene of engine.createScene with `lines: true`.
 * @param options The view's camera and canvas, and the settings of the handles.
 * @returns The gizmo. remove() frees it.
 * @throws EngineError for a bad option, or a scene without lines or destroyed.
 * @example
 * const gizmo = createGizmo(scene, { camera, canvas, onEnd: (change) => undoStack.push(change) });
 * gizmo.attach(crate);
 * engine.start(scene, camera, () => gizmo.update());
 */
export function createGizmo(scene: Scene, options: GizmoOptions): Gizmo {
  checkView(options.camera, options.canvas, 'createGizmo');
  const canvas = options.canvas;
  if (options.visibility !== undefined) checkVisibilityBits(options.visibility, 'createGizmo');
  const size = positive(options.size ?? 90, 'size'), width = positive(options.width ?? 2.5, 'width');
  let mode = checkMode(options.mode ?? 'translate'), space = checkSpace(options.space ?? 'world');
  let camera = options.camera, viewRect: ViewRect | null = options.view ?? null;
  let target: Target | null = null;
  let drag: Drag | null = null;
  let hover: Handle | null = null;
  let alive = true;
  // Numbers a frame writes live in arrays: a double stored in a closure's variable is boxed anew each time.
  const num = new Float64Array(8);
  const UNIT = 0, LINE = 1, START = 2, LAST = 3, TURNED = 4, START_UNIT = 5, START_X = 6, START_Y = 7;

  const handles: Handle[] = [];
  try {
    for (const m of ['translate', 'rotate', 'scale'] as const) {
      for (const shape of handleShapes(m)) {
        const desc = { kind: 'segments' as const, positions: shape.segments, color: shape.color, size: width };
        const set = scene.createLines(desc as LinesDesc, {
          label: `gizmo.${m}.${shape.name}`, fog: false, onTop: true, mask: options.visibility,
        });
        set.visible = false;
        handles.push({ shape, mode: m, set, desc, world: new Float32Array(16), placed: false });
      }
    }
  } catch (error) {
    for (const h of handles) h.set.remove();
    throw error;
  }

  // What layout() writes, read by the hit tests and the drag.
  const view = new Float64Array(4);
  const origin = new Float64Array(3), rotation = new Float64Array(4);
  /** The gizmo frame's three unit axes in the world, and the camera's right, up and back. */
  const axes = new Float64Array(9), eye = new Float64Array(9);
  const toView = new Float64Array(3);
  const ray = new Float64Array(6), screen = new Float64Array(8), point = new Float64Array(3), matrix = new Float32Array(16);

  // The drag's starting values.
  const before = createTransform(), after = createTransform();
  const startOrigin = new Float64Array(3), startAxes = new Float64Array(9), startCamera = new Float64Array(9);
  const parentRotation = new Float64Array(4), parentScale = new Float64Array(3);
  const startHit = new Float64Array(3), normal = new Float64Array(3), tangent = new Float64Array(2);
  const delta = new Float64Array(3), turn = new Float64Array(4), axis = new Float64Array(3);
  let byTangent = false;

  /** Brings origin, axes and unit up to date; false when there is nothing to show in the view. */
  function layout(): boolean {
    if (target === null) return false;
    if (!target.alive()) { lost(); return false; }
    if (target.relinked() || target.held()) {
      // A drag cannot write it as it did at the press.
      cancel();
      if (target === null) return false;
      if (target.relinked()) target = targetOf(scene, target.object, 'gizmo');
    }
    if (!readView(view, camera, canvas, viewRect)) return false;
    target.readWorld(origin, rotation);
    unitsPerPixel(num, camera.viewProj, camera.proj, origin, view[3]);
    num[UNIT] *= size;
    if (!(num[UNIT] > 0)) return false;
    const local = mode === 'scale' || space === 'local';
    for (let a = 0; a < 3; a++) {
      point[0] = a === 0 ? 1 : 0; point[1] = a === 1 ? 1 : 0; point[2] = a === 2 ? 1 : 0;
      if (local) quatRotate(point, rotation, point);
      axes[a * 3] = point[0]; axes[a * 3 + 1] = point[1]; axes[a * 3 + 2] = point[2];
    }
    const v = camera.view;
    for (let a = 0; a < 3; a++) { eye[a * 3] = v[a]; eye[a * 3 + 1] = v[a + 4]; eye[a * 3 + 2] = v[a + 8]; }
    // From the camera toward the gizmo.
    if (camera.projection === 'orthographic') for (let k = 0; k < 3; k++) toView[k] = -eye[6 + k];
    else {
      for (let k = 0; k < 3; k++) toView[k] = origin[k] - camera.position[k];
      const l = Math.sqrt(toView[0] * toView[0] + toView[1] * toView[1] + toView[2] * toView[2]) || 1;
      for (let k = 0; k < 3; k++) toView[k] /= l;
    }
    return true;
  }

  function facing(a: number): number {
    return Math.abs(axes[a * 3] * toView[0] + axes[a * 3 + 1] * toView[1] + axes[a * 3 + 2] * toView[2]);
  }

  /** Whether the handle is offered: its mode, what the object can hold, and not seen edge on. */
  function shown(h: Handle): boolean {
    if (h.mode !== mode) return false;
    const s = h.shape;
    if (mode === 'scale') {
      const n = target!.scaleAxes();
      if (n === 0 || (n === 1 && s.name !== 'uniform')) return false;
    }
    if (drag !== null) return true;
    if (mode !== 'rotate' && s.axis >= 0) {
      // An axis pointing at the eye, or a plane seen edge on, cannot be dragged.
      if (s.hit === 'lines') return facing(s.axis) < 0.99;
      return facing(s.axis) > 0.12;
    }
    return true;
  }

  /** The handle's world matrix: the gizmo frame, or the camera's for a facing handle, `unit` long. */
  function place(s: HandleShape): void {
    const basis = s.facing ? eye : axes;
    const unit = num[UNIT];
    for (let a = 0; a < 3; a++) {
      matrix[a * 4] = basis[a * 3] * unit; matrix[a * 4 + 1] = basis[a * 3 + 1] * unit; matrix[a * 4 + 2] = basis[a * 3 + 2] * unit;
    }
    matrix[12] = origin[0]; matrix[13] = origin[1]; matrix[14] = origin[2]; matrix[15] = 1;
  }

  function highlighted(): Handle | null {
    if (drag === null) return hover;
    for (const h of handles) if (h.shape === drag.shape) return h;
    return null;
  }

  function hide(h: Handle): void {
    if (h.set.visible) h.set.visible = false;
  }

  function draw(): void {
    if (!alive) return;
    if (!layout()) {
      for (let i = 0; i < handles.length; i++) hide(handles[i]);
      return;
    }
    const px = width * (canvas.width / canvas.clientWidth);
    const widthChanged = px !== num[LINE];
    num[LINE] = px;
    const lit = highlighted();
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i];
      const color = h === lit ? HIGHLIGHT : h.shape.color;
      if (widthChanged || h.desc.color !== color) {
        h.desc.size = px;
        h.desc.color = color;
        h.set.update(h.desc as LinesDesc);
      }
      if (!shown(h)) { hide(h); continue; }
      place(h.shape);
      let moved = !h.placed;
      for (let k = 0; k < 16; k++) if (h.world[k] !== matrix[k]) moved = true;
      if (moved) {
        h.world.set(matrix);
        h.placed = true;
        h.set.setWorld(matrix);
      }
      if (!h.set.visible) h.set.visible = true;
    }
  }

  /** The screen point of gizmo-frame point (x, y, z) of `s`, into screen[o..o+2). */
  function toScreen(s: HandleShape, o: number, x: number, y: number, z: number): boolean {
    const b = s.facing ? eye : axes, unit = num[UNIT];
    return projectPoint(screen, o, camera.viewProj, view,
      origin[0] + (b[0] * x + b[3] * y + b[6] * z) * unit,
      origin[1] + (b[1] * x + b[4] * y + b[7] * z) * unit,
      origin[2] + (b[2] * x + b[5] * y + b[8] * z) * unit);
  }

  function inside(px: number, py: number, s: HandleShape): boolean {
    const c = s.corners!;
    let sign = 0;
    for (let i = 0; i < 4; i++) if (!toScreen(s, i * 2, c[i * 3], c[i * 3 + 1], c[i * 3 + 2])) return false;
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      const side = (screen[j * 2] - screen[i * 2]) * (py - screen[i * 2 + 1]) - (screen[j * 2 + 1] - screen[i * 2 + 1]) * (px - screen[i * 2]);
      if (side === 0) continue;
      if (sign !== 0 && Math.sign(side) !== sign) return false;
      sign = Math.sign(side);
    }
    return sign !== 0;
  }

  /** The handle under canvas point (x, y), after a successful layout(). */
  function pick(x: number, y: number, touch: boolean): Handle | null {
    if (x < view[0] || y < view[1] || x >= view[0] + view[2] || y >= view[1] + view[3]) return null;
    const reach = touch ? TOUCH_REACH : REACH;
    let best: Handle | null = null, nearest = reach, ball: Handle | null = null;
    for (const h of handles) {
      if (!shown(h)) continue;
      const s = h.shape;
      if (s.hit === 'disc') {
        if (projectPoint(screen, 0, camera.viewProj, view, origin[0], origin[1], origin[2])
          && Math.hypot(x - screen[0], y - screen[1]) <= Math.max(CENTRE * 1.4 * size, reach)) return h;
      } else if (s.hit === 'quad') {
        if (inside(x, y, s)) return h;
      } else if (s.hit === 'ball') {
        if (projectPoint(screen, 0, camera.viewProj, view, origin[0], origin[1], origin[2])
          && Math.hypot(x - screen[0], y - screen[1]) < size) ball = h;
      } else {
        const p = s.segments;
        for (let i = 0; i < p.length; i += 6) {
          if (!toScreen(s, 0, p[i], p[i + 1], p[i + 2]) || !toScreen(s, 2, p[i + 3], p[i + 4], p[i + 5])) continue;
          const d = segmentDistance(x, y, screen[0], screen[1], screen[2], screen[3]);
          if (d <= nearest) { nearest = d; best = h; }
        }
      }
    }
    return best ?? ball;
  }

  function rayAt(x: number, y: number): void {
    pointerRay(ray, camera.invViewProj, ((x - view[0]) / view[2]) * 2 - 1, 1 - ((y - view[1]) / view[3]) * 2);
  }

  /** The angle of the pointer's hit around the dragged axis, from the hit at the press; NaN when the ray misses. */
  function angleAt(): number {
    if (!planeHit(point, ray, startOrigin, axis)) return Number.NaN;
    const ax = startHit[0] - startOrigin[0], ay = startHit[1] - startOrigin[1], az = startHit[2] - startOrigin[2];
    const bx = point[0] - startOrigin[0], by = point[1] - startOrigin[1], bz = point[2] - startOrigin[2];
    return Math.atan2(
      axis[0] * (ay * bz - az * by) + axis[1] * (az * bx - ax * bz) + axis[2] * (ax * by - ay * bx),
      ax * bx + ay * by + az * bz);
  }

  /** The pointer's angle about the gizmo's screen point, counter-clockwise. */
  function screenAngle(x: number, y: number): number {
    return Math.atan2(screen[7] - y, x - screen[6]);
  }

  /** Takes the start values of a drag on `s`; false when the handle cannot be dragged from here. */
  function begin(s: HandleShape, x: number, y: number): boolean {
    num[START_X] = x; num[START_Y] = y; num[START_UNIT] = num[UNIT]; num[LAST] = 0; num[TURNED] = 0; byTangent = false;
    startOrigin.set(origin); startAxes.set(axes); startCamera.set(eye);
    rayAt(x, y);
    const a = s.axis;
    if (s.name === 'screen') for (let k = 0; k < 3; k++) axis[k] = -toView[k];
    else if (a >= 0) for (let k = 0; k < 3; k++) axis[k] = axes[a * 3 + k];
    // The gizmo's screen point, which screenAngle turns about (screen[6], screen[7]).
    if (!projectPoint(screen, 6, camera.viewProj, view, origin[0], origin[1], origin[2])) return false;
    if (mode === 'rotate') {
      if (s.name === 'free') return true;
      if (s.name === 'screen') { num[LAST] = screenAngle(x, y); return true; }
      // A ring seen nearly edge on: its plane says little, so the drag runs along the ring's tangent at the press.
      if (facing(a) < 0.25 || !planeHit(startHit, ray, origin, axis)) return tangentAt(s, x, y);
      return true;
    }
    if (mode === 'translate') {
      if (s.name === 'free') { for (let k = 0; k < 3; k++) normal[k] = -eye[6 + k]; return planeHit(startHit, ray, origin, normal); }
      if (s.hit === 'quad') { normal.set(axis); return planeHit(startHit, ray, origin, normal); }
      num[START] = axisParameter(ray, origin, axis);
      return num[START] === num[START];
    }
    if (s.name === 'uniform') return true;
    if (s.hit === 'quad') {
      normal.set(axis);
      if (!planeHit(startHit, ray, origin, normal)) return false;
      num[START] = Math.hypot(startHit[0] - origin[0], startHit[1] - origin[1], startHit[2] - origin[2]);
      return num[START] > 0;
    }
    num[START] = axisParameter(ray, origin, axis);
    return num[START] === num[START];
  }

  /** Sets up a rotation by the screen direction of the ring's tangent nearest the press. */
  function tangentAt(s: HandleShape, x: number, y: number): boolean {
    const p = s.segments;
    let nearest = Infinity;
    for (let i = 0; i < p.length; i += 6) {
      if (!toScreen(s, 0, p[i], p[i + 1], p[i + 2]) || !toScreen(s, 2, p[i + 3], p[i + 4], p[i + 5])) continue;
      const d = segmentDistance(x, y, screen[0], screen[1], screen[2], screen[3]);
      const l = Math.hypot(screen[2] - screen[0], screen[3] - screen[1]);
      if (d >= nearest || l < 1e-6) continue;
      nearest = d;
      tangent[0] = (screen[2] - screen[0]) / l; tangent[1] = (screen[3] - screen[1]) / l;
    }
    byTangent = true;
    return nearest < Infinity;
  }

  /** The pose for the pointer at (x, y), written into `after`; false when this pointer position says nothing. */
  function solve(s: HandleShape, x: number, y: number, steps: GizmoSnap): boolean {
    rayAt(x, y);
    const a = s.axis;
    if (s.name === 'screen') for (let k = 0; k < 3; k++) axis[k] = -toView[k];
    else if (a >= 0) for (let k = 0; k < 3; k++) axis[k] = startAxes[a * 3 + k];
    if (mode === 'translate') {
      const step = steps.translate ?? 0;
      if (s.hit === 'lines') {
        const t = axisParameter(ray, startOrigin, axis);
        if (t !== t) return false;
        const d = snap(t - num[START], step);
        for (let k = 0; k < 3; k++) delta[k] = axis[k] * d;
      } else {
        if (s.hit === 'quad') normal.set(axis);
        else for (let k = 0; k < 3; k++) normal[k] = -startCamera[6 + k];
        if (!planeHit(point, ray, startOrigin, normal)) return false;
        for (let k = 0; k < 3; k++) delta[k] = point[k] - startHit[k];
        if (step > 0) {
          // Each component along the gizmo's axes, which are the world's or the object's.
          let x0 = 0, x1 = 0, x2 = 0;
          for (let k = 0; k < 3; k++) { x0 += delta[k] * startAxes[k]; x1 += delta[k] * startAxes[3 + k]; x2 += delta[k] * startAxes[6 + k]; }
          x0 = snap(x0, step); x1 = snap(x1, step); x2 = snap(x2, step);
          for (let k = 0; k < 3; k++) delta[k] = startAxes[k] * x0 + startAxes[3 + k] * x1 + startAxes[6 + k] * x2;
        }
      }
      movedLocal(after.position, before.position, parentRotation, parentScale, delta);
      return true;
    }
    if (mode === 'rotate') {
      const step = steps.rotate ?? 0;
      let angle: number;
      if (s.name === 'free') {
        // A drag across the ball of the rings turns about the screen axis square to it, one radian a ring radius.
        const dx = x - num[START_X], up = num[START_Y] - y, l = Math.hypot(dx, up);
        angle = l / size;
        for (let k = 0; k < 3; k++) axis[k] = l > 0 ? (startCamera[3 + k] * dx - startCamera[k] * up) / l : startCamera[3 + k];
      } else if (s.name === 'screen' || !byTangent) {
        const now = s.name === 'screen' ? screenAngle(x, y) : angleAt();
        if (now !== now) return false;
        // Turns past half a circle add up.
        let d = now - num[LAST];
        d -= Math.round(d / (2 * Math.PI)) * 2 * Math.PI;
        num[TURNED] += d;
        num[LAST] = now;
        angle = num[TURNED];
      } else angle = ((x - num[START_X]) * tangent[0] + (y - num[START_Y]) * tangent[1]) / size;
      quatAxisAngle(turn, axis, snap(angle, step));
      turnedLocal(after.quaternion, before.quaternion, parentRotation, parentScale, turn);
      return true;
    }
    const step = steps.scale ?? 0;
    let factor: number;
    if (s.name === 'uniform') factor = 1 + ((x - num[START_X]) - (y - num[START_Y])) / size;
    else if (s.hit === 'quad') {
      if (!planeHit(point, ray, startOrigin, axis)) return false;
      factor = Math.hypot(point[0] - startOrigin[0], point[1] - startOrigin[1], point[2] - startOrigin[2]) / num[START];
    } else {
      const t = axisParameter(ray, startOrigin, axis);
      if (t !== t) return false;
      factor = 1 + (t - num[START]) / num[START_UNIT];
    }
    // A drag never mirrors and never flattens an object; a step keeps at least one step.
    factor = Math.max(step > 0 ? Math.max(snap(factor, step), step) : factor, 0.01);
    for (let k = 0; k < 3; k++) {
      const moves = s.name === 'uniform' || (s.hit === 'quad' ? k !== a : k === a);
      after.scale[k] = moves ? before.scale[k] * factor : before.scale[k];
    }
    return true;
  }

  function write(t: Target, from: GizmoTransform, m: GizmoMode): void {
    if (m === 'translate') t.writePosition(from.position);
    else if (m === 'rotate') t.writeRotation(from.quaternion);
    else t.writeScale(from.scale);
  }

  function changedFrom(a: GizmoTransform, b: GizmoTransform): boolean {
    for (let k = 0; k < 3; k++) if (a.position[k] !== b.position[k] || a.scale[k] !== b.scale[k]) return true;
    for (let k = 0; k < 4; k++) if (a.quaternion[k] !== b.quaternion[k]) return true;
    return false;
  }

  /** Ends the drag's hold on the pointer, before any callback runs. */
  function release(d: Drag): void {
    drag = null;
    if (canvas.hasPointerCapture?.(d.pointerId)) canvas.releasePointerCapture!(d.pointerId);
  }

  function cancel(): void {
    const d = drag;
    if (d === null) return;
    release(d);
    // An object that was linked elsewhere, or that a body took, stays as it is.
    if (d.target.alive() && !d.target.relinked() && !d.target.held()) {
      write(d.target, d.change.before, d.change.mode);
      if (d.change.mode === 'rotate') d.target.restoreAngles();
      copyTransform(d.change.after, d.change.before);
      d.change.changed = false;
    }
    draw();
    options.onCancel?.(d.change);
  }

  /** The attached object is gone: the drag has nothing to restore. */
  function lost(): void {
    target = null;
    hover = null;
    cancel();
    for (let i = 0; i < handles.length; i++) hide(handles[i]);
  }

  function update(d: Drag, x: number, y: number): void {
    if (!d.target.alive()) { lost(); return; }
    if (d.target.relinked() || d.target.held()) { cancel(); return; }
    if (!readView(view, camera, canvas, viewRect)) return;
    copyTransform(after, d.change.after);
    if (!solve(d.shape, x, y, gizmo.snap) || !changedFrom(after, d.change.after)) return;
    copyTransform(d.change.after, after);
    d.change.changed = changedFrom(after, d.change.before);
    write(d.target, after, d.change.mode);
    draw();
    options.onChange?.(d.change);
  }

  const local = new Float64Array(2);
  function localPoint(e: PointerEvent): void {
    const r = canvas.getBoundingClientRect();
    local[0] = e.clientX - r.left;
    local[1] = e.clientY - r.top;
  }

  // The press is judged once, whether claimPointer or the gizmo's own listener sees the event first.
  let seen: PointerEvent | null = null, took = false;
  function press(e: PointerEvent): boolean {
    if (e === seen) return took;
    seen = e;
    took = false;
    if (!alive) return false;
    // While a handle is held, another finger moves neither the camera nor a second handle.
    if (drag !== null) return (took = true);
    if (e.button !== 0 || !layout() || target!.held()) return false;
    localPoint(e);
    const h = pick(local[0], local[1], e.pointerType === 'touch');
    if (h === null || !begin(h.shape, local[0], local[1])) return false;
    const t = target!;
    t.readLocal(before);
    t.readParent(parentRotation, parentScale);
    if (mode === 'rotate') t.keepAngles();
    const change: GizmoChange = {
      object: t.object, mode, handle: h.shape.name, before: createTransform(), after: createTransform(), changed: false,
    };
    copyTransform(change.before, before);
    copyTransform(change.after, before);
    const d: Drag = { pointerId: e.pointerId, target: t, shape: h.shape, change };
    drag = d;
    hover = h;
    // A synthetic pointer has no capture to take.
    try { canvas.setPointerCapture?.(e.pointerId); } catch { /* not an active pointer */ }
    e.preventDefault?.();
    draw();
    options.onStart?.(change);
    return (took = true);
  }

  const down = (event: Event): void => { press(event as PointerEvent); };
  const move = (event: Event): void => {
    if (!alive) return;
    const e = event as PointerEvent;
    const d = drag;
    if (d !== null) {
      if (e.pointerId !== d.pointerId) return;
      localPoint(e);
      update(d, local[0], local[1]);
      return;
    }
    if (!layout()) return;
    localPoint(e);
    const h = e.buttons ? null : pick(local[0], local[1], e.pointerType === 'touch');
    if (h === hover) return;
    hover = h;
    draw();
  };
  const up = (event: Event): void => {
    const e = event as PointerEvent, d = drag;
    if (d === null || e.pointerId !== d.pointerId) return;
    localPoint(e);
    update(d, local[0], local[1]);
    // A callback of that last move may have cancelled.
    if (drag !== d) return;
    release(d);
    if (e.pointerType === 'touch') hover = null;
    draw();
    options.onEnd?.(d.change);
  };
  const abort = (e: Event): void => { if (drag !== null && (e as PointerEvent).pointerId === drag.pointerId) cancel(); };
  const key = (e: Event): void => {
    if (drag === null || (e as KeyboardEvent).key !== 'Escape') return;
    e.preventDefault();
    cancel();
  };
  const blur = (): void => cancel();
  // No move follows the pointer out: the highlight would stay.
  const leave = (): void => {
    if (drag !== null || hover === null) return;
    hover = null;
    draw();
  };
  const listeners: readonly [string, (e: Event) => void][] = [
    ['pointerleave', leave],
    ['pointerdown', down], ['pointermove', move], ['pointerup', up], ['pointercancel', abort], ['lostpointercapture', abort],
  ];
  const keys = options.keyTarget === undefined ? (typeof window === 'undefined' ? null : window) : options.keyTarget;
  for (const [type, fn] of listeners) canvas.addEventListener(type, fn);
  keys?.addEventListener('keydown', key);
  keys?.addEventListener('blur', blur);

  /** A change of the gizmo itself: no drag survives it. */
  function reset(change: () => void): void {
    if (!alive) return;
    cancel();
    hover = null;
    change();
    draw();
  }

  function live(where: string): void {
    if (!alive) fail(`gizmo.${where}: the gizmo was removed`);
  }

  const gizmo: Gizmo = {
    attach(object) {
      live('attach');
      const next = createTarget(scene, object, 'gizmo.attach');
      reset(() => { target = next; });
    },
    detach() { reset(() => { target = null; }); },
    get object() { return target !== null && target.alive() ? target.object : null; },
    get mode() { return mode; },
    set mode(v) { checkMode(v); if (v !== mode) reset(() => { mode = v; }); },
    get space() { return space; },
    set space(v) { checkSpace(v); if (v !== space) reset(() => { space = v; }); },
    get camera() { return camera; },
    set camera(v) { checkView(v, canvas, 'gizmo.camera'); if (v !== camera) reset(() => { camera = v; }); },
    get view() { return viewRect; },
    set view(v) { if (v !== viewRect) reset(() => { viewRect = v; }); },
    snap: options.snap ?? {},
    get dragging() { return drag !== null; },
    get handle() { return highlighted()?.shape.name ?? null; },
    claimPointer: press,
    update: draw,
    cancel,
    remove() {
      if (!alive) return;
      cancel();
      alive = false;
      target = null;
      hover = null;
      seen = null;
      for (const [type, fn] of listeners) canvas.removeEventListener(type, fn);
      keys?.removeEventListener('keydown', key);
      keys?.removeEventListener('blur', blur);
      for (const h of handles) h.set.remove();
    },
    get alive() { return alive; },
  };
  return gizmo;
}

function positive(v: number, what: string): number {
  return typeof v === 'number' && v > 0 && v < Infinity ? v : fail(`createGizmo: ${what} must be a positive finite number, not ${String(v)}`);
}

function checkMode(v: GizmoMode): GizmoMode {
  return v === 'translate' || v === 'rotate' || v === 'scale' ? v : fail("gizmo.mode: 'translate', 'rotate' or 'scale'");
}

function checkSpace(v: GizmoSpace): GizmoSpace {
  return v === 'world' || v === 'local' ? v : fail("gizmo.space: 'world' or 'local'");
}

// createLabels for a 3D scene: the projection of each label's place through the camera that drew the frame, and what a
// label can follow (an instance of the scene). The shared part is labels.ts.
//
// The arithmetic is projectAnchors' (anchors.ts), in the same order, so a label lands on the float the anchor gave.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import { Labels, dropLabel, type AddLabelOptions, type Label, type LabelHost, type LabelKind, type LabelsOptions, type LabelTable } from './labels.ts';

/** What projection reads from a camera (the Camera of createCamera has this shape). */
interface LabelCamera {
  readonly viewProj: Float32Array;
  readonly view: Float32Array;
  readonly near: number;
}

/**
 * What a followed object is read through: the scene's instances (its DynamicSet). Their arrays are replaced when the
 * storage grows, so every frame reads them from this object afresh.
 */
interface LabelInstances {
  readonly transforms: Float32Array;
  readonly handles: Int32Array;
  readonly slotMask: number;
  /** Per-axis scale ratios, 4 per slot, in a scene with per-axis scale; null otherwise. */
  readonly st?: { readonly ratios: Float32Array } | null;
}

/** What createLabels reads from a scene. */
interface LabelScene {
  readonly destroyed: boolean;
  readonly internal: { readonly dynamic: LabelInstances };
  readonly labelHost: LabelHost<LabelCamera>;
}

/** An instance of the scene: an object from `scene.add`. */
export type LabelTarget = ReturnType<Scene['add']>;

/** The world place of a followed object, written by followedPlace. */
const world = new Float64Array(3);

/**
 * The world place of the point place[p … p + 2] in the own space of the instance `h`: its position plus its scale
 * times its rotation of the point (with the slot's ratios first in a scene with per-axis scale). Writes `world` and
 * returns true; false when the instance is gone. The one place that reads a followed object.
 */
function followedPlace(inst: LabelInstances, h: LabelTarget, place: Float64Array, p: number): boolean {
  if (!h.alive) return false;
  const slot = h._handle & inst.slotMask;
  // The offset is read here, not passed: a call V8 does not inline boxes each fractional argument.
  let x = place[p], y = place[p + 1], z = place[p + 2];
  const st = inst.st;
  if (st !== undefined && st !== null) {
    const ratios = st.ratios, r = slot * 4;
    x *= ratios[r]; y *= ratios[r + 1]; z *= ratios[r + 2];
  }
  // p + scale · rotate(q, offset)
  const tr = inst.transforms, b = slot * 8;
  const sc = tr[b + 3], qx = tr[b + 4], qy = tr[b + 5], qz = tr[b + 6], qw = tr[b + 7];
  const cx = 2 * (qy * z - qz * y), cy = 2 * (qz * x - qx * z), cz = 2 * (qx * y - qy * x);
  const rx = x + qw * cx + (qy * cz - qz * cy), ry = y + qw * cy + (qz * cx - qx * cz), rz = z + qw * cz + (qx * cy - qy * cx);
  world[0] = tr[b] + sc * rx; world[1] = tr[b + 1] + sc * ry; world[2] = tr[b + 2] + sc * rz;
  return true;
}

function project(t: LabelTable<LabelTarget>, source: unknown, camera: LabelCamera, left: number, top: number, width: number, height: number): void {
  const inst = source as LabelInstances;
  const m = camera.viewProj, v = camera.view, near = camera.near;
  const m0 = m[0], m1 = m[1], m3 = m[3], m4 = m[4], m5 = m[5], m7 = m[7], m8 = m[8], m9 = m[9], m11 = m[11], m12 = m[12], m13 = m[13], m15 = m[15];
  const m2 = m[2], m6 = m[6], m10 = m[10], m14 = m[14];
  const v2 = v[2], v6 = v[6], v10 = v[10], v14 = v[14];
  const hw = width * 0.5, hh = height * 0.5, right = left + width, bottom = top + height;
  const follow = t.follow, place = t.place, outX = t.x, outY = t.y, visible = t.visible;
  for (let s = 0; s < t.count; s++) {
    if (t.owner[s] === null) continue;
    let x: number, y: number, z: number;
    const h = follow[s];
    if (h !== null) {
      if (!followedPlace(inst, h, place, s * 3)) { dropLabel(t, s); continue; }
      x = world[0]; y = world[1]; z = world[2];
    } else {
      x = place[s * 3]; y = place[s * 3 + 1]; z = place[s * 3 + 2];
    }
    // View depth: −z in view space (the camera looks along −Z).
    const depth = -(v2 * x + v6 * y + v10 * z + v14);
    const cw = m3 * x + m7 * y + m11 * z + m15;
    // Clip z below 0 is beyond the far plane. Under perspective (infinite far plane) clip z is the near distance.
    const cz = m2 * x + m6 * y + m10 * z + m14;
    if (!(depth > near) || !(cw > 0) || !(cz >= 0)) { visible[s] = 0; continue; }
    const iw = 1 / cw;
    const nx = (m0 * x + m4 * y + m8 * z + m12) * iw, ny = (m1 * x + m5 * y + m9 * z + m13) * iw;
    const px = left + (nx + 1) * hw, py = top + (1 - ny) * hh;
    outX[s] = px; outY[s] = py;
    visible[s] = px >= left && px <= right && py >= top && py <= bottom ? 1 : 0;
  }
}

function checkFollow(source: unknown, h: LabelTarget): void {
  const inst = source as LabelInstances;
  if (h?._root?.dyn !== inst || !h.alive) fail('labels.add: follow must be a live instance of this scene');
}

const KIND: LabelKind<LabelCamera, LabelTarget> = {
  checkFollow, project,
  prune(t) {
    for (let s = 0; s < t.count; s++) {
      const target = t.follow[s];
      if (target !== null && !target.alive) dropLabel(t, s);
    }
  },
};

/** The labels of a 3D scene. */
export type Labels3D = Labels<LabelTarget>;
/** A label of a 3D scene. */
export type Label3D = Label<LabelTarget>;
/** Options of {@link Labels.add} in a 3D scene. */
export type LabelOptions = AddLabelOptions<LabelTarget>;

/**
 * Creates the labels of a scene: HTML elements over the canvas that follow places and objects of the scene. After
 * each rendered frame the engine moves every element to where its place is on the canvas, through the camera that
 * drew the frame. A scene has one set of labels at a time.
 * @param scene The scene the labels follow. Destroying it removes the labels.
 * @param options The element that holds the labels.
 * @returns The labels; add one with `labels.add(element, options)`.
 * @throws When the scene was destroyed or has labels already, or, without `container`, when the canvas is not in a page.
 * @example
 * const labels = createLabels(scene);
 * const name = labels.add(element, { follow: crate, offset: [0, 0.8, 0], anchor: [0.5, 1] });
 */
export function createLabels(scene: Scene, options?: LabelsOptions): Labels3D {
  const sc = scene as unknown as LabelScene;
  if (sc === null || typeof sc !== 'object' || sc.labelHost === undefined) fail('createLabels: expected a scene from engine.createScene');
  if (sc.destroyed) fail('createLabels: the scene was destroyed');
  return new Labels<LabelTarget>(sc.labelHost as LabelHost<unknown>, KIND as LabelKind<unknown, LabelTarget>, sc.internal.dynamic, options);
}

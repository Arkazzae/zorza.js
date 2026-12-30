// A split cloth uses one joint block and one pose for all of its objects. In particular, a vertex on a seam sees
// exactly the same matrices, scale and translation from either side.

import { fail } from '../core/assert.ts';
import type { ClothInstanceOptions, ClothScene } from './draw.ts';
import type { ClothPatch } from './patches.ts';
import type { Surface } from './surface.ts';

type ObjectOfCloth = ReturnType<ClothScene['add']>;

/** The mesh must have been built from this patch, with its shared ranges and no override of the culling box. */
export type DrawPatch = ClothPatch & { readonly id?: string | number };

/**
 * For each joint keep a box round all the vertices it can move. Only this preparation reads the mesh, so a finer
 * mesh costs nothing more each frame. A joint which moves no vertices has negative half width.
 */
function jointBoxes(patches: readonly DrawPatch[], count: number): Float64Array {
  const box = new Float64Array(6 * count);
  for (let i = 0; i < box.length; i += 6) {
    box.fill(Infinity, i, i + 3);
    box.fill(-Infinity, i + 3, i + 6);
  }
  const { aabbMin: lo, aabbMax: hi } = patches[0].mesh.ranges;
  for (const { firstJoint, mesh } of patches) {
    const { ranges, joints, weights, positions } = mesh;
    if (!Number.isInteger(firstJoint) || firstJoint < 0 || firstJoint >= count) {
      fail(`cloth: '${mesh.name}' starts at joint ${firstJoint}, expected an integer from 0 to ${count - 1}`);
    }
    for (let k = 0; k < 3; k++) {
      if (ranges.aabbMin[k] !== lo[k] || ranges.aabbMax[k] !== hi[k]) fail(`cloth: '${mesh.name}' must share the other patches' position ranges`);
    }
    for (let j = 0; j < joints.length; j++) {
      if (!weights[j]) continue;
      const joint = firstJoint + joints[j], at = joint * 6, v = (j >> 2) * 3;
      if (!(Number.isInteger(joints[j]) && joints[j] >= 0 && joints[j] < 256 && joint < count)) {
        fail(`cloth: '${mesh.name}' joint ${joints[j]} from ${firstJoint} must fit in one byte and in the net of ${count} joints`);
      }
      for (let k = 0; k < 3; k++) {
        const p = Math.fround(positions[v + k]);
        box[at + k] = Math.min(box[at + k], p);
        box[at + 3 + k] = Math.max(box[at + 3 + k], p);
      }
    }
  }
  for (let i = 0; i < box.length; i += 6) {
    if (box[i] === Infinity) continue;
    for (let k = 0; k < 3; k++) {
      const a = box[i + k], b = box[i + 3 + k];
      box[i + k] = (a + b) / 2;
      // One unorm16 step and room for rounding on decoding a coordinate far from zero.
      box[i + 3 + k] = (b - a) / 2 + (hi[k] - lo[k]) / 65535 + (Math.abs(lo[k]) + Math.abs(hi[k])) * 1e-6;
    }
  }
  return box;
}

/** Joint ownership and culling for a group of meshes cut together by clothPatches. */
export class PatchDrawing {
  readonly objects: readonly ObjectOfCloth[];
  private readonly scene: ClothScene;
  private readonly surface: Surface;
  private readonly count: number;
  private readonly first: number;
  private readonly boxes: Float64Array;
  private readonly centre = new Float64Array(3);
  private readonly origin = new Float64Array(3);
  private readonly bounds = new Float64Array(6);
  private readonly radius: number;
  private scale = 1;
  private released = false;

  /** After an external removal the whole drawing must be retired, even if it is asleep. */
  get alive(): boolean {
    if (this.released) return false;
    for (let i = 0; i < this.objects.length; i++) if (!this.objects[i].alive) return false;
    return true;
  }

  constructor(scene: ClothScene, surface: Surface, patches: readonly DrawPatch[], options?: ClothInstanceOptions) {
    if (!patches.length) fail('cloth: drawing needs at least one patch');
    const { aabbMin: lo, aabbMax: hi } = patches[0].mesh.ranges;
    let diagonal = 0;
    for (let k = 0; k < 3; k++) {
      this.centre[k] = Math.fround((lo[k] + hi[k]) / 2);
      const size = hi[k] - lo[k];
      diagonal += size * size;
    }
    this.radius = Math.fround(Math.sqrt(diagonal) / 2);
    if (!(this.radius > 0 && this.radius < Infinity)) fail(`cloth: patch radius ${this.radius} must be finite and positive`);
    this.scene = scene;
    this.surface = surface;
    this.count = surface.columns * surface.rows;
    this.boxes = jointBoxes(patches, this.count);
    const objects: ObjectOfCloth[] = [];
    this.objects = objects;
    this.first = scene.allocateJoints(this.count);
    try {
      for (const patch of patches) {
        objects.push(scene.add(patch.id ?? patch.mesh.name, { ...options, jointOffset: this.first + patch.firstJoint }));
      }
    } catch (error) {
      this.release();
      throw error;
    }
  }

  /** Removes the owners before returning their range to the scene, even after a partial add. */
  release(): void {
    if (this.released) return;
    this.released = true;
    for (let i = this.objects.length - 1; i >= 0; i--) this.objects[i].remove();
    this.scene.freeJoints(this.first, this.count);
  }

  /** Apply world-space points in row order. A set that loses one of its objects stops drawing as a whole. */
  write(pose: Float64Array): void {
    if (!this.alive) { this.release(); return; }
    // Begin near the net to keep the translations accurate after conversion to float32. An allocation elsewhere
    // in the scene can replace the array between frames.
    const { origin, centre, boxes, bounds } = this, joints = this.scene.joints, start = this.first * 12;
    origin[0] = pose[0]; origin[1] = pose[1]; origin[2] = pose[2];
    this.surface.write(pose, origin, joints, start);
    bounds[0] = bounds[1] = bounds[2] = Infinity;
    bounds[3] = bounds[4] = bounds[5] = -Infinity;
    // Transform each joint's box. Skin weights are nonnegative and sum to one, so their blend stays in the union's box.
    for (let i = 0, m = start; i < boxes.length; i += 6, m += 12) {
      if (boxes[i + 3] < 0) continue;
      for (let k = 0; k < 3; k++) {
        const a = m + k * 4, x = joints[a], y = joints[a + 1], z = joints[a + 2];
        const c = x * boxes[i] + y * boxes[i + 1] + z * boxes[i + 2] + joints[a + 3];
        const d = Math.abs(x) * boxes[i + 3] + Math.abs(y) * boxes[i + 4] + Math.abs(z) * boxes[i + 5];
        bounds[k] = Math.min(bounds[k], c - d);
        bounds[k + 3] = Math.max(bounds[k + 3], c + d);
      }
    }
    // Match the centre and half diagonal used by render/meshes.ts. Cancel the object's translation and scale in
    // each matrix, so enlarging the culling sphere cannot change where the mesh draws.
    let diagonal = 0, distance = 0;
    for (let k = 0; k < 3; k++) {
      const size = bounds[k + 3] - bounds[k], middle = origin[k] + (bounds[k] + bounds[k + 3]) / 2;
      diagonal += size * size;
      distance += middle * middle;
    }
    // The object's position is float32. Far from zero, its rounding alone can move the sphere off a corner.
    const radius = Math.sqrt(diagonal) / 2 + Math.sqrt(distance) * 1.2e-7;
    const scale = Math.fround(Math.max(1, radius * 1.000002 / this.radius));
    for (let k = 0; k < 3; k++) {
      const at = Math.fround(origin[k] + (bounds[k] + bounds[k + 3]) / 2 - centre[k] * scale);
      bounds[k] = origin[k] - at;
      origin[k] = at;
    }
    const inverse = 1 / scale;
    for (let i = start, end = start + this.count * 12; i < end; i += 12) {
      for (let k = 0; k < 3; k++) {
        const m = i + k * 4;
        joints[m] *= inverse; joints[m + 1] *= inverse; joints[m + 2] *= inverse;
        joints[m + 3] = (joints[m + 3] + bounds[k]) * inverse;
      }
    }
    this.scene.markJoints(this.first, this.count);
    for (let i = 0; i < this.objects.length; i++) {
      const object = this.objects[i];
      object.position.set(origin[0], origin[1], origin[2]);
      if (scale !== this.scale) object.scale = scale;
    }
    this.scale = scale;
  }
}

// A net on the card: every point is a joint of a skinned mesh. A vertex follows the four points of its cell with
// bilinear weights (mesh.ts), each turning its offset from that point by the turn of the net there, so position and
// normal both come out of the net. The engine's skinning does the rest: both backends, shadows and motion vectors.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { AddOptions, Instance } from '../scene/instance.ts';
import { netFrames, netRadius } from './net.ts';
import type { Cloth } from './world.ts';

/** What a cloth needs of a scene. */
export type ClothScene = Pick<Scene, 'add' | 'allocateJoints' | 'freeJoints' | 'markJoints' | 'joints'>;

/** Options of the cloth's object: those of `scene.add`, without the pose and the joints, which the cloth owns. */
export type ClothInstanceOptions = Omit<AddOptions, 'position' | 'rotation' | 'quaternion' | 'scale' | 'parent' | 'jointOffset'>;

export class ClothDrawing {
  readonly object: Instance;
  /** Set when the picture no longer shows the net, so a resting cloth is written once more. */
  stale = true;
  private readonly cloth: Cloth;
  private readonly scene: ClothScene;
  private readonly offset: number;
  private readonly shown: Float64Array;
  private readonly frames: Float64Array;
  private readonly restFrames: Float64Array;
  private readonly radius: number;
  private readonly cell: number;
  private scale = 1;

  constructor(cloth: Cloth, scene: ClothScene, mesh: string | number, options: ClothInstanceOptions | undefined) {
    const n = cloth.count;
    this.cloth = cloth;
    this.scene = scene;
    this.shown = new Float64Array(n * 3);
    this.frames = new Float64Array(n * 9);
    this.restFrames = new Float64Array(n * 9);
    netFrames(cloth.rest, cloth.columns, cloth.rows, cloth.wrap, this.restFrames);
    for (let i = 0; i < n; i++) {
      const o = i * 9;
      if (this.restFrames[o] === 0 && this.restFrames[o + 1] === 0 && this.restFrames[o + 2] === 0) {
        fail(`draw: the rest shape gives point ${i} no direction; its neighbours lie on a line`);
      }
    }
    this.frames.set(this.restFrames);
    const bound = netRadius(cloth.rest, cloth.columns, cloth.rows, cloth.wrap);
    this.radius = bound.radius;
    this.cell = bound.cell;
    this.offset = scene.allocateJoints(n);
    try {
      this.object = scene.add(mesh, { ...options, jointOffset: this.offset });
    } catch (error) {
      scene.freeJoints(this.offset, n);
      throw error;
    }
  }

  release(): void {
    this.object.remove();
    this.scene.freeJoints(this.offset, this.cloth.count);
  }

  /** How far between the two steps to draw, set by ClothWorld.write: a fraction passed in a call would be boxed. */
  readonly alpha = new Float64Array(1);

  writeBetween(from: Float64Array, to: Float64Array): void {
    const shown = this.shown, t = this.alpha[0];
    for (let o = 0; o < shown.length; o++) shown[o] = from[o] + (to[o] - from[o]) * t;
    this.write(shown);
  }

  /**
   * One 3×4 matrix a point: the turn R from the rest frame to the current one, and the move that takes the rest
   * point to the current one, relative to the object, which stands at the net's centre so that culling follows it.
   * The engine culls by the mesh's radius times the object's scale: a net that reaches past the radius gets a larger
   * scale, and matrices smaller by as much, which leaves every vertex where it was.
   */
  write(points: Float64Array): void {
    const cloth = this.cloth, n = cloth.count, rest = cloth.rest, f = this.frames, g = this.restFrames;
    netFrames(points, cloth.columns, cloth.rows, cloth.wrap, f);
    let cx = 0, cy = 0, cz = 0;
    for (let o = 0; o < n * 3; o += 3) { cx += points[o]; cy += points[o + 1]; cz += points[o + 2]; }
    cx = Math.fround(cx / n); cy = Math.fround(cy / n); cz = Math.fround(cz / n);
    let far = 0;
    for (let o = 0; o < n * 3; o += 3) {
      const x = points[o] - cx, y = points[o + 1] - cy, z = points[o + 2] - cz;
      far = Math.max(far, x * x + y * y + z * z);
    }
    const scale = Math.fround(Math.max(1, (Math.sqrt(far) + this.cell) / this.radius)), k = 1 / scale;
    const joints = this.scene.joints;
    for (let i = 0; i < n; i++) {
      const a = i * 9, o = i * 3, w = (this.offset + i) * 12;
      const x = rest[o], y = rest[o + 1], z = rest[o + 2];
      for (let row = 0; row < 3; row++) {
        const u = f[a + row], v = f[a + 3 + row], s = f[a + 6 + row];
        const m0 = u * g[a] + v * g[a + 3] + s * g[a + 6];
        const m1 = u * g[a + 1] + v * g[a + 4] + s * g[a + 7];
        const m2 = u * g[a + 2] + v * g[a + 5] + s * g[a + 8];
        const centre = row === 0 ? cx : row === 1 ? cy : cz;
        joints[w + row * 4] = m0 * k;
        joints[w + row * 4 + 1] = m1 * k;
        joints[w + row * 4 + 2] = m2 * k;
        joints[w + row * 4 + 3] = (points[o + row] - centre - (m0 * x + m1 * y + m2 * z)) * k;
      }
    }
    this.scene.markJoints(this.offset, n);
    this.object.position.set(cx, cy, cz);
    if (scale !== this.scale) this.object.scale = this.scale = scale;
    this.stale = false;
  }
}

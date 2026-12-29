// The pool of a scene's decals, shared by both backends and free of them: the records the forward shader reads, their
// cluster lists for one view, and the one float buffer that holds both.
//
// A decal is a box. Its record carries the three rows that map a world point into the box's [-1, 1] cube, so the shader
// tests a point with three dot products. Records lie in the order the decals were added, which is the order they paint
// in: a later decal covers an earlier one. A decal with a parent keeps its pose in the parent's frame, and its record
// is written again in the frames the parent has moved.
//
// The buffer (vec4 offsets): the header (slice scale, slice bias, count, records' offset); CLUSTER_CELLS pairs (first, count), two
// per vec4; the index lists, four per vec4; the records, DECAL_VEC4 each. The cluster grid is the lights' froxel grid
// (render/cluster-grid.ts) with a depth range of its own, built over the boxes' bounding spheres.

import { fail } from '../core/assert.ts';
import type { Instance } from '../scene/instance.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { checkVisibilityBits } from '../scene-contract/views.ts';
import { DECAL_GRID_AT, DECAL_LIST_AT, DECAL_VEC4 } from '../render/decal-layout.ts';
import { buildClusters, changedRange, CLUSTER_CELLS, createClusterGrid, type ClusterGrid } from '../render/cluster-grid.ts';
import { LIGHT_FLOATS, L_POS } from '../render/lights.ts';

type Triple = readonly [number, number, number];
type Quad = readonly [number, number, number, number];

export const DECAL_MAX = 1024;
/** Where a pool of `max` decals keeps its parts, in vec4f. */
export function decalLayout(max: number): { listCapacity: number; recordsAt: number; vec4s: number } {
  const listCapacity = Math.max(8192, max * 32);
  const recordsAt = DECAL_LIST_AT + listCapacity / 4;
  // Whole rows of 256, as WebGL 2 keeps it in a texture (shaders/gl/decals.glsl.ts).
  return { listCapacity, recordsAt, vec4s: Math.ceil((recordsAt + max * DECAL_VEC4) / 256) * 256 };
}

/** What a material of the pool gives its records: factors, texture layers and how much of each channel it changes. */
export interface DecalLook {
  readonly color: Quad;
  readonly emissive: Triple;
  readonly roughness: number;
  readonly metallic: number;
  /** 0 or 1: whether the channel changes at all. */
  readonly colorWeight: number;
  readonly roughnessWeight: number;
  readonly metallicWeight: number;
  /** The normal map's strength; 0 without one. */
  readonly normalScale: number;
  /** Layers of the decal texture array; -1: none. */
  readonly colorLayer: number;
  readonly surfaceLayer: number;
}

/** Where a decal lies and how it looks (Decals.add). */
export interface DecalDesc {
  /** A material's name or index in DecalPoolOptions.materials. */
  readonly material: string | number;
  /** The centre of the box in world space, usually the point that was hit. */
  readonly position: ArrayLike<number>;
  /** The box's rotation quaternion: its local X is the decal's right, Y its up and +Z points out of the surface. */
  readonly rotation?: ArrayLike<number>;
  /** Instead of `rotation`: the surface normal at `position`. */
  readonly normal?: ArrayLike<number>;
  /** With `normal`: the turn about it, in radians. @default 0 */
  readonly angle?: number;
  /** Width, height and depth of the box in metres. The depth is how far the decal reaches into and out of the surface. */
  readonly size: ArrayLike<number>;
  /**
   * An instance the box rides on, such as a door or a crate: `position` and the rest are still given in world space,
   * and the box then follows the instance's pose, hides with it and leaves with it. null detaches it (Decal.set).
   */
  readonly parent?: Instance | null;
  /** @default 1 */
  readonly opacity?: number;
  /**
   * The angles, in radians, between a surface's normal and the box's +Z at which the decal starts to fade and at which
   * it is gone. @default [50°, 75°]
   */
  readonly angleFade?: readonly [number, number];
  /** Surfaces whose instance lightMask shares no bit with it are left alone. @default 0xffffffff */
  readonly lightMask?: number;
  /** Camera views whose mask shares no bit with it do not draw it. @default 0xffffffff */
  readonly visibility?: number;
}

/** What Decal.set changes; what is left out stays. */
export type DecalChange = Partial<Omit<DecalDesc, 'material'>>;

/** One decal of the pool (Decals.add). */
export interface Decal {
  /** False once removed, faded out, gone with its parent or pushed out of a full pool. The calls below then do nothing. */
  readonly alive: boolean;
  /** Moves, turns, resizes or fades it, or gives it another parent. */
  set(change: DecalChange): void;
  /** Lowers its opacity to 0 over `seconds` of the scene's time, then removes it. */
  fadeOut(seconds: number): void;
  remove(): void;
}

/**
 * A parent's world pose into out: position (0-2), uniform scale (3), quaternion (4-7), per-axis ratios (8-10). -1: it
 * is gone; 0: hidden; 1: drawn.
 */
export type ParentPose = (parent: Instance, out: Float64Array) => number;

const DEFAULT_FADE: readonly [number, number] = [50 * Math.PI / 180, 75 * Math.PI / 180];
const ALL = 0xffffffff;

interface Entry {
  look: number;
  readonly position: Float32Array;
  readonly rotation: Float32Array;
  /** The size `add` or `set` gave last: what a decal takes that leaves a parent at scale 0, which gave it none. */
  readonly given: Float32Array;
  readonly size: Float32Array;
  parent: Instance | null;
  /** Position, rotation and size in the parent's frame, and the pose they were last placed with. */
  readonly local: Float64Array;
  readonly pose: Float64Array;
  hidden: boolean;
  /** Its record must be written again. */
  stale: boolean;
  opacity: number;
  cosStart: number;
  cosEnd: number;
  lightMask: number;
  visibility: number;
  /** Seconds of a running fade (0: none) and the scene time it started at (NaN: at the next frame). */
  fadeSeconds: number;
  fadeStart: number;
  alpha: number;
  alive: boolean;
  /** Counts the entry's uses: a handle of an earlier one no longer matches. */
  generation: number;
}

function vector(v: unknown, n: number, what: string): void {
  const a = v as ArrayLike<number>;
  if (typeof v !== 'object' || v === null || a.length !== n) fail(`${what} must be ${n} numbers`);
  for (let i = 0; i < n; i++) if (!Number.isFinite(a[i])) fail(`${what} must be ${n} finite numbers`);
}

/**
 * The rotation whose +Z is `normal`, turned `angle` about it. On a wall the decal's up is the world's; on a floor or a
 * ceiling it is the world's forward (-Z) before the turn.
 */
export function decalRotation(out: Float32Array, normal: ArrayLike<number>, angle: number): Float32Array {
  let zx = normal[0], zy = normal[1], zz = normal[2];
  const length = Math.hypot(zx, zy, zz);
  if (!(length > 0)) fail('decal: normal must not be zero');
  zx /= length; zy /= length; zz /= length;
  const flat = Math.abs(zy) > 0.99;
  const uy = flat ? 0 : 1, uz = flat ? (zy > 0 ? -1 : 1) : 0;
  let xx = uy * zz - uz * zy, xy = uz * zx, xz = -uy * zx;
  const xl = Math.hypot(xx, xy, xz);
  xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  const c = Math.cos(angle), s = Math.sin(angle);
  const ax = xx * c + yx * s, ay = xy * c + yy * s, az = xz * c + yz * s;
  const bx = yx * c - xx * s, by = yy * c - xy * s, bz = yz * c - xz * s;
  // The matrix with columns a, b, z as a quaternion (Shepperd).
  const trace = ax + by + zz;
  if (trace > 0) {
    const k = 2 * Math.sqrt(trace + 1);
    out[0] = (bz - zy) / k; out[1] = (zx - az) / k; out[2] = (ay - bx) / k; out[3] = k / 4;
  } else if (ax > by && ax > zz) {
    const k = 2 * Math.sqrt(1 + ax - by - zz);
    out[0] = k / 4; out[1] = (bx + ay) / k; out[2] = (zx + az) / k; out[3] = (bz - zy) / k;
  } else if (by > zz) {
    const k = 2 * Math.sqrt(1 + by - ax - zz);
    out[0] = (bx + ay) / k; out[1] = k / 4; out[2] = (zy + bz) / k; out[3] = (zx - az) / k;
  } else {
    const k = 2 * Math.sqrt(1 + zz - ax - by);
    out[0] = (zx + az) / k; out[1] = (zy + bz) / k; out[2] = k / 4; out[3] = (ay - bx) / k;
  }
  return out;
}

/** out[at..at+3) = (x, y, z) turned by the unit quaternion (qx, qy, qz, qw). */
function turn(out: Float32Array | Float64Array, at: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): void {
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[at] = x + qw * tx + qy * tz - qz * ty;
  out[at + 1] = y + qw * ty + qz * tx - qx * tz;
  out[at + 2] = z + qw * tz + qx * ty - qy * tx;
}

/** out[at..at+4) = a · b of two quaternions. */
function times(out: Float32Array | Float64Array, at: number, ax: number, ay: number, az: number, aw: number, bx: number, by: number, bz: number, bw: number): void {
  out[at] = aw * bx + ax * bw + ay * bz - az * by;
  out[at + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[at + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[at + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** The pool: add, change, remove, and prepare for a view. */
export class DecalPool {
  readonly max: number;
  readonly looks: readonly DecalLook[];
  readonly names: ReadonlyMap<string, number>;
  readonly textureSize: number;
  /** The buffer both backends upload, as floats and as words (for comparing). */
  readonly data: Float32Array<ArrayBuffer>;
  readonly words: Uint32Array;
  /** The [first, end) float range of `data` the last prepare changed; end ≤ first: nothing. */
  readonly changed: Int32Array = new Int32Array(2);
  /** Box and cell pairs the last prepare dropped for lack of room (the newest decals lose them). */
  overflow = 0;
  private readonly previous: Uint32Array;
  private readonly recordsAt: number;
  private readonly grid: ClusterGrid;
  private readonly spheres: Float32Array;
  private readonly sphereWords: Uint32Array;
  /** Record index of each sphere given to the clustering. */
  private readonly map: Uint32Array;
  private readonly list: Entry[] = [];
  private readonly spare: Entry[] = [];
  private readonly parentPose: ParentPose;
  private readonly scratch = new Float64Array(11);
  private rewrite = true;
  private fading = 0;
  private attached = 0;
  private uploaded = false;

  constructor(max: number, looks: readonly DecalLook[], names: ReadonlyMap<string, number>, textureSize: number, parentPose: ParentPose) {
    if (!Number.isInteger(max) || max < 1 || max > DECAL_MAX) fail(`decals: max must be a whole number from 1 to ${DECAL_MAX}`);
    this.max = max;
    this.looks = looks;
    this.names = names;
    this.textureSize = textureSize;
    this.parentPose = parentPose;
    const layout = decalLayout(max);
    this.data = new Float32Array(layout.vec4s * 4);
    this.words = new Uint32Array(this.data.buffer);
    this.previous = new Uint32Array(layout.vec4s * 4);
    this.recordsAt = layout.recordsAt * 4;
    this.grid = createClusterGrid(layout.listCapacity);
    this.spheres = new Float32Array(max * LIGHT_FLOATS);
    this.sphereWords = new Uint32Array(this.spheres.buffer);
    this.map = new Uint32Array(max);
  }

  /** Decals alive now. */
  get count(): number {
    return this.list.length;
  }

  add(desc: DecalDesc): Decal {
    if (typeof desc !== 'object' || desc === null) fail('decal: expected a description');
    const look = typeof desc.material === 'string' ? this.names.get(desc.material) : desc.material;
    if (look === undefined || this.looks[look] === undefined) fail(`decal: no material ${JSON.stringify(desc.material)}`);
    if (desc.position === undefined || desc.size === undefined) fail('decal: position and size are needed');
    if (desc.rotation === undefined && desc.normal === undefined) fail('decal: rotation or normal is needed');
    this.check(desc);
    // A full pool gives up its oldest.
    if (this.list.length === this.max) this.drop(0);
    const e: Entry = this.spare.pop() ?? {
      look: 0, position: new Float32Array(3), rotation: new Float32Array(4), size: new Float32Array(3), given: new Float32Array(3), parent: null,
      local: new Float64Array(10), pose: new Float64Array(11), hidden: false, stale: true, opacity: 1, cosStart: 0, cosEnd: 0,
      lightMask: ALL, visibility: ALL, fadeSeconds: 0, fadeStart: NaN, alpha: 1, alive: false, generation: 0,
    };
    e.look = look;
    e.opacity = e.alpha = 1;
    e.cosStart = Math.cos(DEFAULT_FADE[0]); e.cosEnd = Math.cos(DEFAULT_FADE[1]);
    e.lightMask = e.visibility = ALL;
    e.fadeSeconds = 0; e.fadeStart = NaN; e.alive = true; e.parent = null; e.hidden = false;
    this.list.push(e);
    this.apply(e, desc);
    return this.handle(e);
  }

  clear(): void {
    while (this.list.length > 0) this.drop(this.list.length - 1);
  }

  private handle(e: Entry): Decal {
    // Entries are reused, so a handle of a removed decal must not reach the one that took its entry.
    const of = e.generation;
    const live = (): boolean => e.alive && e.generation === of;
    const pool = this;
    return {
      get alive() { return live(); },
      set(change) {
        if (typeof change !== 'object' || change === null) fail('decal.set: expected the fields to change');
        pool.check(change);
        if (live()) pool.apply(e, change);
      },
      fadeOut(seconds) {
        if (!(seconds >= 0 && Number.isFinite(seconds))) fail('decal.fadeOut: seconds must be 0 or more');
        if (!live()) return;
        if (seconds === 0) { pool.drop(pool.list.indexOf(e)); return; }
        // A fade already running goes on from the opacity it has reached.
        if (e.fadeSeconds === 0) pool.fading++; else e.opacity = e.alpha;
        e.fadeSeconds = seconds;
        e.fadeStart = NaN;
      },
      remove() {
        if (live()) pool.drop(pool.list.indexOf(e));
      },
    };
  }

  private drop(i: number): void {
    const e = this.list[i];
    for (let k = i + 1; k < this.list.length; k++) this.list[k - 1] = this.list[k];
    this.list.length--;
    if (e.fadeSeconds !== 0) this.fading--;
    if (e.parent !== null) { this.attached--; e.parent = null; }
    e.alive = false;
    e.generation++;
    this.spare.push(e);
    this.rewrite = true;
  }

  private check(d: DecalChange): void {
    if (d.position !== undefined) vector(d.position, 3, 'decal: position');
    if (d.rotation !== undefined) {
      vector(d.rotation, 4, 'decal: rotation');
      if (!(Math.hypot(d.rotation[0], d.rotation[1], d.rotation[2], d.rotation[3]) > 0)) fail('decal: rotation must not be zero');
    }
    if (d.normal !== undefined) {
      vector(d.normal, 3, 'decal: normal');
      if (!(Math.hypot(d.normal[0], d.normal[1], d.normal[2]) > 0)) fail('decal: normal must not be zero');
    }
    if (d.rotation !== undefined && d.normal !== undefined) fail('decal: give rotation or normal, not both');
    if (d.angle !== undefined && (!Number.isFinite(d.angle) || d.normal === undefined)) fail('decal: angle is a finite number that goes with normal');
    if (d.size !== undefined) {
      vector(d.size, 3, 'decal: size');
      if (!(d.size[0] > 0 && d.size[1] > 0 && d.size[2] > 0)) fail('decal: size must be above 0 on every axis');
    }
    if (d.opacity !== undefined && !(d.opacity >= 0 && d.opacity <= 1)) fail('decal: opacity must be from 0 to 1');
    if (d.angleFade !== undefined) {
      vector(d.angleFade, 2, 'decal: angleFade');
      if (!(d.angleFade[0] >= 0 && d.angleFade[1] >= d.angleFade[0] && d.angleFade[1] <= Math.PI)) {
        fail('decal: angleFade is [start, end] with 0 ≤ start ≤ end ≤ π');
      }
    }
    if (d.lightMask !== undefined) checkVisibilityBits(d.lightMask, 'decal: lightMask');
    if (d.visibility !== undefined) checkVisibilityBits(d.visibility, 'decal: visibility');
    if (d.parent !== undefined && d.parent !== null && (typeof d.parent !== 'object' || this.parentPose(d.parent, this.scratch) < 0)) {
      fail('decal: parent must be an instance that is alive');
    }
  }

  private apply(e: Entry, d: DecalChange): void {
    // With a parent the world pose is what the parent last gave: bring it up to date before changing a part of it.
    if (e.parent !== null) this.follow(e);
    if (d.position !== undefined) e.position.set(d.position);
    if (d.rotation !== undefined) {
      const q = d.rotation, n = Math.hypot(q[0], q[1], q[2], q[3]);
      for (let i = 0; i < 4; i++) e.rotation[i] = q[i] / n;
    }
    if (d.normal !== undefined) decalRotation(e.rotation, d.normal, d.angle ?? 0);
    if (d.size !== undefined) { e.size.set(d.size); e.given.set(d.size); }
    if (d.opacity !== undefined) e.opacity = e.alpha = d.opacity;
    if (d.angleFade !== undefined) { e.cosStart = Math.cos(d.angleFade[0]); e.cosEnd = Math.cos(d.angleFade[1]); }
    if (d.lightMask !== undefined) e.lightMask = d.lightMask >>> 0;
    if (d.visibility !== undefined) e.visibility = d.visibility >>> 0;
    const attaching = d.parent !== undefined && d.parent !== e.parent;
    if (attaching) {
      this.attached += Number(d.parent !== null) - Number(e.parent !== null);
      e.parent = d.parent;
      if (e.parent === null) e.hidden = false;
      // A parent at scale 0 left no size: the one given counts again, under the new parent or in the world.
      if (e.size[0] === 0) e.size.set(e.given);
    }
    // Only a change of the pose moves the decal in its parent: another one would read back what follow() rounded.
    const moves = attaching || d.position !== undefined || d.rotation !== undefined || d.normal !== undefined || d.size !== undefined;
    if (e.parent !== null && moves) this.bind(e, d, attaching);
    e.stale = true;
  }

  /** Writes the entry's world pose into the parent's frame. */
  private bind(e: Entry, d: DecalChange, attaching: boolean): void {
    const p = e.pose;
    e.hidden = this.parentPose(e.parent!, p) === 0;
    // A parent scaled to nothing has no frame to read the world pose back from: only what is given is written, as at
    // scale 1, and the rest keeps the place it had. A decal attached now takes its whole pose as given.
    const flat = p[3] === 0 || p[8] === 0 || p[9] === 0 || p[10] === 0, all = attaching || !flat;
    if (all || d.position !== undefined) {
      turn(e.local, 0, e.position[0] - p[0], e.position[1] - p[1], e.position[2] - p[2], -p[4], -p[5], -p[6], p[7]);
      for (let i = 0; i < 3; i++) e.local[i] /= p[3] * p[8 + i] || 1;
    }
    if (all || d.rotation !== undefined || d.normal !== undefined) times(e.local, 3, -p[4], -p[5], -p[6], p[7], e.rotation[0], e.rotation[1], e.rotation[2], e.rotation[3]);
    // The box keeps its shape: the parent's uniform scale resizes it, a per-axis one only moves it.
    if (all || d.size !== undefined) for (let i = 0; i < 3; i++) e.local[7 + i] = e.size[i] / (Math.abs(p[3]) || 1);
    // The world pose still holds what was given: the next follow derives it from the parent again.
    if (flat) e.pose[0] = NaN;
  }

  /** The world pose of an attached entry from its parent's, if that moved. False: the parent is gone. */
  private follow(e: Entry): boolean {
    const p = this.scratch, seen = this.parentPose(e.parent!, p);
    if (seen < 0) return false;
    if ((seen === 0) !== e.hidden) { e.hidden = seen === 0; e.stale = true; }
    let moved = false;
    for (let i = 0; i < 11; i++) if (p[i] !== e.pose[i]) { e.pose[i] = p[i]; moved = true; }
    if (!moved) return true;
    const l = e.local;
    turn(e.position, 0, l[0] * p[3] * p[8], l[1] * p[3] * p[9], l[2] * p[3] * p[10], p[4], p[5], p[6], p[7]);
    e.position[0] += p[0]; e.position[1] += p[1]; e.position[2] += p[2];
    times(e.rotation, 0, p[4], p[5], p[6], p[7], l[3], l[4], l[5], l[6]);
    for (let i = 0; i < 3; i++) e.size[i] = l[7 + i] * Math.abs(p[3]);
    e.stale = true;
    return true;
  }

  /** Running fades and parents at scene time `time`. */
  private advance(time: number): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const e = this.list[i];
      if (e.parent !== null && !this.follow(e)) { this.drop(i); continue; }
      if (e.fadeSeconds === 0) continue;
      if (Number.isNaN(e.fadeStart)) e.fadeStart = time;
      const left = 1 - (time - e.fadeStart) / e.fadeSeconds;
      if (left <= 0) { this.drop(i); continue; }
      const alpha = e.opacity * Math.min(1, left);
      if (alpha !== e.alpha) { e.alpha = alpha; e.stale = true; }
    }
  }

  private write(i: number, e: Entry): void {
    const f = this.data, o = this.recordsAt + i * DECAL_VEC4 * 4, look = this.looks[e.look];
    const x = e.rotation[0], y = e.rotation[1], z = e.rotation[2], w = e.rotation[3];
    const px = e.position[0], py = e.position[1], pz = e.position[2];
    // The box axes in world space, the columns of the rotation; each row maps a point to -1..1 along its axis.
    for (let r = 0; r < 3; r++) {
      const k = 2 / e.size[r];
      const ax = k * (r === 0 ? 1 - 2 * (y * y + z * z) : r === 1 ? 2 * (x * y - z * w) : 2 * (x * z + y * w));
      const ay = k * (r === 0 ? 2 * (x * y + z * w) : r === 1 ? 1 - 2 * (x * x + z * z) : 2 * (y * z - x * w));
      const az = k * (r === 0 ? 2 * (x * z - y * w) : r === 1 ? 2 * (y * z + x * w) : 1 - 2 * (x * x + y * y));
      f[o + r * 4] = ax; f[o + r * 4 + 1] = ay; f[o + r * 4 + 2] = az; f[o + r * 4 + 3] = -(ax * px + ay * py + az * pz);
    }
    f[o + 12] = 2 * (x * z + y * w); f[o + 13] = 2 * (y * z - x * w); f[o + 14] = 1 - 2 * (x * x + y * y); f[o + 15] = look.normalScale;
    f[o + 16] = look.color[0]; f[o + 17] = look.color[1]; f[o + 18] = look.color[2]; f[o + 19] = look.color[3] * e.alpha;
    f[o + 20] = look.emissive[0]; f[o + 21] = look.emissive[1]; f[o + 22] = look.emissive[2]; f[o + 23] = look.colorWeight;
    f[o + 24] = look.roughness; f[o + 25] = look.metallic; f[o + 26] = look.roughnessWeight; f[o + 27] = look.metallicWeight;
    // A mask's 32 bits do not fit a float exactly; two halves of 16 do.
    f[o + 28] = look.colorLayer; f[o + 29] = look.surfaceLayer; f[o + 30] = e.lightMask & 0xffff; f[o + 31] = e.lightMask >>> 16;
    f[o + 32] = e.cosStart; f[o + 33] = e.cosEnd; f[o + 34] = this.textureSize / Math.min(e.size[0], e.size[1]); f[o + 35] = 0;
    e.stale = false;
  }

  /**
   * Makes `data` what a view draws: the records, and the cluster lists of the decals its `mask` admits, under `camera`
   * (mask 0: none, at no cost to the pixels). `time` is the scene's clock, which fades follow. Allocation-free while no
   * decal is added or removed.
   */
  prepare(camera: Camera, time: number, mask: number = ALL): void {
    if (this.fading > 0 || this.attached > 0) this.advance(time);
    const n = this.list.length, f = this.data;
    let first = f.length, end = 0;
    for (let i = 0; i < n; i++) {
      const e = this.list[i];
      if (!this.rewrite && !e.stale) continue;
      this.write(i, e);
      const at = this.recordsAt + i * DECAL_VEC4 * 4;
      if (at < first) first = at;
      end = at + DECAL_VEC4 * 4;
    }
    this.rewrite = false;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const e = this.list[i];
      // A box scaled to nothing with its parent covers no point, and its rows are not numbers.
      if ((e.visibility & mask) === 0 || e.alpha === 0 || e.hidden || e.size[0] === 0) continue;
      const o = k * LIGHT_FLOATS + L_POS, s = this.spheres;
      s[o] = e.position[0]; s[o + 1] = e.position[1]; s[o + 2] = e.position[2];
      s[o + 3] = Math.hypot(e.size[0], e.size[1], e.size[2]) / 2;
      this.map[k++] = i;
    }
    let pairs = 0;
    const g = this.grid;
    if (k > 0) {
      const proj = camera.proj, ortho = proj[15] !== 0;
      // The sphere records are point lights (their info word is 0) to the lights' clustering.
      pairs = buildClusters(g, this.spheres, this.sphereWords, k, camera.view, proj[0], proj[5], camera.near, ortho,
        ortho ? proj[12] : -proj[8], ortho ? proj[13] : -proj[9]);
    }
    this.overflow = k === 0 ? 0 : g.overflow;
    // The records' place is data, so one shader serves pools of every size.
    f[0] = g.scale; f[1] = g.bias; f[2] = pairs === 0 ? 0 : k; f[3] = this.recordsAt / 4;
    if (pairs > 0) {
      const at = DECAL_GRID_AT * 4;
      for (let i = 0; i < CLUSTER_CELLS * 2; i++) f[at + i] = g.grid[i];
      const lists = DECAL_LIST_AT * 4;
      for (let i = 0; i < pairs; i++) f[lists + i] = this.map[g.list[i]];
    }
    // The header and the lists against what was uploaded; records are tracked by their entries.
    const changed = this.changed;
    changedRange(this.words, this.previous, pairs > 0 ? DECAL_LIST_AT * 4 + pairs : 4, changed);
    if (changed[1] > changed[0]) {
      for (let i = changed[0]; i < changed[1]; i++) this.previous[i] = this.words[i];
      if (changed[0] < first) first = changed[0];
      if (changed[1] > end) end = changed[1];
    }
    if (!this.uploaded) { first = 0; end = f.length; this.uploaded = true; }
    changed[0] = end > first ? first : 0;
    changed[1] = end > first ? end : 0;
  }
}

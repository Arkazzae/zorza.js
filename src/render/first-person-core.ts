// The first-person layer's part that is the same on both backends (zorzajs/first-person): which instances are in it,
// their own draw list, the frame block it is drawn with, the lights that reach it and its matrices of the last frame.
// No GPU object and no WGSL: the backends' halves are first-person.ts and gl/first-person.ts.
//
// The layer is the world's own geometry at its own place, seen with another angle of view. Under a perspective
// projection that is the camera's x and y scaled by k = tan(world / 2) / tan(layer / 2) in view space, so only the
// projection differs: positions, normals and view vectors stay the true ones, and lights and shadows need nothing new.

import { fail } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { createDrawList, pushDraw, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, type DrawList } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { TRANSFORM_FLOATS } from './instance-layout.ts';
import { LIGHT_FLOATS, type LightList } from './lights.ts';
import { F_CAMERA, F_CLUSTER_DEPTH, F_CLUSTER_DIMS, F_INV_VIEW_PROJ, F_PROJ, F_VIEW_PROJ, FRAME_FLOATS } from './material-layout.ts';
import type { GeometryTable } from './meshes.ts';

/**
 * The layer's depth range: the last 1/64 of the reverse-Z buffer, which the world reaches only within 1.6 % of its near
 * plane. So the layer wins against every wall without a second depth buffer.
 */
export const LAYER_FROM = 1 - 1 / 64;

/** k of the header: how much larger the layer shows a view-space x or y than the world does. */
export function layerScale(worldFovY: number, layerFovY: number): number {
  return Math.tan(worldFovY * 0.5) / Math.tan(layerFovY * 0.5);
}

/** A projection with x and y scaled by `k` and near plane `near` (column-major reverse-Z, perspective). */
export function layerProjection(out: Float32Array, proj: Float32Array, k: number, near: number): void {
  out.set(proj);
  out[0] = proj[0] * k;
  out[5] = proj[5] * k;
  out[14] = near;
}

/**
 * The frame block's `proj` for the layer, which shaders only invert: eyeDepth (shaders/view.wgsl.ts) must give the
 * true eye distance from the depth the viewport wrote, LAYER_FROM + (1 - LAYER_FROM) * near / distance.
 */
export function layerDepthProjection(proj: Float32Array, near: number): void {
  proj[10] = -LAYER_FROM;
  proj[14] = (1 - LAYER_FROM) * near;
}

/** The world point that the world's projection puts where the layer draws `point`, at the same eye distance. */
export function layerToWorld(out: Float32Array | number[], point: ArrayLike<number>, camera: Camera, fovY: number): void {
  const v = camera.view, k = camera.projection === 'perspective' ? layerScale(camera.fovY, fovY) : 1;
  const x = point[0], y = point[1], z = point[2];
  // The view matrix is a rotation and a translation: its rows are the camera's axes.
  const vx = v[0] * x + v[4] * y + v[8] * z + v[12];
  const vy = v[1] * x + v[5] * y + v[9] * z + v[13];
  const dx = vx * (k - 1), dy = vy * (k - 1);
  out[0] = x + v[0] * dx + v[1] * dy;
  out[1] = y + v[4] * dx + v[5] * dy;
  out[2] = z + v[8] * dx + v[9] * dy;
}

/**
 * The layer's view-projection from the world's `m` (perspective reverse-Z, column-major, jittered or not): view-space x
 * and y scaled by `k`, near plane `near`, the projection's offset (jitter, safe area) kept. Needs neither matrix apart.
 */
export function layerViewProjection(out: Float32Array, m: Float32Array, k: number, near: number, outAt = 0, at = 0): void {
  // Row 3 is minus the view's z row, a unit vector the view's x and y rows are orthogonal to: the dot product of a row
  // with it is the projection's offset on that axis, which is not scaled.
  for (let row = 0; row < 2; row++) {
    const offset = -(m[at + row] * m[at + 3] + m[at + 4 + row] * m[at + 7] + m[at + 8 + row] * m[at + 11]);
    for (let c = 0; c < 4; c++) out[outAt + c * 4 + row] = k * m[at + c * 4 + row] + (k - 1) * offset * m[at + c * 4 + 3];
  }
  for (let c = 0; c < 4; c++) {
    out[outAt + c * 4 + 2] = c === 3 ? near : 0;
    out[outAt + c * 4 + 3] = m[at + c * 4 + 3];
  }
}

/**
 * frame.cut (cutoff.ts, the block's last vec4) with which no part fades: a size of zero is past the size threshold and
 * any distance is inside the distance one. The camera's cutoff fade is made for the world, never for the hands.
 */
const NO_FADE = [-1, 1, 1e30, 1];

function refuseStatic(): never {
  fail('createFirstPersonLayer: a static placement has a visibility bit of the layer; the layer draws dynamic instances only');
}

export class LayerCore {
  readonly bits: number;
  fovY: number;
  readonly near: number;
  /** The frame being drawn has a layer: a perspective camera's frame into the canvas that admits its bits. */
  active = false;
  /** k of this frame (buildFrame). */
  scale = 1;
  /** Its draws: [0, glassStart) opaque and masked, [glassStart, solidEnd) glass, [solidEnd, count) blended. */
  list: DrawList = createDrawList(1);
  order = new Uint32Array(0);
  glassStart = 0;
  solidEnd = 0;
  /** Instances in `order`, and their triangles. */
  items = 0;
  triangles = 0;
  /** The frame block the layer is drawn with: the world's, patched (buildFrame). */
  readonly frame = new Float32Array(FRAME_FLOATS);
  readonly frameU32 = new Uint32Array(this.frame.buffer);
  /**
   * The lights that reach the layer's bounds, ascending, and their number: the one cell of its light grid. The list has
   * room for every light of the scene, so none is ever cut.
   */
  lights = new Uint32Array(0);
  /** The cell: offset 0 and the count (shaders/forward.wgsl.ts lightRange). */
  readonly cell = new Uint32Array(2);
  /** World bounds of the layer's instances: min x, y, z, max x, y, z. */
  readonly bounds = new Float32Array(6);
  /** The pixels of the render rectangle the layer may cover: x, y, width, height, top left origin (cover). */
  readonly scissor = new Int32Array(4);
  private readonly proj = new Float32Array(16);
  private distances = new Float64Array(0);

  /** The layer's own shadows (createFirstPersonLayer's `shadows`): the backend's object, else null. */
  shadows: { release(): void } | null = null;
  /** Items left out of this frame's layer (refuseReaders). */
  left = 0;
  /** Last frame's scale by the temporal target of each view, so its previous matrix is the one that view drew with. */
  readonly scales = new WeakMap<object, number>();
  private reader: ((variant: number) => string | undefined) | undefined;
  private report: ((message: string) => void) | undefined;

  constructor(bits: number, fovY: number, near: number) {
    this.bits = bits >>> 0;
    this.fovY = fovY;
    this.near = near;
  }

  /**
   * The layer's draws from the dynamic set's sorted items, after its prepare: the instances the view's `mask` admits
   * whose visibility bits are all the layer's, never culled. `world` is the frame block, for the eye. Returns whether
   * any of them is glass. Allocates only when the set grew.
   */
  collect(set: DynamicSet, geometry: GeometryTable, world: Float32Array, mask: number): boolean {
    this.glassStart = this.solidEnd = this.items = this.triangles = this.left = 0;
    const b = this.bounds, bits = set.visibility;
    b[0] = b[1] = b[2] = Infinity; b[3] = b[4] = b[5] = -Infinity;
    this.list.count = 0;
    if (bits === null) return false;
    const size = set.drawOrder.length;
    if (this.order.length < size) {
      this.order = new Uint32Array(size);
      this.list = createDrawList(size);
      this.distances = new Float64Array(size);
    }
    const list = this.list, order = this.order, visible = set.visible, inst = set.itemInstance;
    const others = ~this.bits, sorted = set.sortedSolid, segEnd = set.segEnd;
    let n = 0, k = 0;
    for (let s = 0; s < set.segCount; s++) {
      if (s === set.glassSeg) this.glassStart = list.count;
      const end = segEnd[s], first = n;
      for (; k < end; k++) {
        const it = sorted[k], h = inst[it];
        if (visible[h] === 0 || (bits[h] & others) !== 0 || (bits[h] & mask) === 0) continue;
        order[n++] = it;
        this.bound(set, h);
      }
      if (n > first) this.push(set, geometry, order[first], first, n - first);
    }
    this.solidEnd = list.count;
    if (set.glassSeg >= set.segCount) this.glassStart = list.count;
    // Blended: far to near from the eye, by insertion (a layer holds few).
    const tr = set.transforms, distance = this.distances, blend = set.blendItems;
    const from = n;
    for (let i = 0; i < set.blendCount; i++) {
      const it = blend[i], h = inst[it];
      if (visible[h] === 0 || (bits[h] & others) !== 0 || (bits[h] & mask) === 0) continue;
      const hook = this.reader?.(set.itemVariant[it]);
      if (hook !== undefined) {
        this.left++;
        this.bound(set, h);
        this.report?.(`first-person layer: hook '${hook}' calls sceneDepthAt, and the depth is the world's, not one the layer's projection can read: the instance is not drawn`);
        this.report = undefined;
        continue;
      }
      const o = h * TRANSFORM_FLOATS;
      const dx = tr[o] - world[F_CAMERA], dy = tr[o + 1] - world[F_CAMERA + 1], dz = tr[o + 2] - world[F_CAMERA + 2];
      const d = dx * dx + dy * dy + dz * dz;
      let j = n++;
      for (; j > from && distance[j - 1] < d; j--) { order[j] = order[j - 1]; distance[j] = distance[j - 1]; }
      order[j] = it;
      distance[j] = d;
      this.bound(set, h);
    }
    for (let j = from; j < n; j++) this.push(set, geometry, order[j], j, 1);
    this.items = n;
    return this.solidEnd > this.glassStart;
  }

  /**
   * Takes the instances of every layer of the scene (`owner`, LayerList.owner) out of the set's draw list and order, so
   * that no later pass of the world (the main pass, temporal antialiasing's movers) draws them as the world's. The order
   * of this layer, the one the view draws, goes behind what is left, where its own draws point. Returns the items of
   * both, for the order's upload.
   */
  strip(set: DynamicSet, owner: Uint32Array): number {
    const list = set.list, d = list.data, order = set.drawOrder, inst = set.itemInstance, bits = set.visibility!;
    const ranges = list.ranges;
    let n = 0, out = 0, glass = -1, opaque = -1, first = -1, from = 0;
    for (let i = 0; i < list.count; i++) {
      if (i === set.glassStart) glass = out;
      if (i === set.opaqueEnd) opaque = out;
      const o = i * DRAW_FIELDS;
      // A cluster cut (cluster-draws.ts) draws one run of instances in several index ranges: they go on sharing it.
      if (d[o + D_FIRST_INSTANCE] !== first) {
        first = d[o + D_FIRST_INSTANCE];
        from = n;
        for (let j = first, end = j + d[o + D_INSTANCE_COUNT]; j < end; j++) {
          const it = order[j];
          // A layer's instance has all its bits among that layer's, so its lowest bit names the only one it can be in.
          const b = bits[inst[it]];
          if (b !== 0 && (b & ~owner[31 - Math.clz32(b & -b)]) !== 0) order[n++] = it;
        }
      }
      if (n === from) continue;
      const to = out * DRAW_FIELDS;
      d[to + D_PIPELINE] = d[o + D_PIPELINE];
      d[to + D_BIND_GROUP] = d[o + D_BIND_GROUP];
      d[to + D_GEOMETRY] = d[o + D_GEOMETRY];
      d[to + D_FIRST_INSTANCE] = from;
      d[to + D_INSTANCE_COUNT] = n - from;
      if (ranges !== undefined) { ranges[out * 2] = ranges[i * 2]; ranges[out * 2 + 1] = ranges[i * 2 + 1]; }
      out++;
    }
    set.glassStart = glass < 0 ? out : glass;
    set.opaqueEnd = opaque < 0 ? out : opaque;
    list.count = out;
    // There is room: the layer's items are none of those left.
    for (let i = 0; i < this.items; i++) order[n + i] = this.order[i];
    for (let i = 0; i < this.list.count; i++) this.list.data[i * DRAW_FIELDS + D_FIRST_INSTANCE] += n;
    set.visibleItems = n + this.items;
    return set.visibleItems;
  }

  /**
   * Leaves a blended item out of the layer where `reader` names its hook, one that reads the scene depth, and says so
   * to `report` once: the layer's projection is not the one that depth was drawn with.
   */
  refuseReaders(reader: (variant: number) => string | undefined, report: (message: string) => void): void {
    this.reader = reader;
    this.report = report;
  }

  /** The layer draws dynamic instances only: a static of the set with one of its bits is refused at load. */
  refuseStatics(set: DynamicSet, merged: Uint32Array | null): void {
    const bits = set.visibility;
    if (merged?.some((b) => (b & this.bits) !== 0) || bits !== null && bits.some((b, i) => set.staticSlot[i] !== 0 && (b & this.bits) !== 0)) {
      refuseStatic();
    }
  }

  /** The statics a scene edit adds, refused as at creation. */
  refuseAdded(descs: readonly { readonly visibility?: number }[]): void {
    if (descs.some((d) => ((d.visibility ?? 0) & this.bits) !== 0)) refuseStatic();
  }

  private bound(set: DynamicSet, h: number): void {
    const o = h * TRANSFORM_FLOATS, tr = set.transforms, r = set.cullRadius[h] * tr[o + 3], b = this.bounds;
    for (let a = 0; a < 3; a++) {
      const p = tr[o + a];
      if (p - r < b[a]) b[a] = p - r;
      if (p + r > b[3 + a]) b[3 + a] = p + r;
    }
  }

  private push(set: DynamicSet, geometry: GeometryTable, it: number, first: number, count: number): void {
    const list = this.list, v = set.itemVariant[it], g = set.itemGeometry[it], bind = set.itemBindGroup[it];
    this.triangles += (geometry.indexCount[g] / 3) * count;
    // Blended items of one kind that follow each other are one draw.
    if (first > 0 && count === 1 && list.count > this.solidEnd && this.solidEnd >= this.glassStart) {
      const o = (list.count - 1) * DRAW_FIELDS, d = list.data;
      if (d[o] === v && d[o + 1] === bind && d[o + 2] === g) { d[o + D_INSTANCE_COUNT]++; return; }
    }
    pushDraw(list, v, bind, g, first, count);
  }

  /**
   * The layer's frame block from the world's, `world` being complete: the jittered projection scaled, the layer's near
   * plane, and `proj` as eyeDepth needs it. The froxel grid, when the frame has one, becomes one cell.
   */
  buildFrame(world: Float32Array): void {
    const f = this.frame, u = this.frameU32, proj = this.proj;
    f.set(world);
    f.set(NO_FADE, FRAME_FLOATS - 4);
    for (let i = 0; i < 16; i++) proj[i] = world[F_PROJ + i];
    // The layer's vertical scale is its own angle of view's, whatever the camera's is.
    const k = this.scale = 1 / (proj[5] * Math.tan(this.fovY * 0.5));
    layerViewProjection(f, world, k, this.near, F_VIEW_PROJ, F_VIEW_PROJ);
    for (let i = 0; i < 16; i++) this.viewProj[i] = f[F_VIEW_PROJ + i];
    mat4.invert(this.inverse, this.viewProj);
    f.set(this.inverse, F_INV_VIEW_PROJ);
    layerProjection(proj, proj, k, this.near);
    layerDepthProjection(proj, this.near);
    f.set(proj, F_PROJ);
    if (u[F_CLUSTER_DIMS + 3] !== 0) {
      u[F_CLUSTER_DIMS] = u[F_CLUSTER_DIMS + 1] = u[F_CLUSTER_DIMS + 2] = 1;
      // Any finite slice: there is one.
      f[F_CLUSTER_DEPTH + 1] = 0; f[F_CLUSTER_DEPTH + 2] = 0;
    }
  }

  private readonly viewProj = new Float32Array(16);
  private readonly inverse = new Float32Array(16);

  /**
   * The lights whose range reaches the layer's bounds, ascending as the flat walk visits them: what it leaves out lights
   * nothing of the layer, so the picture is the flat walk's. Directional lights have range 0 and are walked apart.
   */
  cullLights(lights: LightList): void {
    if (this.lights.length < lights.capacity) this.lights = new Uint32Array(lights.capacity);
    const f = lights.f32, out = this.lights, b = this.bounds;
    let n = 0;
    for (let i = 0; i < lights.count; i++) {
      const o = i * LIGHT_FLOATS, r = f[o + 3];
      if (!(r > 0)) continue;
      let d2 = 0;
      for (let a = 0; a < 3; a++) {
        const p = f[o + a], d = p < b[a] ? b[a] - p : p > b[3 + a] ? p - b[3 + a] : 0;
        d2 += d * d;
      }
      if (d2 < r * r) out[n++] = i;
    }
    this.cell[1] = n;
  }

  /**
   * `scissor` from the layer's bounds as `frame` projects them into `width` × `height` pixels; all of it when a corner
   * lies before the layer's near plane.
   */
  cover(width: number, height: number): void {
    const f = this.frame, b = this.bounds, s = this.scissor, m = F_VIEW_PROJ;
    let x0 = 1, y0 = 1, x1 = -1, y1 = -1;
    for (let c = 0; c < 8; c++) {
      const x = b[c & 1 ? 3 : 0], y = b[c & 2 ? 4 : 1], z = b[c & 4 ? 5 : 2];
      const w = f[m + 3] * x + f[m + 7] * y + f[m + 11] * z + f[m + 15];
      if (!(w > this.near)) { x0 = y0 = -1; x1 = y1 = 1; break; }
      const px = (f[m] * x + f[m + 4] * y + f[m + 8] * z + f[m + 12]) / w;
      const py = (f[m + 1] * x + f[m + 5] * y + f[m + 9] * z + f[m + 13]) / w;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
    }
    const left = Math.max(0, Math.floor((x0 * 0.5 + 0.5) * width) - 1), right = Math.min(width, Math.ceil((x1 * 0.5 + 0.5) * width) + 1);
    const top = Math.max(0, Math.floor((0.5 - y1 * 0.5) * height) - 1), bottom = Math.min(height, Math.ceil((0.5 - y0 * 0.5) * height) + 1);
    s[0] = left; s[1] = top; s[2] = Math.max(0, right - left); s[3] = Math.max(0, bottom - top);
  }
}

/** The layers of one scene, in the order they were made. No two share a visibility bit. */
export class LayerList {
  readonly layers: LayerCore[] = [];
  /** By bit: the bits of the layer that holds it, 0 where none does. */
  readonly owner = new Uint32Array(32);
  private warned = false;

  add(layer: LayerCore): void {
    this.layers.push(layer);
    this.own(layer.bits, layer.bits);
  }

  remove(layer: LayerCore): void {
    this.layers.splice(this.layers.indexOf(layer), 1);
    this.own(layer.bits, 0);
  }

  /** The layer a view with `mask` draws: the first made of those whose bits it holds, else null. */
  pick(mask: number): LayerCore | null {
    let picked: LayerCore | null = null;
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i];
      if ((mask & layer.bits) === 0) continue;
      if (picked === null) {
        picked = layer;
        continue;
      }
      // development only {
      if (!this.warned) {
        this.warned = true;
        console.warn(`[zorza] a view's mask holds the bits of several first-person layers: it draws the layer of visibility ${picked.bits} and leaves the instances of the others out; give each camera view or camera.mask one layer's bits`);
      }
      // } development only
    }
    return picked;
  }

  /** The statics a scene edit adds, refused as at creation. */
  refuseAdded(descs: readonly { readonly visibility?: number }[]): void {
    for (const layer of this.layers) layer.refuseAdded(descs);
  }

  private own(bits: number, value: number): void {
    for (let i = 0; i < 32; i++) if ((bits & (1 << i)) !== 0) this.owner[i] = value;
  }
}

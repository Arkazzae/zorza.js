// Hydrostatic forces from displaced volume and hydrodynamic drag. Registered
// arrays hold the water handles, properties and immersion flags for rollback.

import { assertFiniteArray, fail } from '../core/assert.ts';
import { handleSplit } from '../core/handle.ts';
import { nextGeneration } from '../core/handle-slots.ts';
import { BoundedSubmersion } from './bounded-submersion.ts';
import { EVENT_WATER_ENTER, EVENT_WATER_EXIT, type EventQueue } from './events.ts';
import { heightfieldShape, type HeightfieldData } from './heightfield.ts';
import { quatMul, quatRotate, quatRotateInv } from './math.ts';
import { SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_SPHERE, type Shape } from './shapes.ts';
import { hashWords, StateRegistry } from './state.ts';
import {
  BF_AWAKE, BODY_DYNAMIC, CF_SENSOR, KF_DISABLED, KF_SENSOR, KF_TOUCHING, LOCK_TX, LOCK_TY, LOCK_TZ, type BodyStore, type ColliderStore,
} from './store.ts';
import type { Body, World } from './world.ts';
import { SUB_AREA, SUB_VOLUME, SUB_X, SUB_Y, SUB_Z, SUBMERGED_SIZE, submergedPlane } from './submerged.ts';
import {
  compileWaves, MAX_WAVES, SURFACE_VX, SURFACE_VY, SURFACE_VZ, SURFACE_Y, SurfaceSampler, WAVE_STRIDE, type GerstnerWave,
} from './water-surface.ts';

/** What every kind of water volume takes. A negative or not finite number throws. */
export interface WaterProperties {
  /** Fluid density, kg/m³, 0 or more. @default 1000 */
  density?: number;
  /** Linear drag rate of a fully submerged body, 1/s, 0 or more; a partly submerged body gets its share. @default 1 */
  linearDrag?: number;
  /** Angular drag rate of a fully submerged body, 1/s, 0 or more. @default 1 */
  angularDrag?: number;
  /** Flow velocity in world space, m/s; drag pulls bodies towards it. @default [0, 0, 0] */
  velocity?: ArrayLike<number>;
}

/** Water below a plane: the fluid fills n · x ≤ offset. */
export interface PlaneWaterDef extends WaterProperties {
  kind: 'plane';
  /** Normal pointing out of the fluid; normalised. @default [0, 1, 0] */
  normal?: ArrayLike<number>;
  /** Offset of the surface along the unit normal, m. @default 0 */
  offset?: number;
}

/** Water filling an axis-aligned box; its upper Y face is the surface. */
export interface BoxWaterDef extends WaterProperties {
  kind: 'box';
  /** Lower world corner, m. */
  min: ArrayLike<number>;
  /** Upper world corner, m; each axis above `min`. */
  max: ArrayLike<number>;
}

/** Open water with up to eight Gerstner waves on a mean surface. */
export interface WavesWaterDef extends WaterProperties {
  kind: 'waves';
  /** Mean surface height in world space, m. @default 0 */
  height?: number;
  /** One to eight waves, each with an XZ `direction`, `amplitude` (m) and `wavelength` (m). */
  waves: readonly GerstnerWave[];
}

/** Water below the triangles of a heightfield, within the grid's footprint. */
export interface HeightfieldWaterDef extends WaterProperties {
  kind: 'heightfield';
  /** The surface, from `heightfield()`'s data. */
  field: HeightfieldData;
  /** World position of the grid's (0, 0) corner and of height 0, m. @default [0, 0, 0] */
  origin?: ArrayLike<number>;
}

/** What `createWaterVolume(world, def)` takes: one of the four kinds, told apart by `kind`. */
export type WaterDef = PlaneWaterDef | BoxWaterDef | WavesWaterDef | HeightfieldWaterDef;

/**
 * The answer of WaterVolume.sample(point): where a world point is against the volume's surface. Keep one and pass it
 * back in to query without allocating.
 */
export interface WaterSample {
  /** True when the point is in the fluid: at or below the surface and within the volume's bounds. */
  inside: boolean;
  /** Distance below the surface, m, negative above it: along the normal for a plane, vertical otherwise. 0 outside the bounds of a box or heightfield. */
  depth: number;
  /** Unit surface normal at the point, out of the fluid. */
  normal: Float64Array;
  /** Fluid velocity, m/s: the volume's, plus the surface's own motion for waves. */
  flow: Float64Array;
}

/** A body only the water holds stays awake while it floats more than this off its float line, m. */
const HOLD = 0.0005;
/** Half width of the difference that gives the normal of a curved surface, m. */
const SLOPE_STEP = 1e-4;

const W_STRIDE = 23;
const W_NX = 0, W_NY = 1, W_NZ = 2, W_D = 3, W_DENSITY = 4;
const W_LINEAR = 5, W_ANGULAR = 6, W_FLOW = 7;
const W_KIND = 10, W_BOUNDS = 11;
const W_SURFACE = 17, W_AMPLITUDE = 18, W_CHOP = 19, W_ORIGIN = 20;
const WATER_PLANE = 1, WATER_BOX = 2, WATER_WAVES = 3, WATER_FIELD = 4;


function nonnegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) fail(`physics water: ${name} must be finite and nonnegative`);
  return value;
}

function addOuter(tensor: Float64Array, x: number, y: number, z: number, scale: number): void {
  tensor[0] += scale * x * x; tensor[1] += scale * y * y; tensor[2] += scale * z * z;
  tensor[3] += scale * x * y; tensor[4] += scale * x * z; tensor[5] += scale * y * z;
}

/** Solves (I + h² I_world⁻¹ K)·ω = ω_explicit for the waterplane stiffness. */
function implicitRotation(K: Float64Array, mass: Float64Array, i: number, params: Float64Array, v: Float64Array): void {
  const h = params[0];
  const h2 = h * h * params[1];
  const xx = K[0] * h2, yy = K[1] * h2, zz = K[2] * h2, xy = K[3] * h2, xz = K[4] * h2, yz = K[5] * h2;
  const A = mass[i], E = mass[i + 1], I = mass[i + 2], B = mass[i + 3], C = mass[i + 4], F = mass[i + 5];
  const a = 1 + A * xx + B * xy + C * xz, b = A * xy + B * yy + C * yz, c = A * xz + B * yz + C * zz;
  const d = B * xx + E * xy + F * xz, e = 1 + B * xy + E * yy + F * yz, f = B * xz + E * yz + F * zz;
  const g = C * xx + F * xy + I * xz, j = C * xy + F * yy + I * yz, k = 1 + C * xz + F * yz + I * zz;
  const adj0 = e * k - f * j, adj1 = c * j - b * k, adj2 = b * f - c * e;
  const inv = 1 / (a * adj0 + d * adj1 + g * adj2);
  const x = v[3], y = v[4], z = v[5];
  v[3] = (adj0 * x + adj1 * y + adj2 * z) * inv;
  v[4] = ((f * g - d * k) * x + (a * k - c * g) * y + (c * d - a * f) * z) * inv;
  v[5] = ((d * j - e * g) * x + (b * g - a * j) * y + (a * e - b * d) * z) * inv;
}

export class WaterStore {
  /** @internal The live handle of each slot, 0 while the slot is free. */
  readonly live: Int32Array;
  private readonly generation: Int32Array;
  private readonly state: Float64Array;
  private readonly words: Uint32Array;
  private readonly meta: Int32Array;
  private readonly wet: Uint32Array;
  /** The body store's buoyancySlices of each body. */
  private readonly slices: Uint8Array;
  private readonly waveData: Float64Array;
  private readonly waveWords: Uint32Array;
  // Like collision shapes, field samples are immutable definitions indexed by snapshots.
  private readonly fields: HeightfieldData[] = [];
  private readonly fieldIds = new WeakMap<HeightfieldData, number>();
  private readonly fieldHashes: number[] = [];
  private readonly sampler: SurfaceSampler;
  private readonly slotBits: number;
  /** @internal */
  readonly slotMask: number;
  private readonly generationLimit: number;

  private readonly pose = new Float64Array(7);
  private readonly origin = new Float64Array(3);
  private readonly bounded = new BoundedSubmersion();
  private readonly plane = new Float64Array(4);
  private readonly sample = new Float64Array(SUBMERGED_SIZE);
  private readonly chosen = new Float64Array(SUBMERGED_SIZE);
  private readonly arm = new Float64Array(3);
  private readonly angularStiffness = new Float64Array(6);
  private readonly rotationStep = new Float64Array(2);
  // Normal, plane offset in the shape frame and fluid velocity.
  private readonly planeProperties = new Float64Array(7);
  private readonly chosenProperties = new Float64Array(7);
  private prepared = false;
  /** Per body, of the last substep: off its float line or in moving water, so not at rest. Not simulation state. */
  private readonly unsettled: Uint8Array;
  /** Per body: what a volume displaced before a change to it. */
  private readonly before: Float64Array;
  private readonly queryStep = new Float64Array(3);
  private total = 0;

  /** The water block of a snapshot: every array registered here, in this order. */
  readonly registry = new StateRegistry();
  /** @internal The object of each slot's volume, as createWaterVolume gave it; restore puts back the one the game holds. */
  readonly _objs: (WaterVolume | null)[];
  private readonly snapObjs = new WeakMap<Uint8Array, (WaterVolume | null)[]>();

  constructor(capacity: number, bodies: number, slices: Uint8Array) {
    this._objs = new Array<WaterVolume | null>(capacity).fill(null);
    const split = handleSplit(Math.max(1, capacity - 1));
    this.slotBits = split.slotBits;
    this.slotMask = (1 << split.slotBits) - 1;
    this.generationLimit = split.genLimit;
    // Simulation state is registered here and nowhere else; scratch is not registered.
    const registry = this.registry;
    this.live = registry.i32(capacity);
    this.generation = registry.i32(capacity, 1);
    this.state = registry.f64(W_STRIDE * capacity);
    this.words = new Uint32Array(this.state.buffer);
    this.meta = registry.i32(3);
    this.wet = registry.u32(capacity ? bodies : 0);
    this.slices = slices;
    this.waveData = registry.f64(capacity * MAX_WAVES * WAVE_STRIDE);
    this.waveWords = new Uint32Array(this.waveData.buffer);
    this.sampler = new SurfaceSampler(this.state, this.waveData);
    this.unsettled = new Uint8Array(bodies);
    this.before = new Float64Array(bodies);
  }

  /** Puts every array back to the state the store was made in (restore of a snapshot taken without water). */
  reset(): void { this.registry.reset(); }

  /** Keeps the volume objects with snapshot `buf`; the same buffer taken again reuses its array. */
  keep(buf: Uint8Array): void {
    const n = this._objs.length, kept = this.snapObjs.get(buf);
    if (kept !== undefined) for (let i = 0; i < n; i++) kept[i] = this._objs[i];
    else this.snapObjs.set(buf, this._objs.slice());
  }

  /** After a restore: each live volume gets back the object that had its handle when `buf` was taken. */
  revive(w: World, buf: Uint8Array): void {
    const L = this.live, objs = this._objs, held = this.snapObjs.get(buf);
    for (let s = 0; s < objs.length; s++) {
      const h = L[s];
      if (h === 0) continue;
      // The snapshot's own object first: the object of now can carry the same handle number and be another.
      const was = held?.[s] ?? null, o = objs[s];
      objs[s] = was !== null && was.id === h ? was : o !== null && o.id === h ? o : new WaterVolume(w, this, h, s);
    }
  }

  get count(): number { return this.meta[0]; }
  get timeVarying(): boolean { return this.meta[2] > 0; }


  nearWaves(bodies: BodyStore, body: number): boolean {
    const y = bodies.pos[3 * body + 1], extent = bodies.extent[body];
    for (let w = 0; w < this.meta[1]; w++) {
      if (this.live[w] === 0) continue;
      const o = w * W_STRIDE, state = this.state;
      if (state[o + W_KIND] !== WATER_WAVES || state[o + W_AMPLITUDE] === 0) continue;
      if (y - extent < state[o + W_D] && y + extent > state[o + W_ORIGIN + 1] - state[o + W_AMPLITUDE]) return true;
    }
    return false;
  }

  private fieldId(data: HeightfieldData): number {
    const found = this.fieldIds.get(data);
    if (found !== undefined) {
      const current = this.fields[found];
      if (current.cols === data.cols && current.rows === data.rows && current.cellX === data.cellX && current.cellZ === data.cellZ
        && current.heights.every((value, i) => Object.is(value, data.heights[i]))) return found;
    }
    if (!Number.isInteger(data.cols) || !Number.isInteger(data.rows) || !Number.isFinite(data.cellX) || !Number.isFinite(data.cellZ)) {
      fail('physics water: invalid heightfield dimensions');
    }
    const field = heightfieldShape(data.cols, data.rows, data.heights, data.cellX, data.cellZ).heightfield!;
    const id = this.fields.length;
    this.fields.push(field);
    this.fieldIds.set(data, id);
    const dimensions = Float64Array.of(field.cols, field.rows, field.cellX, field.cellZ);
    const hash = hashWords(2166136261, new Uint32Array(dimensions.buffer), 0, 2 * dimensions.length);
    this.fieldHashes.push(hashWords(hash, new Uint32Array(field.heights.buffer), 0, 2 * field.heights.length));
    return id;
  }

  create(def: WaterDef): number {
    if (def.kind !== 'plane' && def.kind !== 'box' && def.kind !== 'waves' && def.kind !== 'heightfield') {
      fail('physics water: unknown volume kind');
    }
    const slot = this.live.indexOf(0);
    if (slot < 0) fail(`physics: water capacity ${this.live.length} reached; raise maxWaters`);
    const normal = (def.kind === 'plane' ? def.normal : undefined) ?? [0, 1, 0];
    assertFiniteArray(normal, 3, 'physics water normal');
    const nx = normal[0], ny = normal[1], nz = normal[2];
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(length > 0) || !Number.isFinite(length)) fail('physics water: invalid plane normal');
    if (def.kind === 'box') {
      assertFiniteArray(def.min, 3, 'physics water box min');
      assertFiniteArray(def.max, 3, 'physics water box max');
      for (let k = 0; k < 3; k++) if (!(def.max[k] > def.min[k])) fail('physics water: box max must exceed min on all axes');
    }
    const density = nonnegative(def.density ?? 1000, 'density');
    const linear = nonnegative(def.linearDrag ?? 1, 'linearDrag');
    const angular = nonnegative(def.angularDrag ?? 1, 'angularDrag');
    const flow = def.velocity ?? [0, 0, 0];
    assertFiniteArray(flow, 3, 'physics water velocity');

    const wave = def.kind === 'waves' ? compileWaves(def.waves) : null;
    const origin = (def.kind === 'heightfield' ? def.origin : undefined) ?? [0, 0, 0];
    assertFiniteArray(origin, 3, 'physics water surface origin');
    const fieldId = def.kind === 'heightfield' ? this.fieldId(def.field) : -1;
    let offset = 0;
    if (def.kind === 'plane') offset = def.offset ?? 0;
    else if (def.kind === 'box') offset = def.max[1];
    else if (def.kind === 'waves') offset = (def.height ?? 0) + wave!.amplitude;
    else offset = origin[1] + this.fields[fieldId].maxHeight;
    if (!Number.isFinite(offset)) fail('physics water: surface elevation must be finite');
    let fieldX = 0, fieldZ = 0;
    if (fieldId >= 0) {
      const field = this.fields[fieldId];
      fieldX = origin[0] + (field.cols - 1) * field.cellX;
      fieldZ = origin[2] + (field.rows - 1) * field.cellZ;
      if (!Number.isFinite(fieldX) || !Number.isFinite(fieldZ)) fail('physics water: heightfield bounds must be finite');
    }
    const base = slot * W_STRIDE, state = this.state;
    state[base + W_NX] = nx / length; state[base + W_NY] = ny / length; state[base + W_NZ] = nz / length;
    state[base + W_D] = offset;
    state[base + W_DENSITY] = density;
    state[base + W_LINEAR] = linear; state[base + W_ANGULAR] = angular;
    state[base + W_FLOW] = flow[0]; state[base + W_FLOW + 1] = flow[1]; state[base + W_FLOW + 2] = flow[2];
    state[base + W_KIND] = def.kind === 'plane' ? WATER_PLANE : def.kind === 'box' ? WATER_BOX : def.kind === 'waves' ? WATER_WAVES : WATER_FIELD;
    if (def.kind === 'box') {
      for (let k = 0; k < 3; k++) {
        state[base + W_BOUNDS + k] = def.min[k];
        state[base + W_BOUNDS + 3 + k] = def.max[k];
      }
    } else if (def.kind === 'heightfield') {
      state[base + W_SURFACE] = fieldId;
      state[base + W_ORIGIN] = origin[0]; state[base + W_ORIGIN + 1] = origin[1]; state[base + W_ORIGIN + 2] = origin[2];
      state[base + W_BOUNDS] = origin[0]; state[base + W_BOUNDS + 2] = origin[2];
      state[base + W_BOUNDS + 3] = fieldX; state[base + W_BOUNDS + 5] = fieldZ;
    } else if (def.kind === 'waves') {
      this.waveData.set(wave!.data, slot * MAX_WAVES * WAVE_STRIDE);
      state[base + W_SURFACE] = def.waves.length;
      state[base + W_ORIGIN + 1] = def.height ?? 0;
      state[base + W_AMPLITUDE] = wave!.amplitude;
      state[base + W_CHOP] = wave!.chop;
      if (wave!.amplitude > 0) this.meta[2]++;
    }
    const handle = (this.generation[slot] << this.slotBits) | slot;
    this.live[slot] = handle;
    this.meta[0]++;
    if (slot >= this.meta[1]) this.meta[1] = slot + 1;
    return handle;
  }

  /** Removes the volume in live slot `slot`; WaterVolume.remove() checks. */
  remove(slot: number, bodies: BodyStore, events: EventQueue): void {
    const handle = this.live[slot];
    const bit = 1 << slot;
    for (let b = 0; b < bodies.high; b++) {
      if ((this.wet[b] & bit) === 0) continue;
      this.wet[b] &= ~bit;
      events.pushWater(EVENT_WATER_EXIT, bodies.handle[b], handle);
    }
    this.live[slot] = 0;
    this.generation[slot] = nextGeneration(this.generation[slot], this.generationLimit);
    const o = W_STRIDE * slot;
    if (this.state[o + W_KIND] === WATER_WAVES) {
      if (this.state[o + W_AMPLITUDE] > 0) this.meta[2]--;
      this.waveData.fill(0, slot * MAX_WAVES * WAVE_STRIDE, (slot + 1) * MAX_WAVES * WAVE_STRIDE);
    }
    this.state.fill(0, W_STRIDE * slot, W_STRIDE * (slot + 1));
    this.meta[0]--;
    while (this.meta[1] > 0 && this.live[this.meta[1] - 1] === 0) this.meta[1]--;
  }

  removeBody(slot: number, handle: number, events: EventQueue): void {
    this.setWet(slot, handle, 0, events);
  }

  private setWet(slot: number, handle: number, mask: number, events: EventQueue): void {
    let changed = this.wet[slot] ^ mask;
    while (changed !== 0) {
      const bit = changed & -changed;
      const water = 31 - Math.clz32(bit);
      events.pushWater((mask & bit) ? EVENT_WATER_ENTER : EVENT_WATER_EXIT, handle, this.live[water]);
      changed &= changed - 1;
    }
    this.wet[slot] = mask;
  }

  hash(seed: number, high: number): number {
    let h = seed;
    for (let w = 0; w < this.meta[1]; w++) {
      if (this.live[w] === 0) continue;
      h = Math.imul(h ^ this.live[w], 16777619);
      h = hashWords(h, this.words, 2 * W_STRIDE * w, 2 * W_STRIDE * (w + 1));
      const o = W_STRIDE * w, kind = this.state[o + W_KIND];
      if (kind === WATER_WAVES) {
        const start = 2 * w * MAX_WAVES * WAVE_STRIDE;
        h = hashWords(h, this.waveWords, start, start + 2 * WAVE_STRIDE * this.state[o + W_SURFACE]);
      } else if (kind === WATER_FIELD) {
        h = Math.imul(h ^ this.fieldHashes[this.state[o + W_SURFACE]], 16777619);
      }
    }
    h = hashWords(h, this.wet, 0, high);
    for (let b = 0; b < high; b++) h = Math.imul(h ^ this.slices[b], 16777619);
    return h;
  }

  private fitSurface(w: number, step: Float64Array): void {
    const state = this.state, o = w * W_STRIDE;
    const sampler = this.sampler, at = sampler.at, result = sampler.result, props = this.planeProperties;
    const field = state[o + W_KIND] === WATER_FIELD;
    if (field) sampler.useField(this.fields[state[o + W_SURFACE]], o + W_ORIGIN);
    else sampler.useWaves(w, state[o + W_SURFACE]);
    at[2] = step[2]; at[3] = state[o + W_ORIGIN + 1]; at[4] = state[o + W_CHOP];
    const b = this.bounded.shapeBounds, origin = this.origin;
    const x = origin[0] + 0.5 * (b[0] + b[3]), z = origin[2] + 0.5 * (b[2] + b[5]);
    at[0] = x; at[1] = z; sampler.sample();
    const center = result[SURFACE_Y];
    props[4] += result[SURFACE_VX]; props[5] += result[SURFACE_VY]; props[6] += result[SURFACE_VZ];
    at[0] = origin[0] + b[0]; sampler.sample(); const left = result[SURFACE_Y];
    at[0] = origin[0] + b[3]; sampler.sample(); const right = result[SURFACE_Y];
    at[0] = x; at[1] = origin[2] + b[2]; sampler.sample(); const front = result[SURFACE_Y];
    at[1] = origin[2] + b[5]; sampler.sample(); const back = result[SURFACE_Y];
    const dx = (right - left) / (b[3] - b[0]), dz = (back - front) / (b[5] - b[2]);
    const inv = 1 / Math.sqrt(1 + dx * dx + dz * dz);
    // Average the two Simpson quadratics to fit the equivalent waterplane.
    const height = center + ((left - center) + (right - center) + (front - center) + (back - center)) / 12;
    props[0] = -dx * inv; props[1] = inv; props[2] = -dz * inv;
    props[3] = inv * (height - origin[1] - dx * (x - origin[0]) - dz * (z - origin[2]));
  }

  /** Puts `pose` and `origin` at collider c of body b. */
  private place(b: number, c: number, bodies: BodyStore, colliders: ColliderStore): void {
    const pose = this.pose, co = 3 * c, offset = colliders.comOffset;
    quatRotate(pose, 0, bodies.rot, 4 * b, offset[co], offset[co + 1], offset[co + 2]);
    quatMul(pose, 3, bodies.rot, 4 * b, colliders.localRot, 4 * c);
    this.origin[0] = bodies.pos[3 * b] + pose[0];
    this.origin[1] = bodies.pos[3 * b + 1] + pose[1];
    this.origin[2] = bodies.pos[3 * b + 2] + pose[2];
    this.prepared = false;
  }

  /**
   * What volume w takes of the placed shape, into `sample` with the surface in `planeProperties`; step[2] is the time of
   * the waves. False, writing nothing, when the shape is clear above the surface.
   */
  private displace(w: number, b: number, shape: Shape, step: Float64Array): boolean {
    const state = this.state, o = w * W_STRIDE, origin = this.origin;
    const pose = this.pose, plane = this.plane, sample = this.sample, props = this.planeProperties;
    const nx = state[o + W_NX], ny = state[o + W_NY], nz = state[o + W_NZ];
    const d = state[o + W_D] - (nx * origin[0] + ny * origin[1] + nz * origin[2]);
    if (d <= -shape.boundingRadius) return false;
    props[0] = nx; props[1] = ny; props[2] = nz; props[3] = d;
    props[4] = state[o + W_FLOW]; props[5] = state[o + W_FLOW + 1]; props[6] = state[o + W_FLOW + 2];
    const kind = state[o + W_KIND];
    if (kind !== WATER_PLANE && !this.prepared) {
      this.bounded.prepare(shape, pose);
      this.prepared = true;
    }
    if (kind === WATER_BOX) {
      this.bounded.box(shape, origin, state, o + W_BOUNDS, sample);
      return true;
    }
    if (kind !== WATER_PLANE) this.fitSurface(w, step);
    const slices = this.slices[b], field = kind === WATER_FIELD;
    if (kind !== WATER_PLANE && (slices > 1 || field && !this.bounded.containsFootprint(origin, state, o + W_BOUNDS))) {
      this.bounded.surface(shape, origin, state, field ? o + W_BOUNDS : -1, this.sampler, slices, sample);
      sample[SUB_AREA] /= props[1];
    } else {
      quatRotateInv(plane, 0, pose, 3, props[0], props[1], props[2]);
      plane[3] = props[3];
      submergedPlane(shape, plane, sample);
    }
    return true;
  }

  private stiffenRotation(shape: Shape, normal: Float64Array): void {
    const K = this.angularStiffness, pose = this.pose;
    const nx = normal[0], ny = normal[1], nz = normal[2], pressure = normal[3];
    // Rotation moves an off-centre shape across the surface.
    let px = pose[0], py = pose[1], pz = pose[2];
    let radius2 = shape.boundingRadius * shape.boundingRadius;
    const com = shape.com;
    if (com[0] !== 0 || com[1] !== 0 || com[2] !== 0) {
      quatRotate(this.arm, 0, pose, 3, com[0], com[1], com[2]);
      px += this.arm[0]; py += this.arm[1]; pz += this.arm[2];
      const b = shape.localAabb;
      const dx = Math.max(com[0] - b[0], b[3] - com[0]);
      const dy = Math.max(com[1] - b[1], b[4] - com[1]);
      const dz = Math.max(com[2] - b[2], b[5] - com[2]);
      radius2 = dx * dx + dy * dy + dz * dz;
    }
    const x = py * nz - pz * ny, y = pz * nx - px * nz, z = px * ny - py * nx;
    addOuter(K, x, y, z, pressure);
    if (shape.type === SHAPE_SPHERE) return;
    const scale = pressure * radius2;
    if (shape.type === SHAPE_CYLINDER || shape.type === SHAPE_CAPSULE) {
      quatRotate(this.arm, 0, pose, 3, 0, 1, 0);
      const ax = this.arm[0], ay = this.arm[1], az = this.arm[2];
      const tx = ay * nz - az * ny, ty = az * nx - ax * nz, tz = ax * ny - ay * nx;
      const len2 = tx * tx + ty * ty + tz * tz;
      // When the symmetry axis is tilted, the restoring torque changes only
      // its inclination. At alignment there are two equivalent tilt axes.
      if (len2 > 1e-18) { addOuter(K, tx, ty, tz, scale / len2); return; }
    }
    // Upper bound on the waterplane second moment about either tilt axis.
    K[0] += scale; K[1] += scale; K[2] += scale;
    addOuter(K, nx, ny, nz, -scale);
  }

  /**
   * Before sleeping: a body that only the water holds (no touching contact, no joint, no translation lock) and that is
   * not yet on its float line, or is in moving water, starts its rest anew. Sleep damping would otherwise freeze a slow
   * bob where it is, and stop a body before a slow flow got it going.
   */
  hold(awake: Int32Array, n: number, w: World): void {
    const B = w.bodies, K = w.contacts;
    for (let i = 0; i < n; i++) {
      const b = awake[i];
      if (this.unsettled[b] === 0 || B.type[b] !== BODY_DYNAMIC) continue;
      if (B.jointHead[b] >= 0 || (B.locks[b] & (LOCK_TX | LOCK_TY | LOCK_TZ)) !== 0) continue;
      let e = B.contactHead[b];
      while (e >= 0) {
        const f = K.flags[e >> 1];
        if ((f & KF_TOUCHING) !== 0 && (f & (KF_SENSOR | KF_DISABLED)) === 0) break;
        e = K.edgeNext[e];
      }
      if (e < 0) B.sleepTime[b] = 0;
    }
  }

  /** The volume volume `slot` takes of body b at its pose, m³; `this.total` gets the body's whole volume. */
  private taken(w: World, slot: number, b: number): number {
    const B = w.bodies, C = w.colliders, step = this.queryStep;
    step[2] = w.time;
    let taken = 0, total = 0;
    for (let c = B.colliderHead[b]; c >= 0; c = C.next[c]) {
      const shape = w.shapes[C.shape[c]];
      if (shape.volume === 0 || (C.flags[c] & CF_SENSOR) !== 0) continue;
      total += shape.volume;
      this.place(b, c, B, C);
      if (this.displace(slot, b, shape, step) && this.sample[SUB_VOLUME] > 0) taken += this.sample[SUB_VOLUME];
    }
    this.total = total;
    return taken;
  }

  submergedOf(w: World, slot: number, b: number): number {
    const taken = this.taken(w, slot, b);
    return this.total > 0 ? Math.min(1, taken / this.total) : 0;
  }

  /** Notes what the volume in `slot` takes of each sleeping body, ahead of a change to it. */
  private noteSleepers(w: World, slot: number): void {
    const B = w.bodies;
    for (let b = 0; b < B.high; b++) {
      if (B.live[b] && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE) === 0) this.before[b] = this.taken(w, slot, b);
    }
  }

  setLevel(w: World, slot: number, level: number): void {
    if (!Number.isFinite(level)) fail('physics water: level must be finite');
    const state = this.state, o = slot * W_STRIDE, kind = state[o + W_KIND];
    const at = kind === WATER_PLANE || kind === WATER_BOX ? o + W_D : o + W_ORIGIN + 1;
    if (level === state[at]) return;
    if (kind === WATER_BOX && !(level > state[o + W_BOUNDS + 1])) fail('physics water: a box level must be above its min y');
    let top = level;
    if (kind === WATER_WAVES) top += state[o + W_AMPLITUDE];
    else if (kind === WATER_FIELD) top += this.fields[state[o + W_SURFACE]].maxHeight;
    if (!Number.isFinite(top)) fail('physics water: surface elevation must be finite');
    this.noteSleepers(w, slot);
    state[at] = level;
    state[o + W_D] = top;
    if (kind === WATER_BOX) state[o + W_BOUNDS + 4] = level;
    const B = w.bodies;
    for (let b = 0; b < B.high; b++) {
      if (B.live[b] && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE) === 0 && this.taken(w, slot, b) !== this.before[b]) w.wake(b);
    }
  }

  /** Flow and drag act only on bodies in the fluid: a change wakes the sleeping ones there. */
  private wakeWet(w: World, slot: number): void {
    const B = w.bodies;
    for (let b = 0; b < B.high; b++) {
      if (B.live[b] && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE) === 0 && this.taken(w, slot, b) > 0) w.wake(b);
    }
  }

  setFlow(w: World, slot: number, x: number, y: number, z: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) fail('physics water: flow must be finite');
    const state = this.state, o = slot * W_STRIDE + W_FLOW;
    if (state[o] === x && state[o + 1] === y && state[o + 2] === z) return;
    state[o] = x; state[o + 1] = y; state[o + 2] = z;
    this.wakeWet(w, slot);
  }

  setDrag(w: World, slot: number, linear: number, angular: number): void {
    nonnegative(linear, 'linearDrag');
    nonnegative(angular, 'angularDrag');
    const state = this.state, o = slot * W_STRIDE;
    if (state[o + W_LINEAR] === linear && state[o + W_ANGULAR] === angular) return;
    state[o + W_LINEAR] = linear; state[o + W_ANGULAR] = angular;
    this.wakeWet(w, slot);
  }

  query(slot: number, point: ArrayLike<number>, time: number, out: WaterSample): WaterSample {
    assertFiniteArray(point, 3, 'physics water sample point');
    const state = this.state, o = slot * W_STRIDE, kind = state[o + W_KIND];
    const x = point[0], y = point[1], z = point[2];
    const normal = out.normal, flow = out.flow;
    normal[0] = state[o + W_NX]; normal[1] = state[o + W_NY]; normal[2] = state[o + W_NZ];
    flow[0] = state[o + W_FLOW]; flow[1] = state[o + W_FLOW + 1]; flow[2] = state[o + W_FLOW + 2];
    const b = o + W_BOUNDS;
    if (kind === WATER_PLANE) {
      out.depth = state[o + W_D] - (normal[0] * x + normal[1] * y + normal[2] * z);
      out.inside = out.depth >= 0;
    } else if ((kind === WATER_BOX || kind === WATER_FIELD)
      && !(x >= state[b] && x <= state[b + 3] && z >= state[b + 2] && z <= state[b + 5])) {
      out.depth = 0;
      out.inside = false;
    } else if (kind === WATER_BOX) {
      out.depth = state[o + W_D] - y;
      out.inside = out.depth >= 0 && y >= state[b + 1];
    } else {
      const sampler = this.sampler, at = sampler.at, result = sampler.result;
      let x0 = x - SLOPE_STEP, x1 = x + SLOPE_STEP, z0 = z - SLOPE_STEP, z1 = z + SLOPE_STEP;
      if (kind === WATER_FIELD) {
        sampler.useField(this.fields[state[o + W_SURFACE]], o + W_ORIGIN);
        // One-sided at the edge of the grid.
        x0 = Math.max(x0, state[b]); x1 = Math.min(x1, state[b + 3]);
        z0 = Math.max(z0, state[b + 2]); z1 = Math.min(z1, state[b + 5]);
      } else sampler.useWaves(slot, state[o + W_SURFACE]);
      at[2] = time; at[3] = state[o + W_ORIGIN + 1]; at[4] = state[o + W_CHOP];
      at[0] = x0; at[1] = z; sampler.sample(); const left = result[SURFACE_Y];
      at[0] = x1; sampler.sample(); const dx = (result[SURFACE_Y] - left) / (x1 - x0);
      at[0] = x; at[1] = z0; sampler.sample(); const front = result[SURFACE_Y];
      at[1] = z1; sampler.sample(); const dz = (result[SURFACE_Y] - front) / (z1 - z0);
      at[1] = z; sampler.sample();
      out.depth = result[SURFACE_Y] - y;
      out.inside = out.depth >= 0;
      flow[0] += result[SURFACE_VX]; flow[1] += result[SURFACE_VY]; flow[2] += result[SURFACE_VZ];
      const inv = 1 / Math.sqrt(1 + dx * dx + dz * dz);
      normal[0] = -dx * inv; normal[1] = inv; normal[2] = -dz * inv;
    }
    return out;
  }

  /** Applies a substep of water forces to the already-integrated velocities. */
  integrate(
    b: number, bodies: BodyStore, colliders: ColliderStore, shapes: readonly Shape[],
    gravity: Float64Array, step: Float64Array, velocity: Float64Array, events: EventQueue,
  ): void {
    const state = this.state, p = 3 * b;
    const pose = this.pose, plane = this.plane, sample = this.sample, chosen = this.chosen;
    const props = this.planeProperties, chosenProps = this.chosenProperties;
    const gx = -gravity[0], gy = -gravity[1], gz = -gravity[2], im = bodies.invMassVec;
    const angularStiffness = this.angularStiffness;
    angularStiffness.fill(0);
    this.unsettled[b] = 0;
    let flowing = false;
    const high = this.meta[1];
    let mask = 0, volume = 0, displaced = 0;
    let mx = 0, my = 0, mz = 0, kx = 0, ky = 0, kz = 0, surfaceSpeed = 0;
    let linear = 0, angular = 0, fx = 0, fy = 0, fz = 0;
    for (let c = bodies.colliderHead[b]; c >= 0; c = colliders.next[c]) {
      const shape = shapes[colliders.shape[c]];
      if (shape.volume === 0 || (colliders.flags[c] & CF_SENSOR) !== 0) continue;
      volume += shape.volume;
      this.place(b, c, bodies, colliders);
      let selected = -1;
      chosen[SUB_VOLUME] = 0;
      for (let w = 0; w < high; w++) {
        if (this.live[w] === 0 || !this.displace(w, b, shape, step) || sample[SUB_VOLUME] <= 0) continue;
        mask |= 1 << w;
        // A shape displaces fluid once in overlapping waters. The wider
        // immersion wins and equal volumes keep the lower slot.
        if (sample[SUB_VOLUME] > chosen[SUB_VOLUME]) { selected = w * W_STRIDE; chosen.set(sample); chosenProps.set(props); }
      }
      if (selected < 0) continue;
      const wet = chosen[SUB_VOLUME], density = state[selected + W_DENSITY];
      const mass = wet * density, area = chosen[SUB_AREA] * density;
      quatRotate(this.arm, 0, pose, 3, chosen[SUB_X], chosen[SUB_Y], chosen[SUB_Z]);
      displaced += mass;
      mx += (pose[0] + this.arm[0]) * mass;
      my += (pose[1] + this.arm[1]) * mass;
      mz += (pose[2] + this.arm[2]) * mass;
      const nx = chosenProps[0], ny = chosenProps[1], nz = chosenProps[2];
      const sx = chosenProps[4], sy = chosenProps[5], sz = chosenProps[6];
      kx += area * nx; ky += area * ny; kz += area * nz;
      surfaceSpeed += area * (nx * sx + ny * sy + nz * sz);
      const pressure = area * (gx * nx + gy * ny + gz * nz);
      if (pressure > 0) {
        plane[0] = nx; plane[1] = ny; plane[2] = nz; plane[3] = pressure;
        this.stiffenRotation(shape, plane);
      }
      const drag = wet * state[selected + W_LINEAR];
      if (drag > 0 && (state[selected + W_FLOW] !== 0 || state[selected + W_FLOW + 1] !== 0 || state[selected + W_FLOW + 2] !== 0)) flowing = true;
      linear += drag; angular += wet * state[selected + W_ANGULAR];
      fx += drag * sx; fy += drag * sy; fz += drag * sz;
    }
    if (this.wet[b] !== (mask >>> 0)) this.setWet(b, bodies.handle[b], mask, events);
    if (mask === 0) return;
    // Moving water carries a body, however slowly. In still water it is at rest once buoyancy equals weight: off that by
    // more than HOLD of surface travel, it is still on its way.
    const gs = bodies.gravityScale[b], over = displaced - gs * bodies.mass[b];
    const waterplane = Math.sqrt(kx * kx + ky * ky + kz * kz);
    if (flowing || gs > 0 && waterplane > 0 && (gx !== 0 || gy !== 0 || gz !== 0) && Math.abs(over) > HOLD * waterplane) this.unsettled[b] = 1;

    const h = step[0], dt = h / volume;
    const ax = gx * im[p], ay = gy * im[p + 1], az = gz * im[p + 2];
    const damp = 1 / (1 + dt * linear);
    let vx = im[p] === 0 ? 0 : (velocity[0] + h * displaced * ax + dt * fx) * damp;
    let vy = im[p + 1] === 0 ? 0 : (velocity[1] + h * displaced * ay + dt * fy) * damp;
    let vz = im[p + 2] === 0 ? 0 : (velocity[2] + h * displaced * az + dt * fz) * damp;
    // Implicit heave: dV/dp is the negative waterplane area along its normal.
    // Solve the rank-one change in buoyant force when advancing by h·v.
    const stiffness = kx * ax + ky * ay + kz * az;
    if (stiffness > 0) {
      const rate = h * h * damp;
      const correction = rate * (kx * vx + ky * vy + kz * vz - surfaceSpeed) / (1 + rate * stiffness);
      vx -= ax * correction; vy -= ay * correction; vz -= az * correction;
    }
    velocity[0] = vx; velocity[1] = vy; velocity[2] = vz;

    const torqueX = my * gz - mz * gy, torqueY = mz * gx - mx * gz, torqueZ = mx * gy - my * gx;
    const i = 6 * b, inertia = bodies.invInertiaWorld;
    const spin = 1 / (1 + dt * angular);
    velocity[3] = (velocity[3] + h * (inertia[i] * torqueX + inertia[i + 3] * torqueY + inertia[i + 4] * torqueZ)) * spin;
    velocity[4] = (velocity[4] + h * (inertia[i + 3] * torqueX + inertia[i + 1] * torqueY + inertia[i + 5] * torqueZ)) * spin;
    velocity[5] = (velocity[5] + h * (inertia[i + 4] * torqueX + inertia[i + 5] * torqueY + inertia[i + 2] * torqueZ)) * spin;
    if (angularStiffness[0] + angularStiffness[1] + angularStiffness[2] > 0) {
      this.rotationStep[0] = h; this.rotationStep[1] = spin;
      implicitRotation(angularStiffness, inertia, i, this.rotationStep, velocity);
    }
  }
}

// ---- the public volume ---------------------------------------------------------

/**
 * Makes the world's water store now, empty: for a world that will restore a snapshot with water taken elsewhere, or a
 * game that does not want the allocation in the middle of play. createWaterVolume makes it when it is missing. Raises
 * `world.snapshotSize` by the store's bytes.
 */
export function prepareWater(world: World): void { waterStore(world); }

function waterStore(w: World): WaterStore {
  return w.waters ?? w._setWaters(new WaterStore(w.config.maxWaters, w.config.maxBodies, w.bodies.slices));
}

/**
 * Adds a fluid volume to `world` and wakes the sleeping bodies, which may need to float. The first volume of a world
 * makes its water store, so `world.snapshotSize` grows by the store's bytes.
 */
export function createWaterVolume(world: World, def: WaterDef): WaterVolume {
  const W = waterStore(world), handle = W.create(def), slot = handle & W.slotMask;
  const o = new WaterVolume(world, W, handle, slot);
  W._objs[slot] = o;
  wakeForWater(world);
  return o;
}

function wakeForWater(w: World): void {
  const B = w.bodies;
  for (let b = 0; b < B.high; b++) if (B.live[b] && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE) === 0) w.wake(b);
}

/**
 * A fluid volume from createWaterVolume. It lives until remove(); an object never reaches a volume made later in its
 * slot, and restore gives back the object the game held.
 */
export class WaterVolume {
  /** @internal */
  readonly world: World;
  /** The volume's handle, as in water enter and exit events. */
  readonly id: number;
  /** @internal */
  readonly slot: number;
  /** @internal */
  readonly _W: WaterStore;

  /** @internal */
  constructor(world: World, W: WaterStore, id: number, slot: number) { this.world = world; this._W = W; this.id = id; this.slot = slot; }

  /** True while this object's volume lives. */
  get alive(): boolean { const W = this._W; return W._objs[this.slot] === this && W.live[this.slot] === this.id; }

  /**
   * Moves the surface to `level`, m: the offset along the normal of a plane, the surface height of a box (above its
   * min y), the mean height of waves, the world height of a heightfield's height 0. Wakes the sleeping bodies whose
   * displaced volume changes. It costs one look at each sleeping body; a removed volume does nothing.
   */
  setLevel(level: number): void { if (this.alive) this._W.setLevel(this.world, this.slot, level); }

  /** Sets the flow velocity, m/s, and wakes the sleeping bodies in the volume. A removed volume does nothing. */
  setFlow(x: number, y: number, z: number): void { if (this.alive) this._W.setFlow(this.world, this.slot, x, y, z); }

  /**
   * Sets the linear and angular drag rates, 1/s, 0 or more, and wakes the sleeping bodies in the volume. A removed
   * volume does nothing.
   */
  setDrag(linear: number, angular: number): void { if (this.alive) this._W.setDrag(this.world, this.slot, linear, angular); }

  /**
   * Where the world point is against this volume's surface, now. Pass `out` back in to query without allocating. A
   * removed volume answers not inside, depth 0.
   */
  sample(point: ArrayLike<number>, out: WaterSample = { inside: false, depth: 0, normal: new Float64Array(3), flow: new Float64Array(3) }): WaterSample {
    if (this.alive) return this._W.query(this.slot, point, this.world.time, out);
    out.inside = false; out.depth = 0; out.normal.fill(0); out.flow.fill(0);
    return out;
  }

  /**
   * The share, 0 to 1, of the body's solid volume that this volume holds at the body's pose, whether or not another
   * volume holds more of it. 0 for a removed volume or body and for a body of another world.
   */
  submergedOf(body: Body): number {
    return this.alive && body.alive && body.world === this.world ? this._W.submergedOf(this.world, this.slot, body.slot) : 0;
  }

  /**
   * Removes the volume: the bodies in it get water exit events, and the sleeping ones wake to settle again. False when
   * it was already gone.
   */
  remove(): boolean {
    if (!this.alive) return false;
    const w = this.world;
    this._W.remove(this.slot, w.bodies, w.events);
    wakeForWater(w);
    return true;
  }
}

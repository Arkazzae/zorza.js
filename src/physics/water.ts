// Hydrostatic forces from displaced volume and hydrodynamic drag. Registered
// arrays hold the water handles, properties and immersion flags for rollback.

import { assertFiniteArray, fail } from '../core/assert.ts';
import { handleSplit, nextGeneration } from '../core/handle.ts';
import { BoundedSubmersion } from './bounded-submersion.ts';
import { EVENT_WATER_ENTER, EVENT_WATER_EXIT, type EventQueue } from './events.ts';
import { heightfield, type HeightfieldData } from './heightfield.ts';
import { quatMul, quatRotate, quatRotateInv } from './math.ts';
import { SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_SPHERE, type Shape } from './shapes.ts';
import { hashWords, type StateRegistry } from './state.ts';
import { CF_SENSOR, type BodyStore, type ColliderStore } from './store.ts';
import { SUB_AREA, SUB_VOLUME, SUB_X, SUB_Y, SUB_Z, SUBMERGED_SIZE, submergedPlane } from './submerged.ts';
import {
  compileWaves, MAX_WAVES, SURFACE_VX, SURFACE_VY, SURFACE_VZ, SURFACE_Y, SurfaceSampler, WAVE_STRIDE, type GerstnerWave,
} from './water-surface.ts';

export interface WaterProperties {
  /** Fluid density in kg/m³. Defaults to 1000. */
  density?: number;
  /** Linear and angular damping rates for a fully submerged body, in s⁻¹. Defaults to 1. */
  linearDrag?: number;
  angularDrag?: number;
  /** Flow velocity in world space, m/s. Defaults to zero. */
  velocity?: ArrayLike<number>;
}

export interface PlaneWaterDef extends WaterProperties {
  kind: 'plane';
  /** Normal pointing out of the fluid, default (0, 1, 0). */
  normal?: ArrayLike<number>;
  /** Plane offset in metres along the unit normal, default 0. */
  offset?: number;
}

export interface BoxWaterDef extends WaterProperties {
  kind: 'box';
  /** Axis-aligned world bounds. The upper Y face is the water surface. */
  min: ArrayLike<number>;
  max: ArrayLike<number>;
}

export interface WavesWaterDef extends WaterProperties {
  kind: 'waves';
  /** Mean surface elevation in world space. Defaults to zero. */
  height?: number;
  waves: readonly GerstnerWave[];
}

export interface HeightfieldWaterDef extends WaterProperties {
  kind: 'heightfield';
  field: HeightfieldData;
  /** Grid's (0, 0) corner and height origin in world space. */
  origin?: ArrayLike<number>;
}

export type WaterDef = PlaneWaterDef | BoxWaterDef | WavesWaterDef | HeightfieldWaterDef;

const W_STRIDE = 23;
const W_NX = 0, W_NY = 1, W_NZ = 2, W_D = 3, W_DENSITY = 4;
const W_LINEAR = 5, W_ANGULAR = 6, W_FLOW = 7;
const W_KIND = 10, W_BOUNDS = 11;
const W_SURFACE = 17, W_AMPLITUDE = 18, W_CHOP = 19, W_ORIGIN = 20;
const WATER_PLANE = 1, WATER_BOX = 2, WATER_WAVES = 3, WATER_FIELD = 4;

export const MAX_WATERS = 32;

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
  private readonly live: Int32Array;
  private readonly generation: Int32Array;
  private readonly state: Float64Array;
  private readonly words: Uint32Array;
  private readonly meta: Int32Array;
  private readonly wet: Uint32Array;
  private readonly slices: Uint8Array;
  private readonly waveData: Float64Array;
  private readonly waveWords: Uint32Array;
  // Like collision shapes, field samples are immutable definitions indexed by snapshots.
  private readonly fields: HeightfieldData[] = [];
  private readonly fieldIds = new WeakMap<HeightfieldData, number>();
  private readonly fieldHashes: number[] = [];
  private readonly sampler: SurfaceSampler;
  private readonly slotBits: number;
  private readonly slotMask: number;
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

  constructor(registry: StateRegistry, capacity: number, bodies: number) {
    if (!Number.isInteger(capacity) || capacity < 0 || capacity > MAX_WATERS) {
      fail(`physics: maxWaters must be an integer from 0 to ${MAX_WATERS}`);
    }
    const split = handleSplit(Math.max(1, capacity - 1));
    this.slotBits = split.slotBits;
    this.slotMask = (1 << split.slotBits) - 1;
    this.generationLimit = split.genLimit;
    this.live = registry.i32(capacity);
    this.generation = registry.i32(capacity, 1);
    this.state = registry.f64(W_STRIDE * capacity);
    this.words = new Uint32Array(this.state.buffer);
    this.meta = registry.i32(3);
    this.wet = registry.u32(capacity ? bodies : 0);
    this.slices = registry.u8(capacity ? bodies : 0);
    this.waveData = registry.f64(capacity * MAX_WAVES * WAVE_STRIDE);
    this.waveWords = new Uint32Array(this.waveData.buffer);
    this.sampler = new SurfaceSampler(this.state, this.waveData);
  }

  get count(): number { return this.meta[0]; }
  get timeVarying(): boolean { return this.meta[2] > 0; }

  setSlices(slot: number, slices: number): void { this.slices[slot] = slices; }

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
    const field = heightfield(data.cols, data.rows, data.heights, data.cellX, data.cellZ).heightfield!;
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

  private slotOf(handle: number): number {
    if (!Number.isInteger(handle) || handle <= 0) return -1;
    const slot = handle & this.slotMask;
    return this.live[slot] === handle ? slot : -1;
  }

  has(handle: number): boolean { return this.slotOf(handle) >= 0; }

  remove(handle: number, bodies: BodyStore, events: EventQueue): boolean {
    const slot = this.slotOf(handle);
    if (slot < 0) return false;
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
    return true;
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

  /** Applies a substep of water forces to the already-integrated velocities. */
  integrate(
    b: number, bodies: BodyStore, colliders: ColliderStore, shapes: readonly Shape[],
    gravity: Float64Array, step: Float64Array, velocity: Float64Array, events: EventQueue,
  ): void {
    const state = this.state, p = 3 * b, bo = 4 * b;
    const bx = bodies.pos[p], by = bodies.pos[p + 1], bz = bodies.pos[p + 2];
    const pose = this.pose, plane = this.plane, sample = this.sample, chosen = this.chosen;
    const props = this.planeProperties, chosenProps = this.chosenProperties;
    const gx = -gravity[0], gy = -gravity[1], gz = -gravity[2], im = bodies.invMassVec;
    const angularStiffness = this.angularStiffness;
    angularStiffness.fill(0);
    const high = this.meta[1];
    let mask = 0, volume = 0, displaced = 0;
    let mx = 0, my = 0, mz = 0, kx = 0, ky = 0, kz = 0, surfaceSpeed = 0;
    let linear = 0, angular = 0, fx = 0, fy = 0, fz = 0;
    for (let c = bodies.colliderHead[b]; c >= 0; c = colliders.next[c]) {
      const shape = shapes[colliders.shape[c]];
      if (shape.volume === 0 || (colliders.flags[c] & CF_SENSOR) !== 0) continue;
      volume += shape.volume;
      const co = 3 * c, offset = colliders.comOffset;
      quatRotate(pose, 0, bodies.rot, bo, offset[co], offset[co + 1], offset[co + 2]);
      quatMul(pose, 3, bodies.rot, bo, colliders.localRot, 4 * c);
      const px = bx + pose[0], py = by + pose[1], pz = bz + pose[2];
      let bounded = false;
      let selected = -1;
      chosen[SUB_VOLUME] = 0;
      for (let w = 0; w < high; w++) {
        if (this.live[w] === 0) continue;
        const o = w * W_STRIDE;
        const nx = state[o + W_NX], ny = state[o + W_NY], nz = state[o + W_NZ];
        const d = state[o + W_D] - (nx * px + ny * py + nz * pz);
        if (d <= -shape.boundingRadius) continue;
        props[0] = nx; props[1] = ny; props[2] = nz; props[3] = d;
        props[4] = state[o + W_FLOW]; props[5] = state[o + W_FLOW + 1]; props[6] = state[o + W_FLOW + 2];
        const kind = state[o + W_KIND];
        if (kind !== WATER_PLANE) {
          if (!bounded) {
            this.origin[0] = px; this.origin[1] = py; this.origin[2] = pz;
            this.bounded.prepare(shape, pose);
            bounded = true;
          }
        }
        if (kind === WATER_BOX) {
          this.bounded.box(shape, this.origin, state, o + W_BOUNDS, sample);
        } else {
          if (kind !== WATER_PLANE) this.fitSurface(w, step);
          const slices = this.slices[b], field = kind === WATER_FIELD;
          if (kind !== WATER_PLANE && (slices > 1 || field && !this.bounded.containsFootprint(this.origin, state, o + W_BOUNDS))) {
            this.bounded.surface(shape, this.origin, state, field ? o + W_BOUNDS : -1, this.sampler, slices, sample);
            sample[SUB_AREA] /= props[1];
          } else {
            quatRotateInv(plane, 0, pose, 3, props[0], props[1], props[2]);
            plane[3] = props[3];
            submergedPlane(shape, plane, sample);
          }
        }
        if (sample[SUB_VOLUME] <= 0) continue;
        mask |= 1 << w;
        // A shape displaces fluid once in overlapping waters. The wider
        // immersion wins and equal volumes keep the lower slot.
        if (sample[SUB_VOLUME] > chosen[SUB_VOLUME]) { selected = o; chosen.set(sample); chosenProps.set(props); }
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
      linear += drag; angular += wet * state[selected + W_ANGULAR];
      fx += drag * sx; fy += drag * sy; fz += drag * sz;
    }
    if (this.wet[b] !== (mask >>> 0)) this.setWet(b, bodies.handle[b], mask, events);
    if (mask === 0) return;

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

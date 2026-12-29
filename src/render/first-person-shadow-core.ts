// What a first-person layer's own shadows decide on the CPU, the same on both backends: which lights get a map, how
// strong each map is this frame, and the views the maps are drawn with. No GPU object and no shader text.
//
// A map holds only the layer's casters, so a view is fitted to them: a few millimetres a texel instead of a lamp's
// whole range. The layer's frame block then carries these views in the fields the forward shaders already read
// (frame.shadowMatrices and its neighbours), and the layer's own copy of the light records points at them (info.z).

import { fail } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { TRANSFORM_FLOATS } from './instance-layout.ts';
import { LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_SPOT, L_COLOR, L_DIR, L_INFO, L_POS, type LightList } from './lights.ts';
import { F_CASCADE_INFO, F_CASCADE_SPLITS, F_SHADOW_ATLAS, F_SHADOW_MATRICES, F_SHADOW_PARAMS, F_SHADOW_RECTS } from './material-layout.ts';
import { atlasTransform, lightRotation, orthoReverseZ, spotShadowMatrix } from './shadow-math.ts';

/** The most lamp maps a layer may ask for. */
export const MAX_LAYER_LAMPS = 4;
/** Maps of a layer at most: the sun's and the lamps'. */
export const MAX_LAYER_MAPS = 1 + MAX_LAYER_LAMPS;
/** Texels of each map's border that no caster is drawn into, so what falls outside a map reads lit. */
export const MAP_BORDER = 2;

/** Offsets of the receivers, in texels: along the normal and towards the light (shadow-sample.wgsl.ts offsetLookup). */
const NORMAL_BIAS = 1, DEPTH_BIAS = 0.5;
/** The widest a lamp's view opens: half of 120°. */
const MAX_HALF_ANGLE = Math.PI / 3;
/** A lamp the engine chose keeps its map until another is this much brighter at the eye. */
const KEEP = 1.3;

/** What the choice reads of a named light: src/scene's Light, which src/render does not import. */
export interface NamedLight {
  readonly _list: LightList;
  readonly alive: boolean;
  readonly index: number;
}

export interface LayerShadowSettings {
  readonly size: number;
  readonly reach: number;
  readonly lights: number;
  readonly fade: number;
}

/** `shadows` of createFirstPersonLayer as given, checked and with its defaults. */
export function shadowSettings(options: unknown): LayerShadowSettings {
  const keys = ['size', 'reach', 'lights', 'fade'];
  if (typeof options !== 'object' || options === null || Object.keys(options).some((k) => !keys.includes(k))) {
    fail('createFirstPersonLayer: shadows is { size?, reach?, lights?, fade? }');
  }
  const { size = 512, reach = 0.75, lights = 2, fade = 0.25 } = options as Partial<LayerShadowSettings>;
  if (!(Number.isInteger(size) && size >= 64 && size <= 4096)) fail(`createFirstPersonLayer: shadows.size must be a whole number from 64 to 4096, not ${String(size)}`);
  if (!(reach > 0 && reach < Infinity)) fail(`createFirstPersonLayer: shadows.reach must be positive and finite, not ${String(reach)}`);
  if (!(Number.isInteger(lights) && lights >= 0 && lights <= MAX_LAYER_LAMPS)) fail(`createFirstPersonLayer: shadows.lights must be a whole number from 0 to ${MAX_LAYER_LAMPS}, not ${String(lights)}`);
  if (!(fade >= 0 && fade < Infinity)) fail(`createFirstPersonLayer: shadows.fade must be 0 or more seconds, not ${String(fade)}`);
  return { size, reach, lights, fade };
}

/** One lamp map: the light it is for (−1 for none) and how strong its shadow is, 0 to 1. */
export interface LampMap {
  light: number;
  strength: number;
}

export class LayerShadowState {
  readonly settings: LayerShadowSettings;
  /** The game's named lights, read each frame; null for the engine's own choice. */
  named: readonly (NamedLight | null)[] | null = null;
  /** The place the world's shadow is read at; null for the eye. */
  point: ArrayLike<number> | null = null;
  readonly lamps: LampMap[];
  /** The sun's light index this frame, or −1. */
  sun = -1;
  /** Per light: it gave light in the last frame, and it was pushed out of its map by one that could not wait. */
  private lit = new Uint8Array(0);
  private back = new Uint8Array(0);
  private readonly wanted: Int32Array;
  /** The score last computed and the best or least of a search: V8 boxes a number that a call returns. */
  private readonly scores = new Float64Array(2);
  private wantedCount = 0;
  private time = -1;
  private cuts = -1;

  constructor(settings: LayerShadowSettings) {
    this.settings = settings;
    this.lamps = Array.from({ length: settings.lights }, () => ({ light: -1, strength: 0 }));
    this.wanted = new Int32Array(settings.lights);
  }

  /**
   * The maps of this frame. `layers` are the light layers' intensities, `eye` the camera's position, `time` seconds and
   * `cuts` the number of camera cuts so far. A light that gave none in the last frame gets its map at full strength at
   * once, since nothing of it can pop; one that was lit fades in and out over `settings.fade`. Allocates only when the
   * scene's light capacity grows.
   */
  choose(lights: LightList, layers: ArrayLike<number>, eye: ArrayLike<number>, time: number, cuts: number): void {
    if (this.lit.length < lights.capacity) {
      this.lit = new Uint8Array(lights.capacity);
      this.back = new Uint8Array(lights.capacity);
    }
    const lit = this.lit, back = this.back, f = lights.f32, u = lights.u32;
    const cut = cuts !== this.cuts;
    const fade = this.settings.fade;
    const step = this.time < 0 || cut || fade === 0 ? 1 : Math.max(0, time - this.time) / fade;
    this.time = time;
    this.cuts = cuts;
    this.sun = -1;
    for (let k = 0; k < lights.directionalCount && this.sun < 0; k++) {
      const i = lights.directional[k];
      if (lights.wantsShadow[i] !== 0 && emits(f, u, layers, i)) this.sun = i;
    }
    if (this.named !== null) this.takeNamed(lights, layers);
    else this.rank(lights, layers, eye);
    // A map whose light went out has nothing left to fade.
    for (const map of this.lamps) {
      if (map.light >= 0 && !holds(lights, layers, map.light)) map.light = -1;
    }
    for (let w = 0; w < this.wantedCount; w++) {
      const i = this.wanted[w];
      if (this.mapOf(i) !== null) continue;
      const sudden = lit[i] === 0 || cut;
      let map = this.mapOf(-1);
      if (map === null) {
        if (!sudden) continue;
        map = this.lastUnwanted(lights, layers, eye);
        if (map === null) continue;
        back[map.light] = 1;
      }
      map.light = i;
      map.strength = sudden || back[i] === 1 ? 1 : 0;
      back[i] = 0;
    }
    for (const map of this.lamps) {
      if (map.light < 0) continue;
      if (this.isWanted(map.light)) map.strength = Math.min(1, map.strength + step);
      // Frame times add up with a rounding error: what is left of a fade after its frames is nothing.
      else if ((map.strength -= step) <= 1e-6) map.light = -1;
    }
    for (let i = 0; i < lights.capacity; i++) lit[i] = i < lights.count && emits(f, u, layers, i) ? 1 : 0;
  }

  private takeNamed(lights: LightList, layers: ArrayLike<number>): void {
    const named = this.named!;
    this.wantedCount = 0;
    for (let k = 0; k < named.length && this.wantedCount < this.lamps.length; k++) {
      const light = named[k];
      if (light === null || light._list !== lights || !light.alive) continue;
      const i = light.index;
      if (holds(lights, layers, i) && !this.isWanted(i)) this.wanted[this.wantedCount++] = i;
    }
  }

  /** The engine's choice: the brightest at the eye of the lamps that ask for shadows, with the holders favoured. */
  private rank(lights: LightList, layers: ArrayLike<number>, eye: ArrayLike<number>): void {
    this.wantedCount = 0;
    while (this.wantedCount < this.lamps.length) {
      const scores = this.scores;
      let best = -1;
      scores[1] = 0;
      for (let i = 0; i < lights.count; i++) {
        if (lights.wantsShadow[i] === 0 || !holds(lights, layers, i) || this.isWanted(i)) continue;
        this.score(lights, layers, eye, i);
        if (scores[0] > scores[1]) { scores[1] = scores[0]; best = i; }
      }
      if (best < 0) return;
      this.wanted[this.wantedCount++] = best;
    }
  }

  /** Into scores[0]. */
  private score(lights: LightList, layers: ArrayLike<number>, eye: ArrayLike<number>, i: number): void {
    const f = lights.f32, o = i * LIGHT_FLOATS, range = f[o + L_POS + 3];
    const x = eye[0] - f[o + L_POS], y = eye[1] - f[o + L_POS + 1], z = eye[2] - f[o + L_POS + 2];
    const d2 = x * x + y * y + z * z, r = d2 / (range * range);
    const window = Math.max(0, 1 - r * r);
    let spot = 1;
    if (lights.kind[i] === LIGHT_SPOT) {
      const cos = (x * f[o + L_DIR] + y * f[o + L_DIR + 1] + z * f[o + L_DIR + 2]) / Math.sqrt(Math.max(d2, 1e-8));
      spot = Math.min(1, Math.max(0, cos * f[o + L_DIR + 3] + f[o + L_COLOR + 3]));
    }
    const colour = 0.2126 * f[o + L_COLOR] + 0.7152 * f[o + L_COLOR + 1] + 0.0722 * f[o + L_COLOR + 2];
    const s = colour * layers[lights.u32[o + L_INFO + 1]] * window * window * spot * spot / Math.max(d2, 0.01);
    this.scores[0] = this.mapOf(i) === null ? s : s * KEEP;
  }

  private mapOf(light: number): LampMap | null {
    for (let k = 0; k < this.lamps.length; k++) if (this.lamps[k].light === light) return this.lamps[k];
    return null;
  }

  private isWanted(light: number): boolean {
    for (let w = 0; w < this.wantedCount; w++) if (this.wanted[w] === light) return true;
    return false;
  }

  /** Of the maps whose light is not wanted, the one to give up: the one that shows least at the moment. */
  private lastUnwanted(lights: LightList, layers: ArrayLike<number>, eye: ArrayLike<number>): LampMap | null {
    const scores = this.scores;
    let last: LampMap | null = null;
    scores[1] = Infinity;
    for (let k = 0; k < this.lamps.length; k++) {
      const map = this.lamps[k];
      if (this.isWanted(map.light)) continue;
      this.score(lights, layers, eye, map.light);
      scores[0] *= map.strength;
      if (scores[0] < scores[1]) { scores[1] = scores[0]; last = map; }
    }
    return last;
  }
}

/** Whether light i sends out light in this frame: visible, with an intensity, on a light layer that is on. */
function emits(f: Float32Array, u: Uint32Array, layers: ArrayLike<number>, i: number): boolean {
  const o = i * LIGHT_FLOATS;
  return (f[o + L_COLOR] + f[o + L_COLOR + 1] + f[o + L_COLOR + 2]) * layers[u[o + L_INFO + 1]] > 0;
}

/** Whether light i can hold a lamp map now. */
function holds(lights: LightList, layers: ArrayLike<number>, i: number): boolean {
  return i < lights.count && lights.kind[i] !== LIGHT_DIRECTIONAL && emits(lights.f32, lights.u32, layers, i);
}

/**
 * The bounds (min x, y, z, max x, y, z) of the casters within `reach` of the eye: of the first `count` items of the
 * layer's order, its solids, those whose sphere comes that near. Returns whether there is any.
 */
export function casterBounds(box: Float32Array, set: DynamicSet, order: Uint32Array, count: number, eye: ArrayLike<number>, reach: number): boolean {
  const inst = set.itemInstance, tr = set.transforms, radius = set.cullRadius;
  box[0] = box[1] = box[2] = Infinity;
  box[3] = box[4] = box[5] = -Infinity;
  for (let n = 0; n < count; n++) {
    const h = inst[order[n]], o = h * TRANSFORM_FLOATS, r = radius[h] * tr[o + 3];
    const x = tr[o] - eye[0], y = tr[o + 1] - eye[1], z = tr[o + 2] - eye[2];
    if (Math.sqrt(x * x + y * y + z * z) - r > reach) continue;
    for (let a = 0; a < 3; a++) {
      box[a] = Math.min(box[a], tr[o + a] - r);
      box[3 + a] = Math.max(box[3 + a], tr[o + a] + r);
    }
  }
  return box[0] <= box[3];
}

const corner = new Float32Array(3);
/** Corner c (0 to 7) of `box`, in `corner`. */
function cornerOf(box: Float32Array, c: number): Float32Array {
  corner[0] = box[c & 1 ? 3 : 0];
  corner[1] = box[c & 2 ? 4 : 1];
  corner[2] = box[c & 4 ? 5 : 2];
  return corner;
}

const rotation = new Float32Array(16), ortho = new Float32Array(16);
/** Metres the sun's depth range reaches past the layer's bounds. */
const DEPTH_MARGIN = 0.1;
/** The sun map's half side is a multiple of this, so that it does not change with every move of a hand. */
const SIDE_STEP = 0.05;

/**
 * The sun's view into `vp`: orthographic along the direction at from[o], round the casters' box, its centre on a whole
 * texel, its depth holding `all` (the whole layer). Writes the world size of one texel to texel[map].
 */
export function fitSun(texels: Float32Array, map: number, vp: Float32Array, from: Float32Array, o: number, casters: Float32Array, all: Float32Array, size: number): void {
  const r = lightRotation(rotation, from[o], from[o + 1], from[o + 2]);
  const sx = casters[3] - casters[0], sy = casters[4] - casters[1], sz = casters[5] - casters[2];
  const radius = Math.max(1, Math.ceil(Math.sqrt(sx * sx + sy * sy + sz * sz) * 0.5 / SIDE_STEP)) * SIDE_STEP;
  const half = radius * size / (size - 2 * MAP_BORDER - 2), texel = 2 * half / size;
  const mx = (casters[0] + casters[3]) * 0.5, my = (casters[1] + casters[4]) * 0.5, mz = (casters[2] + casters[5]) * 0.5;
  const x = Math.floor((r[0] * mx + r[4] * my + r[8] * mz) / texel) * texel;
  const y = Math.floor((r[1] * mx + r[5] * my + r[9] * mz) / texel) * texel;
  let low = Infinity, high = -Infinity;
  for (let c = 0; c < 8; c++) {
    const p = cornerOf(all, c), z = r[2] * p[0] + r[6] * p[1] + r[10] * p[2];
    low = Math.min(low, z);
    high = Math.max(high, z);
  }
  orthoReverseZ(ortho, x - half, x + half, y - half, y + half, -high - DEPTH_MARGIN, -low + DEPTH_MARGIN);
  mat4.mul(vp, ortho, r);
  texels[map] = texel;
}

/**
 * A lamp's view into `vp`: from the position at from[o] towards the casters, opened to hold their box, at most 120°.
 * Writes to texel[map] the world size of one texel a metre from the lamp, or 0 when the lamp gets no map: a corner of
 * `all`, the whole layer's box, is not in front of it, so a part of the layer would be behind its view.
 */
export function fitLamp(texels: Float32Array, map: number, vp: Float32Array, from: Float32Array, o: number, casters: Float32Array, all: Float32Array, size: number): void {
  const px = from[o], py = from[o + 1], pz = from[o + 2];
  texels[map] = 0;
  let ax = (casters[0] + casters[3]) * 0.5 - px, ay = (casters[1] + casters[4]) * 0.5 - py, az = (casters[2] + casters[5]) * 0.5 - pz;
  const length = Math.sqrt(ax * ax + ay * ay + az * az);
  if (!(length > 0)) return;
  ax /= length; ay /= length; az /= length;
  let near = Infinity;
  for (let c = 0; c < 8; c++) {
    const p = cornerOf(all, c);
    near = Math.min(near, (p[0] - px) * ax + (p[1] - py) * ay + (p[2] - pz) * az);
  }
  if (!(near > 0.01)) return;
  let tangent = 0;
  for (let c = 0; c < 8; c++) {
    const p = cornerOf(casters, c), x = p[0] - px, y = p[1] - py, z = p[2] - pz;
    const t = x * ax + y * ay + z * az;
    tangent = Math.max(tangent, Math.sqrt(Math.max(0, x * x + y * y + z * z - t * t)) / t);
  }
  texels[map] = spotShadowMatrix(vp, px, py, pz, ax, ay, az, Math.min(Math.atan(tangent), MAX_HALF_ANGLE), near * 0.5, size);
}

/** The views of one layer's maps in one frame: what the maps are drawn with and what the frame block says of them. */
export class LayerShadowViews {
  /** Per map (0 the sun, 1 + k lamp k): drawn this frame. */
  readonly drawn = new Uint8Array(MAX_LAYER_MAPS);
  /** Per map, its view-projection. */
  readonly viewProj: Float32Array[] = Array.from({ length: MAX_LAYER_MAPS }, () => new Float32Array(16));
  private readonly texel = new Float32Array(MAX_LAYER_MAPS);
  private readonly casters = new Float32Array(6);
  private readonly sample = new Float32Array(16);

  /**
   * Fits this frame's views to the casters and writes them into the layer's frame block `frame` and its light records
   * `records`, a copy of the scene's in which every info.z is written. The first `count` items of `order` are the
   * layer's solids, `all` is the box of the whole layer, `side` the side of an atlas layer, of which a map takes
   * `state.settings.size`.
   */
  build(
    state: LayerShadowState, lights: LightList, set: DynamicSet, order: Uint32Array, count: number, all: Float32Array,
    eye: ArrayLike<number>, side: number, frame: Float32Array, records: Uint32Array,
  ): void {
    const { size, reach } = state.settings, f = lights.f32, casters = this.casters, drawn = this.drawn;
    for (let i = 0; i < lights.count; i++) records[i * LIGHT_FLOATS + L_INFO + 2] = 0;
    drawn.fill(0);
    frame[F_SHADOW_ATLAS] = side;
    frame[F_SHADOW_ATLAS + 1] = 1 / side;
    // One cascade, of every depth: the sun's map is round the casters, not a slice of the view.
    frame[F_CASCADE_SPLITS] = 1e9;
    frame[F_CASCADE_INFO] = 1;
    frame[F_CASCADE_INFO + 1] = 0;
    frame[F_CASCADE_INFO + 2] = 0;
    if (!casterBounds(casters, set, order, count, eye, reach)) return;
    if (state.sun >= 0) {
      fitSun(this.texel, 0, this.viewProj[0], f, state.sun * LIGHT_FLOATS + L_DIR, casters, all, size);
      this.write(frame, 0, 0, 1, size, side);
      records[state.sun * LIGHT_FLOATS + L_INFO + 2] = 1;
    }
    for (let k = 0; k < state.lamps.length; k++) {
      const map = state.lamps[k];
      if (map.light < 0) continue;
      fitLamp(this.texel, 1 + k, this.viewProj[1 + k], f, map.light * LIGHT_FLOATS + L_POS, casters, all, size);
      if (this.texel[1 + k] === 0) continue;
      const view = 1 + 6 * k;
      // A point light picks one of six views by the direction to the fragment: all six name its one map.
      this.write(frame, 1 + k, view, 6, size, side);
      records[map.light * LIGHT_FLOATS + L_INFO + 2] = (view + 1 | 255 - Math.round(map.strength * 255) << 8) >>> 0;
    }
  }

  private write(frame: Float32Array, map: number, first: number, views: number, size: number, side: number): void {
    atlasTransform(this.sample, this.viewProj[map], 0, 0, size, side);
    for (let v = first; v < first + views; v++) {
      frame.set(this.sample, F_SHADOW_MATRICES + v * 16);
      const r = F_SHADOW_RECTS + v * 4, p = F_SHADOW_PARAMS + v * 4;
      frame[r] = frame[r + 1] = 0.5 / side;
      frame[r + 2] = frame[r + 3] = (size - 0.5) / side;
      frame[p] = map;
      frame[p + 1] = this.texel[map];
      frame[p + 2] = NORMAL_BIAS;
      frame[p + 3] = DEPTH_BIAS;
    }
    this.drawn[map] = 1;
  }
}

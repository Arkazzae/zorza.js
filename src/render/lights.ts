// The light list (group 0, binding 1): point, spot and directional lights in
// a storage buffer sized at scene build, so a scene may have as many lights
// as it declares. Each light belongs to one light layer whose intensity comes
// from the frame uniform (flicker is one float per layer per frame), and
// carries a channel mask matched against each instance's light mask. The
// buffer is rewritten only when a light changes.
//
// The fragment shader walks local (point and spot) lights through
// lightRange()/lightIndex(): the flat list, or the clustered grid of
// bindings 8 and 9 (cluster-lights.ts) when there are many lights.
// Directional lights are stored with range 0, so the range test skips them
// in that walk, and are listed separately in the frame uniform
// (frame.directional) for a loop of their own.
//
// info.z holds the light's first shadow view + 1 (0 = unshadowed) in bits 0–7 and, for a spot or point light faded by
// zorzajs/shadow-slots, 255 minus its strength of 255 in bits 8–15; the shadow
// system (shadow-maps.ts) assigns views at scene build and writeLight keeps
// the assignment when a light is rewritten.

import { defineStruct, f32Index } from './struct-layout.ts';
import { LIGHT_LAYERS } from './material-layout.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { fail } from '../core/assert.ts';

export const LightStruct = defineStruct('Light', [
  // xyz position, w range (zero contribution beyond it; 0 for directional lights)
  ['posRange', 'vec4f'],
  // rgb linear colour × intensity, w spot offset
  ['color', 'vec4f'],
  // xyz spot axis / direction of travel (unit, away from the light), w spot scale
  ['dir', 'vec4f'],
  // x kind (LIGHT_*), y layer, z first shadow view + 1 (0 = none), w channel mask
  ['info', 'vec4u'],
]);

export const LIGHT_FLOATS = LightStruct.size >> 2;
export const L_POS = f32Index(LightStruct, 'posRange');
export const L_COLOR = f32Index(LightStruct, 'color');
export const L_DIR = f32Index(LightStruct, 'dir');
export const L_INFO = f32Index(LightStruct, 'info');

export const LIGHT_POINT = 0;
export const LIGHT_SPOT = 1;
export const LIGHT_DIRECTIONAL = 2;
/** Directional lights listed in the frame uniform (frame.directional.yzw). */
export const MAX_DIRECTIONAL = 3;

export const LIGHTS_WGSL = LightStruct.wgsl + /* wgsl */ `
const LIGHT_POINT: u32 = ${LIGHT_POINT}u;
const LIGHT_SPOT: u32 = ${LIGHT_SPOT}u;
const LIGHT_DIRECTIONAL: u32 = ${LIGHT_DIRECTIONAL}u;
`;

/** What a scene with lights of zorzajs/lights needs at load (src/lights/shapes.ts Lamps). */
export interface LoadedLamps {
  readonly n: number;
  readonly m: number;
  f(list: LightList): void;
}

/** A light of zorzajs/lights: it carries the loader of its shape. */
export interface Lamped {
  readonly lamp?: (content: object, options: object, programs?: object) => Promise<LoadedLamps>;
}

/**
 * The scene's lights: the records (CPU copy) and B, the backend's copy (a storage buffer on WebGPU; WebGL 2 keeps
 * none yet: its programs draw no lights). Code that only reads or writes the records takes LightList.
 */
export interface LightList<B = unknown> {
  readonly capacity: number;
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly buffer: B;
  /**
   * Set by a scene with a lamp of another decay (zorzajs/lights). Given the text of a volume march or a lit particle it
   * returns it with the fall-off; given a name, the name of such a text.
   */
  decay?: (textOrName: string) => string;
  /** Span read by the shader, including vacant slots below the last light. */
  count: number;
  /** Occupied slots, including lights currently hidden. */
  liveCount: number;
  /** Dirty light range [dirtyFirst, dirtyEnd) to upload. */
  dirtyFirst: number;
  dirtyEnd: number;
  /** Per light: kind (LIGHT_*), and whether its description asks for shadows. */
  readonly kind: Uint8Array;
  readonly wantsShadow: Uint8Array;
  /** Per light: first shadow view assigned at scene build, or −1. */
  readonly shadowView: Int32Array;
  /** Set by zorzajs/shadow-slots: 255 minus each shadow's strength of 255, and 1 plus wantsShadow as the scene loaded it (0: never moved). */
  fade?: Uint8Array;
  loaded?: Uint8Array;
  /** Light.set's `shadow`, checked and merged over the light's own. Set where the views are assigned. */
  tune?(i: number, next: object): NonNullable<LightDesc['shadow']>;
  /** Per light, how often its slot was freed, once a reader that must tell a new light from the last one has made it. */
  born?: Uint32Array;
  /** SceneOptions.shadowCasters, when the scene set it: read, and checked, as the views are assigned. */
  casters?: number;
  /** Indices of directional lights, in index order (at most MAX_DIRECTIONAL). */
  readonly directional: Int32Array;
  directionalCount: number;
  /** The description each light was last written from (shadow settings are read from it at load); null: a free slot. */
  readonly descs: (LightDesc | null)[];
  /**
   * Per light, LIGHT_OWN floats of what the record keeps only combined: the linear colour (O_COLOR, 3), the intensity
   * (O_INTENSITY), the direction as written (O_DIR, 3), visible as 1 or 0 (O_VISIBLE), and a spot's inner and outer
   * angles (O_INNER, O_OUTER). The light objects (src/scene/light-object.ts) write these and rebuild the record words.
   */
  readonly own: Float32Array;
}

export const LIGHT_OWN = 12;
export const O_COLOR = 0;
export const O_INTENSITY = 3;
export const O_DIR = 4;
export const O_VISIBLE = 7;
export const O_INNER = 8;
export const O_OUTER = 9;

/** A light list of `capacity` records (at least 1) with `buffer` as the backend's copy. */
export function createLightRecords<B>(capacity: number, buffer: B): LightList<B> {
  const n = Math.max(1, capacity);
  const f32 = new Float32Array(LIGHT_FLOATS * n);
  return {
    capacity: n, f32, u32: new Uint32Array(f32.buffer),
    buffer,
    count: 0, liveCount: 0, dirtyFirst: 0, dirtyEnd: 0,
    kind: new Uint8Array(n), wantsShadow: new Uint8Array(n), shadowView: new Int32Array(n).fill(-1),
    directional: new Int32Array(MAX_DIRECTIONAL), directionalCount: 0, descs: new Array<LightDesc | null>(n).fill(null),
    own: new Float32Array(LIGHT_OWN * n),
  };
}

export function markLight(list: LightList, i: number): void {
  if (list.dirtyEnd <= list.dirtyFirst) { list.dirtyFirst = i; list.dirtyEnd = i + 1; return; }
  if (i < list.dirtyFirst) list.dirtyFirst = i;
  if (i + 1 > list.dirtyEnd) list.dirtyEnd = i + 1;
}

function kindOf(kind: string): number {
  return kind === 'spot' ? LIGHT_SPOT : kind === 'directional' ? LIGHT_DIRECTIONAL : LIGHT_POINT;
}

/** Writes the shadow word of light i from its request and assignment. */
export function writeShadowWord(list: LightList, i: number, enabled: boolean): void {
  const v = list.shadowView[i];
  list.u32[i * LIGHT_FLOATS + L_INFO + 2] = enabled && list.wantsShadow[i] !== 0 && v >= 0 ? v + 1 | list.fade?.[i]! << 8 : 0;
  markLight(list, i);
}

const WHITE_LIGHT = [1, 1, 1] as const;
const DOWN = [0, -1, 0] as const;

/** Validates and writes light i (load time, or when a light is reconfigured). */
export function writeLight(list: LightList, i: number, d: LightDesc, keepDirection = false): void {
  if (!(i >= 0 && i < list.capacity)) fail(`light index ${i} out of range (capacity ${list.capacity}; raise SceneOptions.maxLights)`);
  const { kind: name, layer = 0, intensity = 1, color = WHITE_LIGHT } = d;
  if (name !== 'point' && name !== 'spot' && name !== 'directional') fail(`light ${i}: unknown kind ${name}`);
  if (!(layer >= 0 && layer < LIGHT_LAYERS)) fail(`light ${i}: layer ${layer} out of range 0–${LIGHT_LAYERS - 1}`);
  const directional = name === 'directional';
  if (!directional && !(d.range > 0)) fail(`light ${i}: range must be positive`);
  if (!directional && d.position === undefined) fail(`light ${i}: ${name} needs a position`);
  // A point light has no direction; its record holds straight down.
  const dir = name === 'point' ? DOWN : d.direction;
  if (dir === undefined) fail(`light ${i}: ${name} needs a direction`);
  const dirLen = Math.sqrt(dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]);
  if (!keepDirection && !(dirLen > 0 && dirLen < Infinity)) fail(`light ${i}: ${name} direction must be finite and non-zero`);
  if (name === 'spot' && (!Number.isFinite(d.innerAngle) || !Number.isFinite(d.outerAngle))) {
    fail(`light ${i}: spot needs finite innerAngle and outerAngle`);
  }
  const kind = kindOf(name);
  const wasDirectional = list.descs[i] !== null && list.kind[i] === LIGHT_DIRECTIONAL;
  if (directional && !wasDirectional && list.directionalCount >= MAX_DIRECTIONAL) {
    fail(`light ${i}: at most ${MAX_DIRECTIONAL} directional lights are supported`);
  }
  if (list.shadowView[i] >= 0 && list.kind[i] !== kind) fail(`light ${i}: a shadowed light cannot change kind (${d.kind}); its shadow views were sized at scene build`);
  const o = i * LIGHT_FLOATS, w = i * LIGHT_OWN;
  const f = list.f32, u = list.u32, own = list.own;
  if (directional) {
    f.fill(0, o + L_POS, o + L_POS + 4);
  } else {
    for (let k = 0; k < 3; k++) f[o + L_POS + k] = d.position[k];
    f[o + L_POS + 3] = d.range;
  }
  // A light rewritten keeps whether it is visible; a new one is.
  if (list.descs[i] === null) {
    list.liveCount++;
    own[w + O_VISIBLE] = d.visible === false ? 0 : 1;
  }
  for (let k = 0; k < 3; k++) {
    own[w + O_COLOR + k] = color[k]; own[w + O_DIR + k] = dir[k];
    if (!keepDirection) f[o + L_DIR + k] = dir[k] / dirLen;
  }
  own[w + O_INTENSITY] = intensity;
  own[w + O_INNER] = name === 'spot' ? d.innerAngle : 0; own[w + O_OUTER] = name === 'spot' ? d.outerAngle : 0;
  if (name === 'spot') {
    writeSpotCone(list, i);
  } else {
    f[o + L_DIR + 3] = 0;
    f[o + L_COLOR + 3] = 1;
  }
  writeLightColor(list, i);
  // Above the low byte: where a shaped light's data is (src/lights/shapes.ts), which a rewrite keeps.
  u[o + L_INFO] = u[o + L_INFO] & -256 | kind;
  u[o + L_INFO + 1] = layer;
  u[o + L_INFO + 3] = (d.channels ?? 0xffffffff) >>> 0;
  list.kind[i] = kind;
  list.wantsShadow[i] = d.castShadows ? 1 : 0;
  list.descs[i] = d;
  if (i >= list.count) list.count = i + 1;
  writeShadowWord(list, i, true);
  if (directional || wasDirectional) refreshDirectional(list);
}

/** The viewer may cap the shader span to benchmark a prefix of the list. */
export function lightCount(list: LightList): number {
  return Math.min(list.count, list.liveCount);
}

function refreshDirectional(list: LightList): void {
  let n = 0;
  for (let i = 0; i < list.count && n < MAX_DIRECTIONAL; i++) if (list.kind[i] === LIGHT_DIRECTIONAL && list.descs[i] !== null) list.directional[n++] = i;
  list.directionalCount = n;
}

/** Writes light i's colour word from its own colour, intensity and visibility (allocation-free). */
export function writeLightColor(list: LightList, i: number): void {
  const own = list.own, w = i * LIGHT_OWN, f = list.f32, o = i * LIGHT_FLOATS + L_COLOR;
  const k = own[w + O_INTENSITY] * own[w + O_VISIBLE];
  for (let c = 0; c < 3; c++) f[o + c] = own[w + O_COLOR + c] * k;
  markLight(list, i);
}

/**
 * Writes spot light i's cone words from its own inner and outer angles (allocation-free):
 * spot = saturate(dot(-L, axis) * scale + offset), squared in the shader.
 */
export function writeSpotCone(list: LightList, i: number): void {
  const own = list.own, w = i * LIGHT_OWN, f = list.f32, o = i * LIGHT_FLOATS;
  const outer = own[w + O_OUTER];
  const inner = Math.min(own[w + O_INNER], outer - 1e-3);
  const cosOuter = Math.cos(outer), cosInner = Math.cos(inner);
  const scale = 1 / Math.max(1e-4, cosInner - cosOuter);
  f[o + L_DIR + 3] = scale;
  f[o + L_COLOR + 3] = -cosOuter * scale;
  markLight(list, i);
}

/** Writes light i's unit direction from its own direction; a zero or non-finite one keeps the last (allocation-free). */
export function writeLightDirection(list: LightList, i: number): void {
  const own = list.own, w = i * LIGHT_OWN;
  const x = own[w + O_DIR], y = own[w + O_DIR + 1], z = own[w + O_DIR + 2];
  const l = Math.sqrt(x * x + y * y + z * z);
  if (!(l > 0 && l < Infinity)) return;
  const o = i * LIGHT_FLOATS + L_DIR, f = list.f32;
  for (let k = 0; k < 3; k++) f[o + k] = own[w + O_DIR + k] / l;
  markLight(list, i);
}

/**
 * Frees light slot i: its record adds nothing (range 0, black, no channels, kind directional, which the local walk
 * skips), the directional list drops it, and `count` falls past the free slots at its end. Shadow views it had stay
 * assigned to the slot and unused.
 */
export function freeLight(list: LightList, i: number): void {
  const o = i * LIGHT_FLOATS;
  list.f32.fill(0, o, o + LIGHT_FLOATS);
  list.u32[o + L_INFO] = LIGHT_DIRECTIONAL;
  list.own.fill(0, i * LIGHT_OWN, (i + 1) * LIGHT_OWN);
  list.kind[i] = LIGHT_DIRECTIONAL;
  list.wantsShadow[i] = 0;
  // What zorzajs/shadow-slots kept is of the lamp that left, not of the slot: the next one is saved as it is made.
  list.fade?.fill(0, i, i + 1);
  list.loaded?.fill(0, i, i + 1);
  list.descs[i] = null;
  if (list.born !== undefined) list.born[i]++;
  list.liveCount--;
  markLight(list, i);
  while (list.count > 0 && list.descs[list.count - 1] === null) list.count--;
  refreshDirectional(list);
}

/** The first free light slot without shadow views (those keep the kind they were sized for), or −1. */
export function freeLightSlot(list: LightList): number {
  for (let i = 0; i < list.capacity; i++) if (list.descs[i] === null && list.shadowView[i] < 0) return i;
  return -1;
}

/** Moves light i (allocation-free, for animated lights). */
export function setLightPosition(list: LightList, i: number, x: number, y: number, z: number): void {
  const o = i * LIGHT_FLOATS + L_POS;
  list.f32[o] = x; list.f32[o + 1] = y; list.f32[o + 2] = z;
  markLight(list, i);
}

/** Points spot or directional light i along (x, y, z) (allocation-free; normalised here; ignores zero/non-finite vectors). */
export function setLightDirection(list: LightList, i: number, x: number, y: number, z: number): void {
  const l = Math.sqrt(x * x + y * y + z * z);
  if (!(l > 0 && l < Infinity)) return;
  const w = i * LIGHT_OWN + O_DIR;
  list.own[w] = x; list.own[w + 1] = y; list.own[w + 2] = z;
  const o = i * LIGHT_FLOATS + L_DIR;
  list.f32[o] = x / l; list.f32[o + 1] = y / l; list.f32[o + 2] = z / l;
  markLight(list, i);
}

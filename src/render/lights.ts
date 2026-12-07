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
// info.z holds the light's first shadow view + 1 (0 = unshadowed); the shadow
// system (shadow-maps.ts) assigns views at scene build and writeLight keeps
// the assignment when a light is rewritten.

import { defineStruct, f32Index } from './struct-layout.ts';
import { LIGHT_LAYERS } from './frame-uniforms.ts';
import type { LightDesc } from './content-types.ts';
import { fail } from '../core/assert.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';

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

/**
 * The scene's lights: the records (CPU copy) and B, the backend's copy (a storage buffer on WebGPU; WebGL 2 keeps
 * none yet: its programs draw no lights). Code that only reads or writes the records takes LightList.
 */
export interface LightList<B = unknown> {
  readonly capacity: number;
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly buffer: B;
  count: number;
  /** Dirty light range [dirtyFirst, dirtyEnd) to upload. */
  dirtyFirst: number;
  dirtyEnd: number;
  /** Per light: kind (LIGHT_*), and whether its description asks for shadows. */
  readonly kind: Uint8Array;
  readonly wantsShadow: Uint8Array;
  /** Per light: first shadow view assigned at scene build, or −1. */
  readonly shadowView: Int32Array;
  /** Indices of directional lights, in index order (at most MAX_DIRECTIONAL). */
  readonly directional: Int32Array;
  directionalCount: number;
  /** The description each light was last written from (shadow settings are read from it at load). */
  readonly descs: (LightDesc | null)[];
}

export function createLightList(device: GPUDevice, mem: GpuMemory, capacity: number): LightList<GPUBuffer> {
  const n = Math.max(1, capacity);
  return createLightRecords(n, createBuffer(device, mem, 'lights', LIGHT_FLOATS * 4 * n, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST));
}

/** A light list of `capacity` records (at least 1) with `buffer` as the backend's copy. */
export function createLightRecords<B>(capacity: number, buffer: B): LightList<B> {
  const n = Math.max(1, capacity);
  const f32 = new Float32Array(LIGHT_FLOATS * n);
  return {
    capacity: n, f32, u32: new Uint32Array(f32.buffer),
    buffer,
    count: 0, dirtyFirst: 0, dirtyEnd: 0,
    kind: new Uint8Array(n), wantsShadow: new Uint8Array(n), shadowView: new Int32Array(n).fill(-1),
    directional: new Int32Array(MAX_DIRECTIONAL), directionalCount: 0, descs: new Array<LightDesc | null>(n).fill(null),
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
  list.u32[i * LIGHT_FLOATS + L_INFO + 2] = enabled && list.wantsShadow[i] !== 0 && v >= 0 ? v + 1 : 0;
  markLight(list, i);
}

const WHITE_LIGHT = [1, 1, 1] as const;

/** Validates and writes light i (load time, or when a light is reconfigured). */
export function writeLight(list: LightList, i: number, d: LightDesc): void {
  if (!(i >= 0 && i < list.capacity)) fail(`light index ${i} out of range (capacity ${list.capacity}; raise SceneOptions.maxLights)`);
  const { kind: name, layer = 0, intensity = 1, color = WHITE_LIGHT } = d;
  if (name !== 'point' && name !== 'spot' && name !== 'directional') fail(`light ${i}: unknown kind ${name}`);
  if (!(layer >= 0 && layer < LIGHT_LAYERS)) fail(`light ${i}: layer ${layer} out of range 0–${LIGHT_LAYERS - 1}`);
  const directional = name === 'directional';
  if (!directional && !(d.range > 0)) fail(`light ${i}: range must be positive`);
  if (!directional && d.position === undefined) fail(`light ${i}: ${name} needs a position`);
  if (name !== 'point' && d.direction === undefined) fail(`light ${i}: ${name} needs a direction`);
  if (name === 'spot' && (!Number.isFinite(d.innerAngle) || !Number.isFinite(d.outerAngle))) {
    fail(`light ${i}: spot needs finite innerAngle and outerAngle`);
  }
  const kind = kindOf(name);
  const wasDirectional = list.descs[i] !== null && list.kind[i] === LIGHT_DIRECTIONAL;
  if (list.shadowView[i] >= 0 && list.kind[i] !== kind) fail(`light ${i}: a shadowed light cannot change kind (${d.kind}); its shadow views were sized at scene build`);
  const o = i * LIGHT_FLOATS;
  const f = list.f32, u = list.u32;
  if (directional) {
    f[o + L_POS] = 0; f[o + L_POS + 1] = 0; f[o + L_POS + 2] = 0; f[o + L_POS + 3] = 0;
  } else {
    f[o + L_POS] = d.position[0]; f[o + L_POS + 1] = d.position[1]; f[o + L_POS + 2] = d.position[2]; f[o + L_POS + 3] = d.range;
  }
  f[o + L_COLOR] = color[0] * intensity; f[o + L_COLOR + 1] = color[1] * intensity; f[o + L_COLOR + 2] = color[2] * intensity;
  if (name !== 'point') {
    const dx = d.direction[0], dy = d.direction[1], dz = d.direction[2];
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    f[o + L_DIR] = dx / l; f[o + L_DIR + 1] = dy / l; f[o + L_DIR + 2] = dz / l;
  } else {
    f[o + L_DIR] = 0; f[o + L_DIR + 1] = -1; f[o + L_DIR + 2] = 0;
  }
  if (name === 'spot') {
    const outer = d.outerAngle;
    const inner = Math.min(d.innerAngle, outer - 1e-3);
    const cosOuter = Math.cos(outer), cosInner = Math.cos(inner);
    // spot = saturate(dot(-L, axis) * scale + offset), squared in the shader
    const scale = 1 / Math.max(1e-4, cosInner - cosOuter);
    f[o + L_DIR + 3] = scale;
    f[o + L_COLOR + 3] = -cosOuter * scale;
  } else {
    f[o + L_DIR + 3] = 0;
    f[o + L_COLOR + 3] = 1;
  }
  u[o + L_INFO] = kind;
  u[o + L_INFO + 1] = layer;
  u[o + L_INFO + 3] = (d.channels ?? 0xffffffff) >>> 0;
  list.kind[i] = kind;
  list.wantsShadow[i] = d.castShadows ? 1 : 0;
  list.descs[i] = d;
  if (i >= list.count) list.count = i + 1;
  writeShadowWord(list, i, true);
  if (directional || wasDirectional) refreshDirectional(list);
}

function refreshDirectional(list: LightList): void {
  let n = 0;
  for (let i = 0; i < list.count && n < MAX_DIRECTIONAL; i++) if (list.kind[i] === LIGHT_DIRECTIONAL && list.descs[i] !== null) list.directional[n++] = i;
  list.directionalCount = n;
}

/** Moves light i (allocation-free, for animated lights). */
export function setLightPosition(list: LightList, i: number, x: number, y: number, z: number): void {
  const o = i * LIGHT_FLOATS + L_POS;
  list.f32[o] = x; list.f32[o + 1] = y; list.f32[o + 2] = z;
  markLight(list, i);
}

/** Points spot or directional light i along (x, y, z) (allocation-free; normalised here). */
export function setLightDirection(list: LightList, i: number, x: number, y: number, z: number): void {
  const l = Math.sqrt(x * x + y * y + z * z) || 1;
  const o = i * LIGHT_FLOATS + L_DIR;
  list.f32[o] = x / l; list.f32[o + 1] = y / l; list.f32[o + 2] = z / l;
  markLight(list, i);
}

/** Uploads the dirty light range only. */
export function uploadLights(device: GPUDevice, list: LightList<GPUBuffer>): void {
  if (list.dirtyEnd <= list.dirtyFirst) return;
  const bytes = LIGHT_FLOATS * 4;
  device.queue.writeBuffer(list.buffer, list.dirtyFirst * bytes, list.f32.buffer, list.dirtyFirst * bytes, (list.dirtyEnd - list.dirtyFirst) * bytes);
  list.dirtyFirst = 0;
  list.dirtyEnd = 0;
}

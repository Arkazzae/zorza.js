import type { DiffuseGiLight, DynamicDiffuseGiOptions } from './types.ts';
import { RECORD_WORDS } from './schedule.ts';

/** The pool sends an init scene, then small mutations and reusable request buffers, in that order. */
export const PROTOCOL = 3;
export const SET_TRANSFORM = 1, SET_LIGHT = 2, SET_SKY = 3, SET_EMISSION = 4;
export const CHANGE_WORDS = 20;

/** Request: [id, generation (0 = solve), probe count, field flag, probe indices..., optional field...]. */
export const REQUEST_HEADER = 4;
/** Reply: [id, rays traced, result count, packed results in request order...]. */
export const REPLY_HEADER = 3;
/** Packed offsets (3), visibility (12), and the previous generation's source (18), in separate arrays. */
export const FIELD_WORDS = 33;
/** Gather result: probe index, 18 outgoing values. */
export const GATHER_WORDS = 19;
export const MAX_FLOAT32 = Math.fround(3.4028234663852886e38);

export interface InitMessage {
  readonly zorzaGi: number;
  readonly worker: number;
  readonly workers: number;
  readonly dynamic: boolean;
  readonly options: DynamicDiffuseGiOptions;
}

export interface ChangeMessage { readonly zorzaGiChange: Float64Array }
export interface ErrorMessage { readonly zorzaGiError: string }
export interface CloseMessage { readonly zorzaGiClose: true }

/** Solve result: probe index, irradiance, visibility, offsets, optional source and optional schedule records. */
export function solveWords(bounces: number, dynamic: boolean): number {
  return 34 + (bounces > 0 ? 18 : 0) + (dynamic ? RECORD_WORDS : 0);
}

/** Capacity of a reusable request/reply slot. Ownership bounds both the request and its reply. */
export function slotWords(capacity: number, total: number, bounces: number, dynamic: boolean): number {
  const field = bounces ? total * FIELD_WORDS : 0;
  return Math.max(REQUEST_HEADER + capacity + field, REPLY_HEADER + capacity * solveWords(bounces, dynamic));
}

export function replayLight(slot: Float64Array, i = 0): DiffuseGiLight {
  const position = [slot[i + 1], slot[i + 2], slot[i + 3]];
  const common = { intensity: slot[i + 4], color: [slot[i + 5], slot[i + 6], slot[i + 7]] };
  if (slot[i] === 1) return { kind: 'directional', direction: position, ...common };
  const range = Number.isNaN(slot[i + 8]) ? undefined : slot[i + 8];
  if (slot[i] === 2) return { kind: 'spot', position, ...common, range,
    direction: [slot[i + 9], slot[i + 10], slot[i + 11]], innerAngle: slot[i + 12], outerAngle: slot[i + 13] };
  return { kind: 'point', position, ...common, range };
}

/** Snapshot public ArrayLike inputs as ordinary arrays; a valid ArrayLike need not be cloneable. */
export function workerOptions(options: DynamicDiffuseGiOptions, sky: ArrayLike<number> | null = options.sky ?? null, lightAt?: (index: number) => Float64Array): DynamicDiffuseGiOptions {
  const { min, max } = options.bounds;
  return {
    bounds: { min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]] },
    size: Array.from(options.size),
    maxRayDistance: options.maxRayDistance,
    ...(options.raysPerProbe === undefined ? {} : { raysPerProbe: options.raysPerProbe }),
    ...(options.bounces === undefined ? {} : { bounces: options.bounces }),
    ...(sky === null ? {} : { sky: Array.from({ length: sky.length }, (_, i) => sky[i]) }),
    meshes: options.meshes.map(mesh => ({
      positions: Object.prototype.toString.call(mesh.positions) === '[object Float32Array]'
        ? Float32Array.from(mesh.positions) : Float64Array.from(mesh.positions), indices: Uint32Array.from(mesh.indices), albedo: Array.from(mesh.albedo),
      ...(mesh.emission === undefined ? {} : { emission: Array.from(mesh.emission) }),
      ...(mesh.position === undefined ? {} : { position: Array.from(mesh.position) }),
      ...(mesh.rotation === undefined ? {} : { rotation: Array.from(mesh.rotation) }),
      ...(mesh.doubleSided === undefined ? {} : { doubleSided: mesh.doubleSided }),
    })),
    lights: options.lights.map((light, index) => {
      if (lightAt) return replayLight(lightAt(index));
      const color = light.color === undefined ? undefined : Array.from(light.color);
      if (light.kind === 'spot') return { ...light, position: Array.from(light.position), direction: Array.from(light.direction), color };
      return light.kind === 'point'
        ? { kind: 'point', position: Array.from(light.position), intensity: light.intensity, range: light.range, color }
        : { kind: 'directional', direction: Array.from(light.direction), intensity: light.intensity, color };
    }),
    stale: 'keep',
  };
}

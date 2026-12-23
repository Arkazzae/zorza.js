import { fail } from '../core/assert.ts';
import { fromEuler, type EulerOrder } from '../core/math/quat.ts';
import type { MeshHit } from './mesh-picking.ts';
import type { PrimitiveHit } from './primitive-picking.ts';
import type { RenderBackend } from '../render/backend.ts';
import type { DynamicSet } from '../render/dynamic-draws.ts';
import type { Groups } from './groups.ts';
import type { LightRoot } from './light-object.ts';
import type { Many } from './many.ts';
import type { MeshPicker } from './mesh-picking.ts';
import type { ObjectRoot } from './instance.ts';

/** Named fields for a dynamic instance. Supply at most one rotation representation. */
export interface InstanceTransform {
  position?: ArrayLike<number>;
  /** Euler angles in radians. Defaults to XYZ order. */
  euler?: readonly [x: number, y: number, z: number, order?: EulerOrder];
  /** Unit quaternion [x, y, z, w]. */
  quaternion?: ArrayLike<number>;
  scale?: number | ArrayLike<number>;
}

function checkTransformArray(values: ArrayLike<number>, length: number, name: string): void {
  if (!values || values.length < length) fail(`${name}: expected ${length} numbers`);
  for (let i = 0; i < length; i++) {
    if (typeof values[i] !== 'number' || !Number.isFinite(Math.fround(values[i]))) fail(`${name}[${i}] is not finite`);
  }
}

/** Checks named components before the scene changes any state. Euler conversion reuses the caller's scratch. */
export function readTransformRotation(transform: InstanceTransform, scratch: Float64Array): ArrayLike<number> | undefined {
  const { position, scale, euler, quaternion } = transform;
  if (position !== undefined) checkTransformArray(position, 3, 'transform position');
  if (typeof scale === 'number') {
    if (!Number.isFinite(Math.fround(scale))) fail('transform: expected a finite scale');
  } else if (scale !== undefined) checkTransformArray(scale, 3, 'transform scale');
  if (euler !== undefined) {
    if (quaternion !== undefined) fail('transform: supply either euler or quaternion');
    if (!Number.isFinite(euler[0]) || !Number.isFinite(euler[1]) || !Number.isFinite(euler[2])) fail('transform: expected three finite Euler angles');
    return fromEuler(scratch, euler[0], euler[1], euler[2], euler[3]);
  }
  if (quaternion !== undefined) checkTransformArray(quaternion, 4, 'transform quaternion');
  return quaternion;
}

// The hit records picks fill (MeshHit, PrimitiveHit), apart from the pickers: a game creates and resets them with the
// package's other exports, and a scene that picks nothing loads no picker (mesh-picking.ts, line-picking.ts and
// primitive-picking.ts arrive by dynamic import once MeshDesc.pick or SceneOptions.lines asks for them).

export function createMeshHit(): MeshHit {
  return {
    object: null, block: null, blockIndex: -1, sourceNode: -1, sourceInstance: -1, staticIndex: -1, mesh: -1, submesh: -1, triangle: -1, t: Infinity,
    point: new Float32Array(3), normal: new Float32Array(3), uv: new Float32Array(2),
  };
}

export function resetMeshHit(h: MeshHit): MeshHit {
  h.object = null; h.block = null; h.blockIndex = -1; h.sourceNode = -1; h.sourceInstance = -1; h.staticIndex = -1; h.mesh = -1; h.submesh = -1; h.triangle = -1; h.t = Infinity;
  return h;
}

export function createPrimitiveHit(): PrimitiveHit {
  return { set: -1, handle: 0, kind: null, ordinal: -1, depth: Infinity, distance: Infinity, point: new Float32Array(3) };
}

export function resetPrimitiveHit(h: PrimitiveHit): PrimitiveHit {
  h.set = -1; h.handle = 0; h.kind = null; h.ordinal = -1; h.depth = Infinity; h.distance = Infinity;
  return h;
}

// What addMany (src/scene/many.ts) reaches in a scene: an internal hook, not a member of Scene. This file imports
// nothing at run time, so a game that imports addMany does not pull the scene's code into its start.

/** The scene side of a block of instances, made by the scene (src/engine-scene.ts) at its first addMany. */
export interface ManyHost {
  /** The scene's instances; null once it is destroyed. */
  dyn(): DynamicSet | null;
  /** Reserves `count` new slots in a row for mesh `mesh` (a name or an index), every one visible; returns the first. */
  reserve(mesh: number | string, count: number): number;
  /** Notes the block made of the slots last reserved, so a pick can name it. */
  own(block: Many): void;
  /** Marks slots [first, first + count) moved. */
  moved(first: number, count: number): void;
  /** Shows or hides slot `slot`. */
  show(slot: number, visible: boolean): void;
  /** Removes the instance of `handle` (its slot is freed at the next frame). */
  remove(handle: number): void;
  /**
   * What the optional entries read of the scene beside its public members: the picker, the blocks of addMany by first
   * slot, the objects, the groups and the light objects (null until first used) for zorzajs/editing and
   * zorzajs/snapshot, and the backend, undefined once the scene is destroyed (zorzajs/compute). A tuple, to keep the
   * scene's start small.
   */
  parts(): readonly [MeshPicker | null, readonly Many[], ObjectRoot | null, Groups | null, LightRoot | null, RenderBackend | undefined];
}

/** The hook of each scene, set by the scene when it is made. */
export const manyHosts = new WeakMap<object, ManyHost>();

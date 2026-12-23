import { fail } from '../core/assert.ts';
import { fromEuler, type EulerOrder } from '../core/math/quat.ts';
import type { MeshHit } from './mesh-picking.ts';
import type { PrimitiveHit } from './primitive-picking.ts';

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

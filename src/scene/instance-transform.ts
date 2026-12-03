import { assertFiniteArray, fail } from '../core/assert.ts';
import { fromEuler, type EulerOrder } from '../core/math/quat.ts';

/** Named fields for a dynamic instance. Supply at most one rotation representation. */
export interface InstanceTransform {
  position?: ArrayLike<number>;
  /** Euler angles in radians. Defaults to XYZ order. */
  euler?: readonly [x: number, y: number, z: number, order?: EulerOrder];
  /** Unit quaternion [x, y, z, w]. */
  quaternion?: ArrayLike<number>;
  scale?: number | ArrayLike<number>;
}

/** Checks named components before the scene changes any state. Euler conversion reuses the caller's scratch. */
export function readTransformRotation(transform: InstanceTransform, scratch: Float64Array): ArrayLike<number> | undefined {
  const { position, scale, euler, quaternion } = transform;
  if (position !== undefined) assertFiniteArray(position, 3, 'transform position');
  if (typeof scale === 'number') {
    if (!Number.isFinite(scale)) fail('transform: expected a finite scale');
  } else if (scale !== undefined) assertFiniteArray(scale, 3, 'transform scale');
  if (euler !== undefined) {
    if (quaternion !== undefined) fail('transform: supply either euler or quaternion');
    if (!Number.isFinite(euler[0]) || !Number.isFinite(euler[1]) || !Number.isFinite(euler[2])) fail('transform: expected three finite Euler angles');
    return fromEuler(scratch, euler[0], euler[1], euler[2], euler[3]);
  }
  if (quaternion !== undefined) assertFiniteArray(quaternion, 4, 'transform quaternion');
  return quaternion;
}

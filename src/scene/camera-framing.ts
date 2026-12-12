import { EngineError } from '../core/assert.ts';
import * as mat4 from '../core/math/mat4.ts';
import { checkProjection, checkSafeArea, clampSafeArea, lookAt, updateCameraSize, type Camera } from '../scene-contract/camera.ts';

export type CameraBounds = { min: ArrayLike<number>; max: ArrayLike<number> }
  | { center: ArrayLike<number>; radius: number };

/** The safe area clamped into the output (clampSafeArea): x, y, width, height. */
const placed = new Float64Array(4);

export interface CameraFrameOptions {
  /** Size of this camera's view in output pixels. */
  width: number;
  height: number;
  /** Space left between the fitted bounds and all edges of the safe area, in output pixels. */
  padding?: number;
}

/**
 * Aim at the centre of a box or a sphere while keeping the camera's view direction.
 * Adjust its distance (perspective) or height (orthographic) to fit the safe area.
 * Returns the distance an orbit controller needs for the fitted pose.
 */
export function frameBounds(cam: Camera, bounds: CameraBounds, options: CameraFrameOptions): number {
  const { width, height, padding = 0 } = options;
  const area = cam.safeArea;
  // The area as updateCamera places it in this output: clamped into it, at least a pixel.
  let areaWidth = width, areaHeight = height;
  if (area !== undefined) {
    checkSafeArea(area);
    if (width >= 1 && height >= 1) {
      const r = placed;
      clampSafeArea(area, width, height, r);
      areaWidth = r[2]; areaHeight = r[3];
    }
  }
  const usableWidth = areaWidth - 2 * padding;
  const usableHeight = areaHeight - 2 * padding;
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)
    && padding >= 0 && usableWidth > 0 && usableHeight > 0)) throw new EngineError('camera framing requires a positive padded area');
  const tan = Math.tan(cam.fovY * 0.5);
  if (!(cam.fovY > 0 && cam.fovY < Math.PI && cam.near > 0 && Number.isFinite(cam.near))) {
    throw new EngineError('camera framing requires a finite field of view and near plane');
  }
  checkProjection(cam);

  const sphere = 'radius' in bounds;
  const min = sphere ? bounds.center : bounds.min;
  const max = sphere ? bounds.center : bounds.max;
  const x = min[0] * 0.5 + max[0] * 0.5;
  const y = min[1] * 0.5 + max[1] * 0.5;
  const z = min[2] * 0.5 + max[2] * 0.5;
  const ex = max[0] * 0.5 - min[0] * 0.5;
  const ey = max[1] * 0.5 - min[1] * 0.5;
  const ez = max[2] * 0.5 - min[2] * 0.5;
  const radius = sphere ? bounds.radius : 0;
  if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && ex >= 0 && ey >= 0 && ez >= 0
    && radius >= 0 && Number.isFinite(radius))) throw new EngineError('camera framing bounds must be finite and ordered');

  const v = mat4.lookAt(cam.view, cam.position, cam.target, cam.up);
  const aspect = width / height;
  const horizontal = usableWidth / width * aspect;
  const vertical = usableHeight / height;
  let distance: number;
  let orbitDistance: number;
  if (cam.projection === 'perspective') {
    // At distance d, a relative point satisfies |right·p| <= (d - back·p) * k.
    // The box support function is sum(extent * |plane normal|). For a sphere
    // it is the radius times the plane normal's length.
    const sx = 1 / (horizontal * tan), sy = 1 / (vertical * tan);
    distance = Math.max(
      support(v, 0, sx, ex, ey, ez, radius), support(v, 0, -sx, ex, ey, ez, radius),
      support(v, 1, sy, ex, ey, ez, radius), support(v, 1, -sy, ex, ey, ez, radius),
      support(v, 0, 0, ex, ey, ez, radius) + cam.near,
    ) * (1 + 1e-6);
    orbitDistance = distance;
  } else {
    const depth = support(v, 0, 0, ex, ey, ez, radius);
    if (cam.far - cam.near < 2 * depth) throw new EngineError('camera framing bounds exceed the orthographic depth range');
    distance = (cam.near + cam.far) * 0.5;
    const right = sphere ? radius : ex * Math.abs(v[0]) + ey * Math.abs(v[4]) + ez * Math.abs(v[8]);
    const up = sphere ? radius : ex * Math.abs(v[1]) + ey * Math.abs(v[5]) + ez * Math.abs(v[9]);
    cam.height = Math.max(right / horizontal, up / vertical, cam.near * 1e-6) * 2 * (1 + 1e-6);
    orbitDistance = cam.height / (2 * tan);
  }
  lookAt(cam, x + v[2] * distance, y + v[6] * distance, z + v[10] * distance, x, y, z);
  updateCameraSize(cam, width, height);
  return orbitDistance;
}

function support(v: Float32Array, axis: number, scale: number, ex: number, ey: number, ez: number, radius: number): number {
  return radius > 0 ? radius * Math.sqrt(1 + scale * scale)
    : ex * Math.abs(v[2] + v[axis] * scale) + ey * Math.abs(v[6] + v[axis + 4] * scale)
      + ez * Math.abs(v[10] + v[axis + 8] * scale);
}

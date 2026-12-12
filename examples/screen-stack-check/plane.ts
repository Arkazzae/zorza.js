import type { Camera, HookDesc, ViewTargetSize, ViewRect } from '../../src/index.ts';

type XYZ = readonly [number, number, number];

/** World point at plane UV (u,v) = corner + u * across + v * down. */
export interface Plane {
  readonly corner: XYZ;
  readonly across: XYZ;
  readonly down: XYZ;
}

/**
 * Map the visible area of the consuming camera to a rectangle of the destination texture.
 * Update the camera with its canvas view's width and height first. The destination camera
 * renders the image to show in that rectangle. Keep W until after interpolating across the plane.
 */
export function planeToTarget(out: Float32Array, camera: Camera, plane: Plane, target: ViewTargetSize, rect: ViewRect): void {
  if (out.length < 12 || !(rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0
    && rect.x + rect.width <= target.width && rect.y + rect.height <= target.height)) {
    throw new Error('planeToTarget requires 12 floats and an in-bounds target rectangle');
  }
  const m = camera.viewProj;
  for (let i = 0; i < 3; i++) {
    const [x, y, z] = i === 0 ? plane.corner : i === 1 ? plane.across : plane.down;
    const k = i * 4;
    for (let j = 0; j < 4; j++) {
      out[k + j] = m[j] * x + m[j + 4] * y + m[j + 8] * z + (i === 0 ? m[j + 12] : 0);
    }
    const w = out[k + 3];
    out[k] = (rect.x * w + 0.5 * rect.width * (w + out[k])) / target.width;
    out[k + 1] = (rect.y * w + 0.5 * rect.height * (w - out[k + 1])) / target.height;
  }
}

/** CPU reference for markers. Return UV outside the rectangle for a point beyond a lateral clip plane. */
export function projectPlane(cols: Float32Array, u: number, v: number) {
  const component = (k: number) => cols[k] + u * cols[k + 4] + v * cols[k + 8];
  const w = component(3), z = component(2);
  if (!(w > 0 && z >= 0 && z <= w)) return null;
  return { u: component(0) / w, v: component(1) / w, depth: z / w };
}

// The rasterizer clips the portal mesh. We still bound the division for helper lanes at the near plane.
export const portalHook: HookDesc = {
  name: 'planeProjection', surfaceFrame: true,
  params: { corner: 'vec4f', across: 'vec4f', down: 'vec4f' },
  wgsl: `fn adjustUv(u: UvHookIn) -> vec2f {
  let q = u.params.corner + u.uv.x * u.params.across + u.uv.y * u.params.down;
  return q.xy / max(q.w, 0.000001);
}`,
};

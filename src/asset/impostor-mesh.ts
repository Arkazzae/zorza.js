// The mesh a baked impostor draws on (MaterialDesc.impostor): four vertices at corners of the bounding sphere's cube,
// so the mesh box (the position dequantisation box) is that cube and an instance record gives the impostor text its
// centre and radius, and its culling bounds hold the sphere. The vertices' x and y are the quad's corners (−1 or +1
// over the radius); z alternates so the box spans the cube. The impostor text turns the quad to the camera, so the
// positions say nothing else. Its uvs are the corners in [0, 1] with v down, its normal +z.

import { fail } from '../core/assert.ts';
import { buildMesh } from './mesh-builder.ts';

/**
 * An impostor quad for a sphere (TocImpostor.center, radius in the model's units): draw it with the impostor's material
 * (`material`, an index into SceneContent.materials) as a static or a dynamic instance, placed as the model is.
 */
export function impostorQuad(name: string, center: ArrayLike<number>, radius: number, material = 0): ReturnType<typeof buildMesh> {
  if (!(Number.isFinite(radius) && radius > 0)) fail(`impostorQuad ${name}: radius ${radius} is not a positive number`);
  if (center.length < 3 || ![0, 1, 2].every((k) => Number.isFinite(center[k]))) fail(`impostorQuad ${name}: center needs 3 finite numbers`);
  const cx = center[0], cy = center[1], cz = center[2], r = radius;
  const corners = [[-1, -1, -1], [1, -1, 1], [1, 1, -1], [-1, 1, 1]];
  return buildMesh({
    name, material,
    positions: corners.flatMap(([x, y, z]) => [cx + x * r, cy + y * r, cz + z * r]),
    normals: corners.flatMap(() => [0, 0, 1]),
    uvs: corners.flatMap(([x, y]) => [x * 0.5 + 0.5, 0.5 - y * 0.5]),
    indices: [0, 1, 2, 0, 2, 3],
  });
}

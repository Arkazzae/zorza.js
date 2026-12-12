// The box mesh of the picking tests (mesh-picking.test.ts, its allocation probe, and the engine test).

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

/**
 * A 2 m box centred on the origin. Submesh 0 holds the four sides and the bottom, submesh 1 the top face (y = 1),
 * whose uv0 is ((x + 1) / 2, (z + 1) / 2) on a 4 × 4 grid of quads.
 */
export function pickBox(name = 'box'): MeshDesc {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[]): void => {
    const o = positions.length / 3;
    positions.push(...a, ...b, ...c, ...d); uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  // Counter-clockwise seen from outside.
  quad([-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]); // bottom (−y)
  quad([-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]); // +z
  quad([1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]); // −z
  quad([1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]); // +x
  quad([-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]); // −x
  const sides = indices.length;
  const g = 4, o = positions.length / 3;
  for (let j = 0; j <= g; j++) for (let i = 0; i <= g; i++) {
    const x = -1 + (2 * i) / g, z = -1 + (2 * j) / g;
    positions.push(x, 1, z); uvs.push((x + 1) / 2, (z + 1) / 2);
  }
  for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
    const a = o + j * (g + 1) + i, b = a + 1, c = a + g + 1, d = c + 1;
    indices.push(a, c, b, b, c, d); // counter-clockwise seen from +y
  }
  return buildMesh({
    name, positions, uvs, indices,
    submeshes: [{ firstIndex: 0, indexCount: sides, material: 0 }, { firstIndex: sides, indexCount: indices.length - sides, material: 0 }],
  });
}

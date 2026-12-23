// A skinned model for tests, built in the test.
import { GltfBuilder } from '../pack/fixtures.ts';

/** A strip of two joints (2 m apart) whose clip 'bend' lifts the outer one. */
export function strip(): Uint8Array {
  const g = new GltfBuilder();
  const positions: number[] = [], normals: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let i = 0; i <= 4; i++) {
    for (const z of [-0.5, 0.5]) { positions.push(i, 0, z); normals.push(0, 1, 0); joints.push(0, 1, 0, 0); weights.push(1 - i / 4, i / 4, 0, 0); }
    if (i < 4) indices.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  }
  const mesh = g.mesh({ primitives: [{
    attributes: { POSITION: g.accessor(positions, 'VEC3'), NORMAL: g.accessor(normals, 'VEC3'), JOINTS_0: g.accessor(joints, 'VEC4', { componentType: 5121 }), WEIGHTS_0: g.accessor(weights, 'VEC4') },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
  }] });
  const outer = g.node({ name: 'outer', translation: [2, 0, 0] });
  const root = g.node({ name: 'root', children: [outer] });
  const inverseBind = g.accessor([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1], 'MAT4');
  const body = g.node({ name: 'strip', mesh, skin: g.skin({ name: 'rig', joints: [root, outer], inverseBindMatrices: inverseBind }) });
  const times = g.accessor([0, 1, 2], 'SCALAR', { minMax: true });
  g.animation({ name: 'bend', samplers: [{ input: times, output: g.accessor([2, 0, 0, 2, 1, 0, 2, 3, 0], 'VEC3') }], channels: [{ sampler: 0, target: { node: outer, path: 'translation' } }] });
  g.json.asset.extras = { name: 'strip' };
  g.scene([root, body]);
  return g.glb();
}

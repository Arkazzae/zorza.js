// A probe on the edge between two faces lights its hits through the other face.
//
// A floor (y = 0, facing +y) meets a wall (x = −1, facing +x). The sun shines from behind the wall, so the wall shades
// the floor from x = −1 to 0. A probe on the edge, at (−1, 0, 0), sees the floor through itself: its downward rays
// hit the floor at distance 0, at the probe (ORIGIN_FRONT in src/gi/trace/traverse.ts). The producer lights that hit
// with a shadow ray from the hit lifted along the floor's normal (src/gi/index.ts, `lightRay` in bounce()). The lifted
// origin still lies on the wall's plane, and the shadow ray's minimum distance is `bias` (index.ts sets lightRay[7]
// once), while the core takes only hits beyond the minimum (traverse.ts). So the ray passes the wall it starts on and
// the floor point under the wall reads as sunlit. The same probe moved 2^−10 into the room reads the shaded floor, and
// nothing lies between the two positions.
//
//   node bench/gi/edge-leak.ts
//
// Prints the −Y lobes and exits 1 while the edge and the inside differ by more than 1% of the unshaded value.
import { createDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { rectangle } from './cornell-reference.ts';

const floor = { ...rectangle([-1, 0, -1], [0, 0, 2], [2, 0, 0]), albedo: [0.5, 0.5, 0.5] };
const wall = { ...rectangle([-1, 0, -1], [0, 2, 0], [0, 0, 2]), albedo: [0.5, 0.5, 0.5] };
const scene = (lo: number): DiffuseGiOptions => ({
  // Two probes along x, two along y and z; probe 0 sits at (lo − 1, lo, −0.5).
  bounds: { min: [-1 + lo, lo, -0.5], max: [1, 1, 0.5] }, size: [2, 2, 2], maxRayDistance: 8, raysPerProbe: 256,
  meshes: [floor, wall], lights: [{ kind: 'directional', direction: [1, -2, 0], intensity: 3 }],
});

/** The −Y lobe of probe 0, red channel: the floor under it as the probe sees it. */
const below = (options: DiffuseGiOptions) => createDiffuseGi(options).bake().irradiance[3 * 3];
const edge = below(scene(0)), inside = below(scene(2 ** -10)), open = below({ ...scene(0), meshes: [floor] });
console.log(`−Y lobe of the probe on the edge: ${edge.toFixed(6)}; the same probe without the wall: ${open.toFixed(6)}; `
  + `2^−10 inside, with the wall: ${inside.toFixed(6)}`);
if (Math.abs(edge - inside) > 0.01 * open) {
  console.log('The edge probe reads its floor as sunlit under the wall: the shadow ray passes the wall it starts on.');
  process.exitCode = 1;
}

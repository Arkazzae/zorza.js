// The large single-mesh fixture of the C6 timing page: a one-million-triangle terrain, 707 × 707 squares of 1 m,
// and the camera that walks across it 3 m above the ground looking along it. Near the camera the ground needs
// full detail and the far side does not, which per-instance levels cannot express: the camera stands inside the
// mesh's sphere, so a level chosen for the whole mesh from its nearest point is always the finest.
//
// The height function is here, apart from the mesh generator in fixtures.ts, so the page can place the camera
// above the ground without the mesh.
import type { ClusterLodMesh } from '../types.ts';
import { seeded } from './cameras.ts';
import type { Camera } from './scene.ts';

/** Vertices per side; (SIDE − 1)² · 2 = 999,698 triangles. */
export const TERRAIN_SIDE = 708;
/** Metres between neighbouring vertices. */
export const TERRAIN_STEP = 1;
const HALF = (TERRAIN_SIDE - 1) * TERRAIN_STEP / 2;

/** Octaves of plane waves: amplitude (m) and wavelength (m). The shortest spans 6 squares. */
const OCTAVES: readonly (readonly [number, number])[] = [[14, 320], [5, 110], [1.6, 36], [0.45, 13], [0.12, 6]];

function makeHeight(seed: number): (x: number, z: number) => number {
  const random = seeded(seed), waves: number[][] = [];
  for (const [amplitude, wavelength] of OCTAVES) {
    for (let k = 0; k < 3; k++) {
      const angle = 2 * Math.PI * random(), f = 2 * Math.PI / (wavelength * (0.8 + 0.4 * random()));
      waves.push([amplitude / 3, f * Math.cos(angle), f * Math.sin(angle), 2 * Math.PI * random()]);
    }
  }
  return (x, z) => {
    let h = 0;
    for (const [a, fx, fz, phase] of waves) h += a * Math.sin(fx * x + fz * z + phase);
    return h;
  };
}

/** Ground height in metres at (x, z), the same function the mesh samples. */
export const terrainHeight = makeHeight(0x7e44a1);

export function terrainMesh(): ClusterLodMesh {
  const n = TERRAIN_SIDE, count = n * n, positions = new Float32Array(3 * count), normals = new Float32Array(3 * count);
  const uvs = new Float32Array(2 * count), indices = new Uint32Array((n - 1) * (n - 1) * 6), h = 1e-3;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const v = j * n + i, x = i * TERRAIN_STEP - HALF, z = j * TERRAIN_STEP - HALF, y = terrainHeight(x, z);
      positions.set([x, y, z], 3 * v);
      // The normal of the height field from central differences of the height function itself.
      const dx = (terrainHeight(x + h, z) - terrainHeight(x - h, z)) / (2 * h), dz = (terrainHeight(x, z + h) - terrainHeight(x, z - h)) / (2 * h);
      const l = Math.hypot(dx, 1, dz);
      normals.set([-dx / l, 1 / l, -dz / l], 3 * v);
      uvs.set([i / (n - 1), j / (n - 1)], 2 * v);
      if (i < n - 1 && j < n - 1) {
        // Counter-clockwise seen from above (+y).
        const a = v, b = v + 1, c = v + n, d = v + n + 1;
        indices.set([a, c, b, b, c, d], 6 * (j * (n - 1) + i));
      }
    }
  }
  return { positions, normals, uvs, indices, material: 0 };
}

/**
 * The timing path: from near one corner along the diagonal, half a metre a frame, the eye 3 m (three squares)
 * above the ground and the target on the ground 150 m ahead.
 */
export function terrainCamera(t: number, width: number, height: number): Camera {
  const s = -HALF + 40 + 0.5 * t, ahead = s + 150 / Math.SQRT2, sway = 6 * Math.sin(t * 0.013);
  const ex = s + sway, ez = s - sway;
  return {
    eye: [ex, terrainHeight(ex, ez) + 3, ez], target: [ahead, terrainHeight(ahead, ahead), ahead],
    fovY: 1.0, near: 0.05, width, height,
  };
}

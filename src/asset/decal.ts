// A projected decal: the target's triangles that face an oriented box, clipped to it (Sutherland–Hodgman against
// its six planes), with uv taken across the box. For static meshes: the result holds the surface as it is now.

import { fail } from '../core/assert.ts';
import { fromEuler } from '../core/math/quat.ts';
import { triangleCorners } from './mesh-soup.ts';
import type { GeometryInput, Transform } from './model.ts';
import type { Geometry } from './primitives.ts';

/** Where the projector sits, in the space of the target's positions, and what it covers. */
export interface DecalOptions extends Pick<Transform, 'rotation' | 'quaternion'> {
  /** Centre of the projector box, in metres. */
  readonly position: ArrayLike<number>;
  /**
   * Width (the image's across), height (its up) and depth in metres, or one number for a cube. The box's axes are x,
   * y and z after `rotation`; it projects along its −z, onto faces that look towards its +z.
   */
  readonly size: number | ArrayLike<number>;
  /** Distance the decal is lifted along the surface normal, in metres, against z-fighting (default 0.002). */
  readonly offset?: number;
}

/** A polygon vertex: position in box space, then the normal in the target's space. */
type Vertex = number[];

function clip(polygon: Vertex[], axis: number, sign: number, half: number): Vertex[] {
  const out: Vertex[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const da = half - sign * a[axis], db = half - sign * b[axis];
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) {
      const t = da / (da - db);
      out.push(a.map((v, k) => v + t * (b[k] - v)));
    }
  }
  return out;
}

function three(fn: string, name: string, v: ArrayLike<number> | undefined): [number, number, number] {
  if (!v || typeof v.length !== 'number' || v.length < 3 || !Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
    fail(`${fn}: ${name} is not three finite numbers`);
  }
  return [v[0], v[1], v[2]];
}

/**
 * Projects a decal onto a static mesh: its triangles facing the box, clipped to the box. uv runs 0 to 1 across the
 * box (u along its x, v down its y, so an image stands upright), normals are the target's, and the surface is
 * lifted by `offset`. Returns null when nothing of the mesh is inside the box. Draw it with a material whose alpha
 * mode is `mask` or `blend`. Allocates.
 * @param mesh A Geometry or the arrays given to buildMesh, with or without normals. Skinned and morphed meshes are
 * refused: the decal would not follow them.
 * @throws EngineError on bad arrays or options.
 * @example
 * const mark = geometry.decal(wall, { position: [0, 1, 0], size: 0.5 });
 * if (mark !== null) buildMesh({ name: 'mark', ...mark, material: 1 });
 */
export function decal(mesh: GeometryInput, options: DecalOptions): Geometry | null {
  const fn = 'decal';
  const corners = triangleCorners(fn, mesh);
  const skin = mesh as { joints?: unknown; weights?: unknown; morph?: unknown; morphTargets?: unknown };
  if (skin.joints !== undefined || skin.weights !== undefined || skin.morph !== undefined || skin.morphTargets !== undefined) {
    fail(`${fn}: the mesh is skinned or morphed; decals are for static meshes`);
  }
  const p = mesh.positions, normals = mesh.normals;
  if (normals !== undefined && normals.length !== p.length) fail(`${fn}: mesh.normals has ${normals.length} numbers, expected ${p.length}`);
  if (options === null || typeof options !== 'object') fail(`${fn}: options are position, size and optionally rotation`);
  const centre = three(fn, 'position', options.position);
  const size = three(fn, 'size', typeof options.size === 'number' ? [options.size, options.size, options.size] : options.size);
  if (!size.every(s => s > 0)) fail(`${fn}: size is [${size.join(', ')}], not positive`);
  const offset = options.offset ?? 0.002;
  if (!(Number.isFinite(offset) && offset >= 0)) fail(`${fn}: offset is ${offset}, not a finite number of at least 0`);
  if (options.rotation !== undefined && options.quaternion !== undefined) fail(`${fn}: give rotation or quaternion, not both`);
  const q = new Float64Array([0, 0, 0, 1]);
  if (options.quaternion !== undefined) {
    const v = options.quaternion, length = Math.hypot(v[0], v[1], v[2], v[3]);
    if (!(length > 0 && length < Infinity)) fail(`${fn}: quaternion is not four finite numbers with a length`);
    q.set([v[0] / length, v[1] / length, v[2] / length, v[3] / length]);
  } else if (options.rotation !== undefined) {
    const e = options.rotation as ArrayLike<number> & { 3?: unknown };
    const [x, y, z] = three(fn, 'rotation', e);
    fromEuler(q, x, y, z, typeof e[3] === 'string' ? e[3] as Parameters<typeof fromEuler>[4] : 'XYZ');
  }
  // The box's axes in the mesh's space: the columns of the rotation.
  const [qx, qy, qz, qw] = q;
  const axes = [
    [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qw * qz), 2 * (qx * qz - qw * qy)],
    [2 * (qx * qy - qw * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qw * qx)],
    [2 * (qx * qz + qw * qy), 2 * (qy * qz - qw * qx), 1 - 2 * (qx * qx + qy * qy)],
  ];
  const facing = axes[2];
  const positions: number[] = [], out: number[] = [], uvs: number[] = [];
  for (let t = 0; t < corners.length; t += 3) {
    const [a, b, c] = [corners[t], corners[t + 1], corners[t + 2]].map(i => 3 * i);
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const face = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const length = Math.hypot(face[0], face[1], face[2]);
    // Faces turned away or edge on get nothing: the image would smear along them.
    if (!(face[0] * facing[0] + face[1] * facing[1] + face[2] * facing[2] > length * 1e-4)) continue;
    let polygon: Vertex[] = [a, b, c].map(i => {
      const x = p[i] - centre[0], y = p[i + 1] - centre[1], z = p[i + 2] - centre[2];
      const local = axes.map(axis => x * axis[0] + y * axis[1] + z * axis[2]);
      return normals === undefined ? [...local, face[0] / length, face[1] / length, face[2] / length]
        : [...local, normals[i], normals[i + 1], normals[i + 2]];
    });
    for (let axis = 0; axis < 3 && polygon.length > 0; axis++) {
      polygon = clip(clip(polygon, axis, 1, size[axis] / 2), axis, -1, size[axis] / 2);
    }
    for (let k = 1; k + 1 < polygon.length; k++) {
      const fan = [polygon[0], polygon[k], polygon[k + 1]];
      // A triangle only touching a side of the box leaves slivers with no area.
      const e = [0, 1, 2].map(i => fan[1][i] - fan[0][i]), f = [0, 1, 2].map(i => fan[2][i] - fan[0][i]);
      if (Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]) <= 1e-12 * size[0] * size[1]) continue;
      for (const v of fan) {
        const n = Math.hypot(v[3], v[4], v[5]) || 1;
        for (let i = 0; i < 3; i++) {
          positions.push(centre[i] + axes[0][i] * v[0] + axes[1][i] * v[1] + axes[2][i] * v[2] + (v[3 + i] / n) * offset);
          out.push(v[3 + i] / n);
        }
        uvs.push(v[0] / size[0] + 0.5, 0.5 - v[1] / size[1]);
      }
    }
  }
  if (positions.length === 0) return null;
  return {
    positions: Float32Array.from(positions), normals: Float32Array.from(out), uvs: Float32Array.from(uvs),
    indices: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i), groups: [],
  };
}

// Normal cones for backface culling of whole clusters (experiment, plan 0.9.0 V3). The record with the decision is
// docs/development/experiments/cone-culling.md. Pure functions: nothing here is part of the engine.
import type { ClusterMesh } from '../../src/cluster-lod/index.ts';
import { meshIndices } from '../../src/cluster-lod/mesh.ts';
import type { ClusterDraws } from '../../src/render/cluster-draws.ts';
import { createDrawList, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE,
  pushDraw, type DrawList } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { STRETCH_FLOATS, TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import type { GeometryTable } from '../../src/render/meshes.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';

/** Per cluster: sphere centre and radius, cone axis, cosine and sine of its half angle. */
export const CONE_FLOATS = 9;

/**
 * The bounds of every cluster's triangles and of their geometric normals, from the quantised positions the GPU draws.
 * A cluster whose normals spread over a half space or more gets cosine −1 and is never culled.
 */
export function clusterCones(mesh: ClusterMesh): Float64Array {
  const c = mesh.clusterLod!.clusters, pool = meshIndices(mesh), lo = mesh.aabbMin, hi = mesh.aabbMax;
  const q = new Uint16Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength / 2);
  const out = new Float64Array(CONE_FLOATS * c.length / 4);
  const at = (v: number, a: number) => lo[a] + q[12 * v + a] / 65535 * (hi[a] - lo[a]);
  for (let k = 0; k < c.length / 4; k++) {
    const first = c[4 * k + 2], end = first + c[4 * k + 3];
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], sum = [0, 0, 0];
    const normals: number[] = [];
    for (let t = first; t < end; t += 3) {
      const p = [0, 1, 2].map(i => [at(pool[t + i], 0), at(pool[t + i], 1), at(pool[t + i], 2)]);
      for (const v of p) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], v[a]); max[a] = Math.max(max[a], v[a]); }
      const u = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]], w = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
      const x = u[1] * w[2] - u[2] * w[1], y = u[2] * w[0] - u[0] * w[2], z = u[0] * w[1] - u[1] * w[0], l = Math.hypot(x, y, z);
      // A triangle without area draws nothing from either side.
      if (l === 0) continue;
      normals.push(x / l, y / l, z / l);
      sum[0] += x / l; sum[1] += y / l; sum[2] += z / l;
    }
    const l = Math.hypot(sum[0], sum[1], sum[2]), axis = sum.map(v => v / (l || 1));
    let cos = l > 0 ? 1 : -1;
    for (let i = 0; i < normals.length; i += 3) {
      cos = Math.min(cos, normals[i] * axis[0] + normals[i + 1] * axis[1] + normals[i + 2] * axis[2]);
    }
    // Widened by the rounding of the test itself.
    cos = cos > 1e-4 ? cos - 1e-6 : -1;
    out.set([(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2,
      Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 * (1 + 1e-6), axis[0], axis[1], axis[2], cos,
      cos > 0 ? Math.sqrt(1 - cos * cos) : 1], CONE_FLOATS * k);
  }
  return out;
}

/**
 * Whether every triangle of cluster k faces away from `eye`, given in the instance's object space: the eye's offset
 * rotated back and divided by the axis scales. Facing does not change under that division, mirrored or stretched:
 * a world normal is the object normal through the inverse transpose, so dot(N, P − E) = dot(n, p − e).
 */
export function facesAway(cones: Float64Array, k: number, eye: ArrayLike<number>): boolean {
  const o = CONE_FLOATS * k, cos = cones[o + 7];
  if (cos <= 0) return false;
  const x = cones[o] - eye[0], y = cones[o + 1] - eye[1], z = cones[o + 2] - eye[2];
  // Along the axis and across it. The smallest dot(n, centre − eye) over the cone is t·cos − s·sin, and a point of
  // the cluster lies within the radius of the centre.
  const t = x * cones[o + 4] + y * cones[o + 5] + z * cones[o + 6], s = Math.sqrt(Math.max(0, x * x + y * y + z * z - t * t));
  return t * cos - s * cones[o + 8] >= cones[o + 3];
}

/** {@link facesAway} under an orthographic camera, for a unit view direction in object space. */
export function facesAlong(cones: Float64Array, k: number, direction: ArrayLike<number>): boolean {
  const o = CONE_FLOATS * k;
  return cones[o + 7] > 0 &&
    direction[0] * cones[o + 4] + direction[1] * cones[o + 5] + direction[2] * cones[o + 6] >= cones[o + 8];
}

const eye = [0, 0, 0], local = [0, 0, 0];

/** The camera in the object space of instance h: the eye, or the unit view direction of an orthographic camera. */
export function objectView(set: Pick<DynamicSet, 'transforms' | 'st'>, h: number, camera: Camera): number[] {
  const tr = set.transforms, o = h * TRANSFORM_FLOATS, s = tr[o + 3], st = set.st;
  const r = st?.capable[h] ? st.ratios : undefined, j = h * STRETCH_FLOATS;
  const ortho = camera.projection === 'orthographic', v = camera.view;
  const x = ortho ? -v[2] : camera.position[0] - tr[o], y = ortho ? -v[6] : camera.position[1] - tr[o + 1];
  const z = ortho ? -v[10] : camera.position[2] - tr[o + 2];
  const a = -tr[o + 4], b = -tr[o + 5], c = -tr[o + 6], d = tr[o + 7];
  const u = 2 * (b * z - c * y), m = 2 * (c * x - a * z), w = 2 * (a * y - b * x);
  eye[0] = (x + d * u + b * w - c * m) / (s * (r?.[j] ?? 1));
  eye[1] = (y + d * m + c * u - a * w) / (s * (r?.[j + 1] ?? 1));
  eye[2] = (z + d * w + a * m - b * u) / (s * (r?.[j + 2] ?? 1));
  if (ortho) {
    const l = Math.hypot(eye[0], eye[1], eye[2]);
    for (let i = 0; i < 3; i++) local[i] = eye[i] / l;
    return local;
  }
  return eye;
}

/**
 * Takes the clusters that face away out of the ranges a cluster cut left in the draw list, one instance at a time,
 * for the one mesh it was made for. Draws of double-sided materials and the whole-mesh draw stay as they are.
 */
export function createConeCulling(mesh: ClusterMesh): {
  readonly stats: { tested: number; culled: number; triangles: number; draws: number };
  apply(set: DynamicSet, geometry: GeometryTable, camera: Camera): void;
} {
  const cones = clusterCones(mesh), c = mesh.clusterLod!.clusters, source = mesh.submeshes[0].indexCount;
  const clusterAt = new Int32Array(mesh.indices.byteLength / (mesh.indexFormat === 'uint16' ? 2 : 4)).fill(-1);
  for (let k = 0; k < c.length / 4; k++) clusterAt[c[4 * k + 2]] = k;
  const stats = { tested: 0, culled: 0, triangles: 0, draws: 0 };
  let spare: DrawList = createDrawList(0);
  return {
    stats,
    apply(set, geometry, camera) {
      const list = set.list, src = list.data, ortho = camera.projection === 'orthographic';
      // A draw splits into at most one range per cluster and instance.
      let most = 0;
      for (let i = 0; i < list.count; i++) {
        most += Math.max(1, list.ranges![2 * i + 1] / 3) * src[i * DRAW_FIELDS + D_INSTANCE_COUNT];
      }
      if (spare.capacity < most) {
        spare = createDrawList(most * 2);
        spare.ranges = new Uint32Array(4 * most);
      }
      const out = spare;
      out.count = stats.tested = stats.culled = stats.triangles = 0;
      const emit = (o: number, first: number, n: number, start: number, count: number): void => {
        out.ranges![2 * out.count] = start;
        out.ranges![2 * out.count + 1] = count;
        pushDraw(out, src[o + D_PIPELINE], src[o + D_BIND_GROUP], src[o + D_GEOMETRY], first, n);
        stats.triangles += count / 3 * n;
      };
      const glass = set.glassStart, opaque = set.opaqueEnd;
      for (let i = 0; i <= list.count; i++) {
        if (i === glass) set.glassStart = out.count;
        if (i === opaque) set.opaqueEnd = out.count;
        if (i === list.count) break;
        const o = i * DRAW_FIELDS, geo = src[o + D_GEOMETRY], base = geometry.firstIndex[geo];
        const start = list.ranges![2 * i], count = list.ranges![2 * i + 1];
        const first = src[o + D_FIRST_INSTANCE], n = src[o + D_INSTANCE_COUNT];
        // Odd variants cull no face (forward-variants.ts variantOf).
        if (geometry.mesh[geo] !== 0 || start - base < source || (src[o + D_PIPELINE] & 1) !== 0) {
          emit(o, first, n, start, count);
          continue;
        }
        for (let j = first; j < first + n; j++) {
          const view = objectView(set, set.itemInstance[set.drawOrder[j]], camera);
          let run = start, length = 0;
          for (let at = start; at < start + count;) {
            const k = clusterAt[at - base], size = c[4 * k + 3];
            stats.tested++;
            if (ortho ? facesAlong(cones, k, view) : facesAway(cones, k, view)) {
              stats.culled += size / 3;
              if (length) emit(o, j, 1, run, length);
              length = 0;
            } else {
              if (!length) run = at;
              length += size;
            }
            at += size;
          }
          if (length) emit(o, j, 1, run, length);
        }
      }
      stats.draws = out.count;
      spare = list;
      set.list = out;
    },
  };
}

/** Runs `culling` after every cut of a scene's {@link ClusterDraws}. */
export function cullAfterCuts(draws: ClusterDraws, culling: ReturnType<typeof createConeCulling>): void {
  const prepare = draws.prepare.bind(draws);
  draws.prepare = (set, geometry, camera, ...rest) => {
    prepare(set, geometry, camera, ...rest);
    culling.apply(set, geometry, camera);
  };
}

// What `zorzajs fbx` and the USD experiment (examples/fbx-usd-experiment) share: a scene under construction, polygon
// meshes built into engine meshes, small quaternion math in float64, and the way out through `exportGltf`. No Node
// code: the experiment's page loads it.

import { fail } from '../../src/core/assert.ts';
import { checkTriangles, checkVertices, Losses, type ExchangeLoss, type Limits } from '../../src/exchange/common.ts';
import { buildRaw } from '../../src/exchange/content.ts';
import { exportGltf, type GltfExportInput, type GltfNode } from '../../src/exchange/gltf-export.ts';
import { triangulatePolygon } from '../../src/exchange/polygon.ts';
import type { MaterialDesc, MeshDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';

/** @experimental */
export interface Converted {
  readonly input: GltfExportInput;
  readonly losses: readonly ExchangeLoss[];
}

/** @experimental */
export class SceneOut {
  readonly losses: Losses;
  readonly nodes: (GltfNode & { id: number })[] = [];
  readonly meshes: MeshDesc[] = [];
  readonly materials: MaterialDesc[] = [];
  readonly textures: TextureDesc[] = [];
  private fallback = -1;
  private vertices = 0;
  private triangles = 0;

  constructor(losses: Losses = new Losses()) {
    this.losses = losses;
  }

  /** The limits hold for the scene as a whole: many models may each take a copy of one geometry. */
  count(fn: string, mesh: MeshDesc, limits: Limits): void {
    let indices = 0;
    for (const s of mesh.submeshes) indices += s.indexCount;
    checkVertices(fn, this.vertices += mesh.vertexCount, limits, `the scene at mesh '${mesh.name}'`);
    checkTriangles(fn, this.triangles += indices / 3, limits, `the scene at mesh '${mesh.name}'`);
  }

  node(node: Omit<GltfNode, 'id'>): number {
    const id = this.nodes.length;
    this.nodes.push({ ...node, id });
    return id;
  }

  /** The material of faces that name none. */
  defaultMaterial(): number {
    if (this.fallback < 0) this.fallback = this.materials.push({ name: 'default', color: [0.8, 0.8, 0.8] }) - 1;
    return this.fallback;
  }

  converted(): Converted {
    return {
      input: { nodes: this.nodes, meshes: this.meshes, materials: this.materials, textures: this.textures },
      losses: this.losses.list(),
    };
  }
}

/** @experimental The converted scene as one .glb, with what the glTF writer left out added to the losses. */
export function toGlb(converted: Converted): { glb: Uint8Array; losses: ExchangeLoss[] } {
  const out = exportGltf(converted.input);
  return { glb: out.files[0].bytes, losses: [...converted.losses, ...out.losses] };
}

/** @experimental One polygon mesh as a file holds it: corners in face order. Attributes are per corner, already looked up. */
export interface PolygonMesh {
  readonly name: string;
  /** x, y, z per point. */
  readonly points: ArrayLike<number>;
  readonly faceSizes: ArrayLike<number>;
  /** The point of each corner. */
  readonly corners: ArrayLike<number>;
  readonly normals?: ArrayLike<number>;
  /** Origin top left, as glTF has it. */
  readonly uvs?: ArrayLike<number>;
  /** Linear RGBA. */
  readonly colors?: ArrayLike<number>;
  /** Material index of each face. */
  readonly faceMaterials: ArrayLike<number>;
  /** Faces are clockwise in the file. */
  readonly flip?: boolean;
}

/** Corners above which a polygon is never ear clipped, and the sum of corners³ that ear clipping may cost in all. */
const EAR_CORNERS = 1024;
/** @experimental */
export const EAR_WORK = 2e9;

/** Whether `triangulatePolygon` cuts the ring as a fan at once: the same plane and turn test as there. */
function turnsOneWay(points: ArrayLike<number>, ring: readonly number[]): boolean {
  const n = ring.length;
  const normal = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const a = ring[i] * 3, b = ring[(i + 1) % n] * 3;
    normal[0] += (points[a + 1] - points[b + 1]) * (points[a + 2] + points[b + 2]);
    normal[1] += (points[a + 2] - points[b + 2]) * (points[a] + points[b]);
    normal[2] += (points[a] - points[b]) * (points[a + 1] + points[b + 1]);
  }
  const [ax, ay, az] = normal.map(Math.abs);
  let u = 0, v = 1, sign = normal[2];
  if (ax > ay && ax > az) { u = 1; v = 2; sign = normal[0]; } else if (ay > az) { u = 2; v = 0; sign = normal[1]; }
  if (sign < 0) [u, v] = [v, u];
  for (let i = 0; i < n; i++) {
    const a = ring[i] * 3, b = ring[(i + 1) % n] * 3, c = ring[(i + 2) % n] * 3;
    if (!((points[b + u] - points[a + u]) * (points[c + v] - points[a + v]) - (points[b + v] - points[a + v]) * (points[c + u] - points[a + u]) >= 0)) return false;
  }
  return true;
}

/** @experimental What ear clipping may still cost over all meshes of one file: a shared object, spent by buildPolygons. */
export interface EarBudget { left: number }

/** @experimental Splits vertices where corner attributes differ, triangulates, and makes a submesh per material. */
export function buildPolygons(
  fn: string, mesh: PolygonMesh, limits: Limits, losses: Losses, budget: EarBudget = { left: EAR_WORK },
): MeshDesc | null {
  const { points, faceSizes, corners, normals, uvs, colors } = mesh;
  const pointCount = Math.floor(points.length / 3);
  checkVertices(fn, pointCount, limits, mesh.name);
  const vertexOf = new Map<string, number>();
  const positions: number[] = [], outNormals: number[] = [], outUvs: number[] = [], outColors: number[] = [];
  const parts = new Map<number, number[]>();
  const vertex = (c: number): number => {
    const p = corners[c];
    let key = `${p}`;
    if (normals) key += `/${normals[c * 3]},${normals[c * 3 + 1]},${normals[c * 3 + 2]}`;
    if (uvs) key += `/${uvs[c * 2]},${uvs[c * 2 + 1]}`;
    if (colors) key += `/${colors[c * 4]},${colors[c * 4 + 1]},${colors[c * 4 + 2]},${colors[c * 4 + 3]}`;
    let v = vertexOf.get(key);
    if (v === undefined) {
      v = vertexOf.size;
      checkVertices(fn, v + 1, limits, mesh.name);
      vertexOf.set(key, v);
      for (let k = 0; k < 3; k++) positions.push(points[p * 3 + k]);
      if (normals) for (let k = 0; k < 3; k++) outNormals.push(normals[c * 3 + k]);
      if (uvs) outUvs.push(uvs[c * 2], uvs[c * 2 + 1]);
      if (colors) for (let k = 0; k < 4; k++) outColors.push(Math.min(1, Math.max(0, colors[c * 4 + k])));
    }
    return v;
  };
  let at = 0, triangles = 0;
  const ring: number[] = [], cut: number[] = [];
  for (let f = 0; f < faceSizes.length; f++) {
    const n = faceSizes[f];
    if (!(Number.isInteger(n) && n >= 0 && at + n <= corners.length)) fail(`${fn}: mesh '${mesh.name}': face ${f} runs past the corners`);
    for (let c = at; c < at + n; c++) {
      if (!(corners[c] >= 0 && corners[c] < pointCount)) fail(`${fn}: mesh '${mesh.name}': point ${corners[c]} of ${pointCount}`);
    }
    if (n < 3) {
      losses.add(`mesh '${mesh.name}'.faces`, 'a face with fewer than three corners was dropped');
    } else {
      checkTriangles(fn, triangles += n - 2, limits, mesh.name);
      ring.length = cut.length = 0;
      for (let k = 0; k < n; k++) ring.push(corners[at + k]);
      let fan = false;
      if (n > 4 && !turnsOneWay(points, ring)) {
        // Ear clipping can take corners³ steps, so a file may not ask for any amount of it.
        const cost = n * n * n;
        if (n > EAR_CORNERS || cost > budget.left) fan = true; else budget.left -= cost;
      }
      if (fan) {
        for (let k = 1; k + 1 < n; k++) cut.push(0, k, k + 1);
        losses.add(`mesh '${mesh.name}'.faces`, 'a polygon that is not convex was cut as a fan: too many corners to cut it exactly');
      } else if (!triangulatePolygon(points, ring, cut)) losses.add(`mesh '${mesh.name}'.faces`, 'a polygon that is not simple was cut as a fan');
      const material = mesh.faceMaterials[f];
      let part = parts.get(material);
      if (!part) parts.set(material, part = []);
      for (let t = 0; t < cut.length; t += 3) {
        const a = vertex(at + cut[t]), b = vertex(at + cut[t + 1]), c = vertex(at + cut[t + 2]);
        if (mesh.flip) part.push(a, c, b); else part.push(a, b, c);
      }
    }
    at += n;
  }
  if (triangles === 0) return null;
  const indices = new Uint32Array(triangles * 3);
  const submeshes: { firstIndex: number; indexCount: number; material: number }[] = [];
  let first = 0;
  for (const [material, list] of parts) {
    indices.set(list, first);
    submeshes.push({ firstIndex: first, indexCount: list.length, material });
    first += list.length;
  }
  return buildRaw(fn, {
    name: mesh.name, positions: Float32Array.from(positions), indices, submeshes,
    ...(normals ? { normals: Float32Array.from(outNormals) } : {}),
    ...(uvs ? { uvs: Float32Array.from(outUvs) } : {}),
    ...(colors ? { colors: Float32Array.from(outColors) } : {}),
  }, { unit: 1, zUp: false }, losses);
}

/** @experimental */
export type Vec3 = [number, number, number];
/** @experimental */
export type Quat = [number, number, number, number];

/** @experimental */
export function quatMul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** @experimental Euler angles in degrees; the first letter of `order` is the axis rotated about first. */
export function eulerQuat(degrees: ArrayLike<number>, order: string): Quat {
  let out: Quat = [0, 0, 0, 1];
  for (const letter of order) {
    const axis = 'XYZ'.indexOf(letter);
    const half = (degrees[axis] * Math.PI) / 360;
    const q: Quat = [0, 0, 0, Math.cos(half)];
    q[axis] = Math.sin(half);
    out = quatMul(q, out);
  }
  return out;
}

/** @experimental */
export function rotate(q: Quat, v: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx];
}

/** @experimental Bytes a converter accepts for a texture: PNG or JPEG, by their first bytes. */
export function imageType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg' : null;
}

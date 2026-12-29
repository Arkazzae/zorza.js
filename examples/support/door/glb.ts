// A small GLB writer for the door scene: meshes of quads, and the nodes, materials and extensions given as glTF JSON.

import { glbFromGltf } from '../../../src/pack/index.ts';

export type Vec3 = [number, number, number];

export interface Quads { positions: number[]; normals: number[]; indices: number[] }

export const quads = (): Quads => ({ positions: [], normals: [], indices: [] });

/** The quad corner, corner + u, corner + u + v, corner + v, front facing u × v. */
export function quad(to: Quads, corner: Vec3, u: Vec3, v: Vec3): void {
  const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const length = Math.hypot(...n), base = to.positions.length / 3;
  for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    for (let k = 0; k < 3; k++) to.positions.push(corner[k] + u[k] * a + v[k] * b);
    to.normals.push(n[0] / length, n[1] / length, n[2] / length);
  }
  to.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** The six faces of the box from `lo` to `hi`, facing out. */
export function boxQuads(lo: Vec3, hi: Vec3): Quads {
  const to = quads(), [x, y, z] = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  quad(to, [lo[0], lo[1], hi[2]], [x, 0, 0], [0, y, 0]);
  quad(to, [hi[0], lo[1], lo[2]], [-x, 0, 0], [0, y, 0]);
  quad(to, lo, [0, 0, z], [0, y, 0]);
  quad(to, [hi[0], lo[1], hi[2]], [0, 0, -z], [0, y, 0]);
  quad(to, [lo[0], hi[1], hi[2]], [x, 0, 0], [0, 0, -z]);
  quad(to, lo, [x, 0, 0], [0, 0, z]);
  return to;
}

/** A GLB of `meshes` (one list of primitives each), with everything else of the document taken from `gltf`. */
export function writeGlb(meshes: readonly { name: string; primitives: readonly { quads: Quads; material: number }[] }[],
  gltf: Record<string, unknown>, extra: readonly Float32Array[] = []): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const bufferViews: object[] = [], accessors: object[] = [];
  let length = 0;
  const accessor = (values: ArrayLike<number>, type: string, size: number, index = false): number => {
    const data = index ? Uint16Array.from(values) : Float32Array.from(values);
    const padded = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
    padded.set(new Uint8Array(data.buffer));
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: data.byteLength });
    chunks.push(padded);
    length += padded.length;
    const list = Array.from(values);
    const bound = (pick: (...v: number[]) => number): number[] =>
      Array.from({ length: size }, (_, k) => pick(...list.filter((_, i) => i % size === k)));
    accessors.push({
      bufferView: bufferViews.length - 1, componentType: index ? 5123 : 5126, count: list.length / size, type,
      ...(index ? {} : { min: bound(Math.min), max: bound(Math.max) }),
    });
    return accessors.length - 1;
  };
  // `extra` holds the translations of EXT_mesh_gpu_instancing nodes; they take the first accessors, in order.
  for (const values of extra) accessor(values, 'VEC3', 3);
  const json = {
    ...gltf,
    meshes: meshes.map((mesh) => ({
      name: mesh.name,
      primitives: mesh.primitives.map(({ quads: q, material }) => ({
        attributes: { POSITION: accessor(q.positions, 'VEC3', 3), NORMAL: accessor(q.normals, 'VEC3', 3) },
        indices: accessor(q.indices, 'SCALAR', 1, true), material,
      })),
    })),
    accessors, bufferViews,
    buffers: [{ uri: 'door.bin', byteLength: length }],
  };
  const bytes = new Uint8Array(length);
  chunks.reduce((at, c) => (bytes.set(c, at), at + c.length), 0);
  return glbFromGltf(JSON.stringify(json), { resolve: () => bytes });
}

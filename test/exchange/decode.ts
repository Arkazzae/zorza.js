// The §5 static layout read back by hand, so that the tests do not check the exchange code with itself.

import assert from 'node:assert/strict';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

export interface Decoded { positions: number[][]; normals: number[][]; uvs: number[][]; colors: number[][]; indices: number[] }

export function decode(m: MeshDesc): Decoded {
  const view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const out: Decoded = { positions: [], normals: [], uvs: [], colors: [], indices: [] };
  for (let v = 0; v < m.vertexCount; v++) {
    const o = v * 24;
    out.positions.push([0, 1, 2].map((c) => m.aabbMin[c] + view.getUint16(o + c * 2, true) / 65535 * (m.aabbMax[c] - m.aabbMin[c])));
    let x = view.getInt16(o + 8, true) / 32767, y = view.getInt16(o + 10, true) / 32767;
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) [x, y] = [(1 - Math.abs(y)) * (x >= 0 ? 1 : -1), (1 - Math.abs(x)) * (y >= 0 ? 1 : -1)];
    const l = Math.hypot(x, y, z);
    out.normals.push([x / l, y / l, z / l]);
    out.uvs.push([0, 1].map((c) => m.uvMin[c] + view.getUint16(o + 16 + c * 2, true) / 65535 * (m.uvMax[c] - m.uvMin[c])));
    if (m.vertexColors) out.colors.push([0, 1, 2, 3].map((c) => m.vertices[o + 20 + c] / 255));
  }
  const size = m.indexFormat === 'uint32' ? 4 : 2;
  const indices = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  for (let i = 0; i < m.indices.length / size; i++) out.indices.push(size === 4 ? indices.getUint32(i * 4, true) : indices.getUint16(i * 2, true));
  return out;
}

export function close(actual: ArrayLike<number> | number[][], expected: number[] | number[][], tolerance = 1e-4, what = 'value'): void {
  const a = (Array.from(actual as number[]) as unknown[]).flat() as number[], e = (expected as unknown[]).flat() as number[];
  assert.equal(a.length, e.length, `${what}: length`);
  a.forEach((v, i) => assert.ok(Math.abs(v - e[i]) <= tolerance, `${what}[${i}]: ${v}, expected ${e[i]}`));
}

/** The corner positions of every triangle, in index order. */
export function corners(d: Decoded): number[][] {
  return d.indices.map((i) => d.positions[i]);
}

/** The sum of the triangles' cross products: the area vector of a flat polygon, twice its size. */
export function areaVector(d: Decoded): number[] {
  const out = [0, 0, 0];
  for (let t = 0; t < d.indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => d.positions[d.indices[t + k]]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    out[0] += u[1] * v[2] - u[2] * v[1];
    out[1] += u[2] * v[0] - u[0] * v[2];
    out[2] += u[0] * v[1] - u[1] * v[0];
  }
  return out;
}

export const png = (colorType: number): Uint8Array => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  b[24] = 8;
  b[25] = colorType;
  return b;
};

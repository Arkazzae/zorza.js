// zorzajs/wireframe: the edges of a mesh's triangles as line segments, for scene.createLines. Nothing of the engine
// loads it, and drawing is the lines' own.
import { fail } from '../core/assert.ts';
import { decodeVertices } from './vertex-layout.ts';
import type { LinesDesc } from './lines.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';

/** The geometry of a wireframe: what LinesDesc needs beyond its looks. */
export type Wireframe = Pick<LinesDesc, 'kind' | 'positions' | 'indices'>;

/**
 * The edges of `mesh`, each once, in the mesh's own space: spread it into scene.createLines with a colour and a width,
 * and place the set with LineSet.setWorld. An edge between two places is one, also where a seam gives it two pairs of
 * vertices. A skinned or morphed mesh is drawn as it rests.
 */
export function wireframeLines(mesh: MeshDesc): Wireframe {
  const where = `wireframeLines: mesh '${mesh.name}'`;
  const { vertexCount: n, layout } = mesh;
  if (layout !== 'static' && layout !== 'skinned') fail(`${where} has the ${String(layout)} vertex layout, which is not supported`);
  const positions = decodeVertices(layout, mesh.vertices, n, mesh.aabbMin, mesh.aabbMax, mesh.uvMin, mesh.uvMax).positions;
  const size = mesh.indexFormat === 'uint16' ? 2 : 4;
  const bytes = mesh.indices.byteOffset % size === 0 ? mesh.indices : mesh.indices.slice();
  const source = size === 2 ? new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2) : new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  // The first vertex at each place stands for all of them.
  const first = new Uint32Array(n), places = new Map<string, number>();
  for (let v = 0; v < n; v++) {
    const key = `${positions[v * 3]} ${positions[v * 3 + 1]} ${positions[v * 3 + 2]}`;
    let at = places.get(key);
    if (at === undefined) places.set(key, at = v);
    first[v] = at;
  }
  const seen = new Set<number>(), edges: number[] = [];
  for (const [s, sub] of mesh.submeshes.entries()) {
    const base = sub.baseVertex ?? 0, end = sub.firstIndex + sub.indexCount - sub.indexCount % 3;
    if (!(sub.firstIndex >= 0 && end <= source.length)) fail(`${where} submesh ${s}: index range out of bounds`);
    for (let t = sub.firstIndex; t < end; t += 3) {
      for (let k = 0; k < 3; k++) {
        const i = source[t + k] + base, j = source[t + (k + 1) % 3] + base;
        if (!(i < n && j < n)) fail(`${where} submesh ${s}: an index reaches past the ${n} vertices`);
        const a = first[i], b = first[j];
        if (a === b) continue;
        const key = a < b ? a * n + b : b * n + a;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push(a, b);
      }
    }
  }
  return { kind: 'segments', positions, indices: Uint32Array.from(edges) };
}

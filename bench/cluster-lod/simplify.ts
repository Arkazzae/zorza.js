import { lockedVertices, triangleKey, triangleNormal, uvArea, type Triangle } from './geometry.ts';
import type { ClusterLodMesh } from './types.ts';

interface Candidate {
  readonly remove: number;
  readonly keep: number;
  readonly cost: number;
}

function neighbours(vertex: number, faces: ReadonlySet<number>, triangles: readonly (Triangle | null)[]): Set<number> {
  const values = new Set<number>();
  for (const id of faces) for (const v of triangles[id]!) if (v !== vertex) values.add(v);
  return values;
}

/** End-point collapses change indices only. Every surviving vertex retains its source UV and normal. */
export function simplify(
  mesh: ClusterLodMesh, source: readonly Triangle[], seams: ReadonlySet<number>, target: number, maxError: number,
): { indices: Uint32Array; error: number } {
  const locked = lockedVertices(source, seams);
  const triangles: (Triangle | null)[] = source.slice();
  const incidence = new Map<number, Set<number>>();
  const keys = new Map<string, number>();
  const collapsedTo = new Map<number, number>();
  const clusters = new Map<number, readonly number[]>();
  const p = mesh.positions;
  let remaining = source.length;

  for (let id = 0; id < triangles.length; id++) {
    const tri = source[id];
    keys.set(triangleKey(...tri), id);
    for (const v of tri) {
      let faces = incidence.get(v);
      if (faces === undefined) incidence.set(v, faces = new Set());
      faces.add(id);
    }
  }

  function collapse(remove: number, keep: number): boolean {
    const from = incidence.get(remove), to = incidence.get(keep);
    if (from === undefined || to === undefined) return false;
    const support = new Set<number>();
    for (const id of from) {
      if (!to.has(id)) continue;
      const other = triangles[id]!.find(v => v !== remove && v !== keep)!;
      support.add(other);
    }
    // The link condition preserves the indexed manifold. A patch border or seam never loses a vertex.
    if (support.size !== 2) return false;
    const adjacent = neighbours(keep, to, triangles);
    for (const v of neighbours(remove, from, triangles)) if (adjacent.has(v) && !support.has(v)) return false;

    const replacements = new Map<number, Triangle | null>();
    for (const id of from) {
      if (to.has(id)) { replacements.set(id, null); continue; }
      const old = triangles[id]!;
      const tri: Triangle = [old[0] === remove ? keep : old[0], old[1] === remove ? keep : old[1], old[2] === remove ? keep : old[2]];
      if (keys.has(triangleKey(...tri))) return false;
      const n = triangleNormal(p, ...old), m = triangleNormal(p, ...tri);
      if (!(n[0] * m[0] + n[1] * m[1] + n[2] * m[2] > 0)) return false;
      if (Math.sign(uvArea(mesh.uvs, ...old)) !== Math.sign(uvArea(mesh.uvs, ...tri))) return false;
      replacements.set(id, tri);
    }
    // Do not collapse the last local support. Each removed face maps to an edge in a surviving face.
    if (remaining <= 2 || replacements.size === 2 && to.size === 2) return false;

    for (const [id, tri] of replacements) {
      const old = triangles[id]!;
      keys.delete(triangleKey(...old));
      for (const v of old) incidence.get(v)!.delete(id);
      triangles[id] = tri;
      if (tri === null) remaining--;
      else {
        keys.set(triangleKey(...tri), id);
        for (const v of tri) incidence.get(v)!.add(id);
      }
    }
    incidence.delete(remove);
    collapsedTo.set(remove, keep);
    return true;
  }

  function bounds(v: number): readonly number[] {
    const inherited = clusters.get(v);
    if (inherited !== undefined) return inherited;
    const o = v * 3;
    return [p[o], p[o + 1], p[o + 2], p[o], p[o + 1], p[o + 2]];
  }

  function cost(remove: number, keep: number): number {
    const box = bounds(remove), o = keep * 3;
    const x = Math.max(Math.abs(box[0] - p[o]), Math.abs(box[3] - p[o]));
    const y = Math.max(Math.abs(box[1] - p[o + 1]), Math.abs(box[4] - p[o + 1]));
    const z = Math.max(Math.abs(box[2] - p[o + 2]), Math.abs(box[5] - p[o + 2]));
    return x * x + y * y + z * z;
  }

  const limit = (maxError / (1 + 8 * Number.EPSILON)) ** 2;
  while (remaining > target) {
    const edges: Candidate[] = [];
    for (const [remove, faces] of incidence) {
      if (locked.has(remove)) continue;
      for (const keep of neighbours(remove, faces, triangles)) {
        const penalty = cost(remove, keep);
        if (penalty <= limit) edges.push({ remove, keep, cost: penalty });
      }
    }
    edges.sort((a, b) => a.cost - b.cost || a.keep - b.keep || a.remove - b.remove);
    const before = remaining, touched = new Set<number>();
    for (const { remove, keep } of edges) {
      if (remaining <= target) break;
      // Keep priorities valid within a sweep. A representative cannot move again on a priority computed for
      // its old source cluster.
      if (touched.has(remove) || touched.has(keep) || !collapse(remove, keep)) continue;
      const a = bounds(remove), b = bounds(keep);
      clusters.set(keep, [
        Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]),
        Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5]),
      ]);
      clusters.delete(remove);
      touched.add(remove);
      touched.add(keep);
    }
    if (remaining === before) break;
  }

  const indices = new Uint32Array(remaining * 3);
  let offset = 0;
  for (const tri of triangles) {
    if (tri === null) continue;
    indices.set(tri, offset);
    offset += 3;
  }
  let error = 0;
  // The endpoint map induces an affine correspondence on each source triangle, including faces that
  // become a surviving edge. The maximum mapped vertex distance bounds the distance in both directions.
  for (const v of collapsedTo.keys()) {
    let end = v;
    while (collapsedTo.has(end)) end = collapsedTo.get(end)!;
    for (let at = v; at !== end;) {
      const next = collapsedTo.get(at)!;
      collapsedTo.set(at, end);
      at = next;
    }
    error = Math.max(error, Math.hypot(p[v * 3] - p[end * 3], p[v * 3 + 1] - p[end * 3 + 1], p[v * 3 + 2] - p[end * 3 + 2]));
  }
  error *= 1 + 4 * Number.EPSILON;
  return { indices, error };
}

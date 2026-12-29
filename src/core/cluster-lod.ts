/** Compact, cloneable hierarchy. The original draw stays first, followed by the shared cluster index pool. */
export interface ClusterLodData {
  /** Pixel error in the output view. Zero uses the original draw, including triangle order. */
  readonly pixelError: number;
  /** Object-space radius of the source for view-independent cuts. */
  readonly radius: number;
  /** Five doubles per group: bounding sphere (x, y, z, radius), cumulative error. */
  readonly groups: Float64Array;
  /** Four integers per cluster: producing group, consuming group, first index, index count. −1 marks a missing group. */
  readonly clusters: Int32Array;
  /** First index and index count of a coarser cut that casts shadows, stored after the cluster pool. Absent: the full mesh casts. */
  readonly caster?: readonly [number, number];
  /** Set for a mesh whose clusters page in by group. The index ranges in `clusters` then move as pages do. */
  readonly residency?: ClusterResidency;
}

/**
 * The resident part of a group-paged mesh, shared by the stream that pages it and the cut traversal that draws it.
 * The mesh's vertices and indices are a pool of equal slots, one page per slot.
 */
export interface ClusterResidency {
  /**
   * Per group: 1 when its input clusters are resident and every group consuming its outputs is eligible as well. Only
   * an eligible group may be split, so every cut is a complete surface of resident clusters.
   */
  readonly eligible: Uint8Array;
  /** Per group: greatest projected error, in pixels, of a split a view wanted and could not take. The stream clears it. */
  readonly wanted: Float32Array;
  /** Per group: greatest projected error of a split a view took. The stream clears it. */
  readonly used: Float32Array;
  /** Per cluster: its place in pool order while resident. `clusterAt` maps a place back, so ranges join in that order. */
  readonly clusterPlace: Int32Array;
  readonly clusterAt: Int32Array;
  readonly slotVertices: number;
  readonly slotIndices: number;
  /** Per slot: raised whenever its contents change, zero while it was never filled. */
  readonly slotVersion: Uint32Array;
  readonly slotVertexCount: Uint32Array;
  readonly slotIndexCount: Uint32Array;
}

interface PackedMesh {
  readonly layout: string;
  readonly vertexCount: number;
  readonly indexFormat: string;
  readonly indices: Uint8Array;
  readonly submeshes: readonly { readonly firstIndex: number; readonly indexCount: number; readonly baseVertex?: number }[];
  readonly morph?: unknown;
  readonly secondaryUv?: Uint8Array;
}

/** Validate all ranges before allocating the output or letting the GPU read any appended indices. */
export function checkClusterMesh(mesh: PackedMesh, lod: ClusterLodData): void {
  const { groups: g, clusters: c, pixelError, radius } = lod, sub = mesh.submeshes[0];
  const bytes = mesh.indices, width = mesh.indexFormat === 'uint16' ? 2 : mesh.indexFormat === 'uint32' ? 4 : 0;
  if (mesh.layout !== 'static' || mesh.morph || mesh.secondaryUv || mesh.submeshes.length !== 1 || sub.baseVertex || sub.firstIndex !== 0 ||
      !width || bytes.length % width || bytes.byteOffset % width || !(pixelError >= 0 && Number.isFinite(pixelError)) ||
      !(radius > 0 && Number.isFinite(radius)) || !(g instanceof Float64Array && g.length && g.length % 5 === 0) ||
      !(c instanceof Int32Array && c.length && c.length % 4 === 0) || !(sub.indexCount > 0 && sub.indexCount % 3 === 0)) {
    throw new RangeError('Invalid cluster mesh layout');
  }
  for (let i = 0; i < g.length; i++) {
    if (!Number.isFinite(g[i]) || (i % 5 >= 3 && g[i] < 0)) throw new RangeError('Invalid cluster bounds or error');
  }
  const n = g.length / 5, use = new Uint8Array(n);
  let next = sub.indexCount, leaves = 0;
  for (let i = 0; i < c.length; i += 4) {
    const a = c[i], b = c[i + 1], count = c[i + 3];
    if (a < -1 || b < -1 || a >= n || b >= n || (a >= 0 && b >= 0 && (b <= a || g[a * 5 + 4] > g[b * 5 + 4])) ||
        c[i + 2] !== next || count < 3 || count % 3) throw new RangeError('Invalid cluster edge or index range');
    if (a >= 0) use[a] |= 1;
    else leaves += count;
    if (b >= 0) use[b] |= 2;
    next += count;
  }
  const [first, count] = lod.caster ?? [next, 0];
  if (first !== next || count % 3 || count < 0) throw new RangeError('Invalid cluster caster range');
  next += count;
  if (leaves !== sub.indexCount || next !== bytes.length / width || use.some(x => x !== 3)) {
    throw new RangeError('Incomplete cluster mesh');
  }
  const pool = width === 2 ? new Uint16Array(bytes.buffer, bytes.byteOffset, next) : new Uint32Array(bytes.buffer, bytes.byteOffset, next);
  for (let i = 0; i < next; i++) if (pool[i] >= mesh.vertexCount) throw new RangeError('Cluster index outside vertex buffer');
}

/** A cut never splits a group. All its replacements share the same acceptance bit. */
export function cutContains(c: Int32Array, i: number, accepted: Uint8Array): boolean {
  return (c[i] < 0 || accepted[c[i]] !== 0) && (c[i + 1] < 0 || accepted[c[i + 1]] === 0);
}

/** Fixed-distance cut for tracing and for packaging independently resident levels. */
export function clusterIndices(lod: ClusterLodData, pool: Uint16Array | Uint32Array, error: number): Uint32Array {
  const g = lod.groups, c = lod.clusters, accepted = new Uint8Array(g.length / 5);
  for (let i = 0; i < accepted.length; i++) accepted[i] = +(g[i * 5 + 4] <= error);
  let count = 0;
  for (let i = 0; i < c.length; i += 4) if (cutContains(c, i, accepted)) count += c[i + 3];
  const indices = new Uint32Array(count);
  for (let i = 0, at = 0; i < c.length; i += 4) {
    if (!cutContains(c, i, accepted)) continue;
    const start = c[i + 2], end = start + c[i + 3];
    indices.set(pool.subarray(start, end), at);
    at += end - start;
  }
  return indices;
}

/** Optional view-local conservative depth rejection. ClusterVisibility builds the depth pyramid. */
export interface ClusterVisibilitySource {
  begin(viewProj: Float32Array, mask: number): void;
  hidden(x: number, y: number, z: number, radius: number): boolean;
}

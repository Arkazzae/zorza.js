import { buildMesh } from '../asset/mesh-builder.ts';
import { clusterIndices, type ClusterLodData } from '../core/cluster-lod.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { buildClusterLodDag } from './dag/build.ts';
import type { ClusterLodDagOptions } from './dag/types.ts';
import type { ClusterLodMesh } from './types.ts';

/** One rigid primitive with UVs and normals. Material defaults to scene material zero. */
export interface ClusterMeshInput extends Omit<ClusterLodMesh, 'material'> {
  readonly name: string;
  readonly material?: number;
  readonly pick?: boolean;
  readonly stretch?: boolean;
}

export interface ClusterMeshOptions extends Omit<ClusterLodDagOptions, 'timing'> {
  /** Maximum projected displacement in output pixels. Defaults to one. Zero preserves the original draw order. */
  readonly pixelError?: number;
  /**
   * Cast shadows with a coarser cut of this object-space error, in the mesh's units before an instance's scale, instead
   * of the full mesh. About one texel of the shadow map that sees the mesh closest is a good start; compare the picture.
   * Absent: the full mesh casts. Picking and the camera are not affected.
   */
  readonly shadowError?: number;
}

export interface ClusterMesh extends MeshDesc {
  /** Absent when a mesh cannot be simplified safely. */
  readonly clusterLod?: ClusterLodData;
  readonly fallbackReason: string | null;
}

export function meshIndices(mesh: MeshDesc): Uint16Array | Uint32Array {
  const b = mesh.indices;
  return mesh.indexFormat === 'uint16' ? new Uint16Array(b.buffer, b.byteOffset, b.byteLength / 2)
    : new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

/**
 * Offline or load-time construction. Keep the ordinary mesh as the exact full-detail draw, shadow caster and
 * picking surface. Only the index range changes at draw time. Every cut shares one packed vertex buffer.
 */
export function buildClusterMesh(input: Omit<ClusterMeshInput, 'material'> & { material: string }, options?: ClusterMeshOptions):
  import('../scene-contract/content-types.ts').NamedMesh & { readonly fallbackReason: string | null };
export function buildClusterMesh(input: ClusterMeshInput, options?: ClusterMeshOptions): ClusterMesh;
export function buildClusterMesh(input: Omit<ClusterMeshInput, 'material'> & { material?: number | string },
  options: ClusterMeshOptions = {}): ClusterMesh & { material?: string } {
  if (typeof input.material === 'string') {
    if (!input.material) throw new RangeError('Cluster mesh material must have a non-empty name');
    return { ...buildClusterMesh({ ...input, material: 0 }, options), material: input.material };
  }
  const pixelError = options.pixelError ?? 1;
  if (!(Number.isFinite(pixelError) && pixelError >= 0)) throw new RangeError('Cluster LOD pixelError must be finite and nonnegative');
  const { shadowError } = options;
  if (shadowError !== undefined && !(Number.isFinite(shadowError) && shadowError >= 0)) throw new RangeError('Cluster LOD shadowError must be finite and nonnegative');
  const { name, positions, indices, normals, uvs, material = 0, pick, stretch } = input;
  const dag = buildClusterLodDag({ positions, indices, normals, uvs, material }, options);
  const source = buildMesh({ name, positions, indices, normals, uvs, material, pick, stretch, wideIndices: true });
  if (!dag.groups.length) return { ...source, fallbackReason: dag.fallbackReason ?? 'No group could be reduced' };

  // Keep the source quantisation box. Charge a clamped minimiser to its group and ancestors only.
  // A single outlier in the coarsest level must not inflate the errors of thousands of unrelated fine cuts.
  const lo = source.aabbMin, hi = source.aabbMax;
  const moved = new Float64Array(dag.positions.length / 3 - dag.sourceVertices);
  let radius = 0;
  const x = (lo[0] + hi[0]) / 2, y = (lo[1] + hi[1]) / 2, z = (lo[2] + hi[2]) / 2;
  for (const v of indices) radius = Math.max(radius, Math.hypot(positions[v * 3] - x, positions[v * 3 + 1] - y, positions[v * 3 + 2] - z));
  for (let v = dag.sourceVertices; v < dag.positions.length / 3; v++) {
    let move = 0;
    for (let k = 0; k < 3; k++) {
      const i = 3 * v + k, p = dag.positions[i];
      dag.positions[i] = Math.max(lo[k], Math.min(hi[k], p));
      move += (dag.positions[i] - p) ** 2;
    }
    moved[v - dag.sourceVertices] = Math.sqrt(move);
    for (let k = 0; k < 2; k++) {
      const i = 2 * v + k;
      dag.uvs[i] = Math.max(source.uvMin[k], Math.min(source.uvMax[k], dag.uvs[i]));
    }
  }
  const quantum = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 65535;
  const packed = buildMesh({ name, positions: dag.positions, indices: dag.indices, normals: dag.normals,
    uvs: dag.uvs, material, wideIndices: true, ranges: source });
  // Tangent generation splits mirrored seams independently for each topology. Source tangent copies precede
  // the extra cluster vertices. Never let a change to a coarse cut alter a full-detail normal map.
  const extra = source.vertexCount - dag.sourceVertices, vertexCount = packed.vertexCount + extra;
  const vertices = new Uint8Array(vertexCount * 24);
  vertices.set(source.vertices);
  vertices.set(packed.vertices.subarray(dag.sourceVertices * 24), source.vertices.length);
  const first = meshIndices(source), rest = meshIndices(packed);
  const all = vertexCount > 65535 ? new Uint32Array(first.length + rest.length) : new Uint16Array(first.length + rest.length);
  all.set(first);
  for (let i = 0; i < rest.length; i++) all[first.length + i] = rest[i] + (rest[i] < dag.sourceVertices ? 0 : extra);
  const groups = new Float64Array(5 * dag.groups.length), clusters = new Int32Array(4 * dag.clusters.length);
  const pads = new Float64Array(dag.groups.length);
  dag.groups.forEach((g, i) => {
    let displacement = 0;
    for (let v = g.firstVertex; v < g.firstVertex + g.addedVertices; v++) {
      displacement = Math.max(displacement, moved[v - dag.sourceVertices]);
    }
    let pad = displacement + quantum;
    for (const child of g.children) pad = Math.max(pad, pads[child]);
    pads[i] = pad;
    groups.set(g.bounds.center, i * 5);
    groups[i * 5 + 3] = g.bounds.radius + pad;
    groups[i * 5 + 4] = g.error + pad;
  });
  dag.clusters.forEach((c, i) => clusters.set([c.producedBy, c.belongsTo, first.length + c.indexOffset, c.indexCount], 4 * i));
  let pool = all, lod: ClusterLodData = { groups, clusters, pixelError, radius };
  if (shadowError !== undefined) {
    const cut = clusterIndices(lod, all, shadowError);
    // A cut no smaller than the source would only cost memory.
    if (cut.length < first.length) {
      pool = vertexCount > 65535 ? new Uint32Array(all.length + cut.length) : new Uint16Array(all.length + cut.length);
      pool.set(all);
      pool.set(cut, all.length);
      lod = { ...lod, caster: [all.length, cut.length] };
    }
  }
  return { ...source, vertices, vertexCount, indices: new Uint8Array(pool.buffer),
    indexFormat: vertexCount > 65535 ? 'uint32' : 'uint16', fallbackReason: null, clusterLod: lod };
}

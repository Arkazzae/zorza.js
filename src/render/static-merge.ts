// Load-time merge of static geometry. A static mesh placed exactly once has
// nothing to instance, so its submeshes are transformed to world space and
// concatenated with every other such submesh in the same spatial chunk that
// shares material, tint, lightmap atlas, light mask and vertex colours or their absence. The renderer then draws each group with one
// call instead of one call per placed mesh, so statics live in a few big
// buffers. Meshes placed more than once stay instanced, so do meshes with
// morph targets (their vertices move by per-instance weights), and so do meshes of
// more than MERGE_MAX_VERTICES vertices: merging saves one draw call per mesh,
// which matters for many small meshes and not next to the vertex work of a big
// one, while decoding and re-encoding its vertices costs load time (eight
// 62k-vertex meshes, merged in pairs, took 0.74–0.81 s in Node on the busy
// reference laptop, most of the bench load scene's scene build).
//
// Pure: no GPU access, so it is tested in Node.

import type { MeshDesc, StaticInstanceDesc } from './content-types.ts';
import { decodeVertices, encodeVertices, type VertexStreams } from './vertex-layout.ts';

export interface MergeInput {
  readonly meshes: readonly MeshDesc[];
  readonly statics: readonly StaticInstanceDesc[];
  /** Per material: true when it may be merged (not blended). */
  readonly mergeableMaterial: (material: number) => boolean;
  /** Spatial chunk of each static; merging never crosses chunks, so chunks stay cullable. */
  readonly chunkOf?: (staticIndex: number) => number;
  /** Meshes with more vertices stay instanced (default MERGE_MAX_VERTICES). */
  readonly maxVertices?: number;
}

/** Largest mesh, in vertices, that is merged; bigger ones are drawn as they are. */
export const MERGE_MAX_VERTICES = 16384;

export interface MergedStatic {
  /** Index of the merged mesh in MergeResult.meshes. */
  readonly mesh: number;
  readonly chunk: number;
  readonly material: number;
  readonly tint: readonly number[];
  /** Lightmap atlas, or −1 (uv1 already carries the atlas placement). */
  readonly atlas: number;
  readonly lightMask: number;
  /** Source static indices merged into this one. */
  readonly sources: readonly number[];
}

export interface MergeResult {
  /** Statics left for instancing (indices into input.statics). */
  readonly instanced: number[];
  /** New meshes, one submesh each, positions in world space. */
  readonly meshes: MeshDesc[];
  readonly merged: MergedStatic[];
}

const WHITE = [1, 1, 1, 1];

function readIndices(m: MeshDesc): Uint16Array | Uint32Array {
  const isz = m.indexFormat === 'uint32' ? 4 : 2;
  const n = m.indices.byteLength / isz;
  const bytes = m.indices.byteOffset % isz === 0 ? m.indices : m.indices.slice();
  return isz === 4 ? new Uint32Array(bytes.buffer, bytes.byteOffset, n) : new Uint16Array(bytes.buffer, bytes.byteOffset, n);
}

interface Unit {
  stat: number;
  mesh: number;
  /** Source vertex ids in first-use order. */
  verts: Int32Array;
  /** Indices remapped to positions in `verts`. */
  local: Uint32Array;
}

export function mergeStatics(input: MergeInput): MergeResult {
  const { meshes, statics } = input;
  const uses = new Uint32Array(meshes.length);
  for (const s of statics) uses[s.mesh]++;
  const instanced: number[] = [];
  const maxVertices = input.maxVertices ?? MERGE_MAX_VERTICES;
  const groups = new Map<string, { chunk: number; material: number; tint: readonly number[]; atlas: number; lightMask: number; colors: boolean; units: Unit[] }>();
  for (let si = 0; si < statics.length; si++) {
    const s = statics[si];
    const m = meshes[s.mesh];
    const materialOf = (k: number): number => s.materials?.[k] ?? m.submeshes[k].material;
    // A mesh with morph targets is drawn by the morph variants from its own vertices and deltas: never merged.
    const ok = uses[s.mesh] === 1 && m.layout === 'static' && m.vertexCount <= maxVertices && m.morph === undefined
      && m.submeshes.every((_, k) => input.mergeableMaterial(materialOf(k)));
    if (!ok) { instanced.push(si); continue; }
    const indices = readIndices(m);
    for (const [k, sm] of m.submeshes.entries()) {
      const material = materialOf(k);
      const base = sm.baseVertex ?? 0;
      const remap = new Int32Array(m.vertexCount).fill(-1);
      const verts: number[] = [];
      const local = new Uint32Array(sm.indexCount);
      for (let k = 0; k < sm.indexCount; k++) {
        const v = indices[sm.firstIndex + k] + base;
        let r = remap[v];
        if (r < 0) { r = verts.length; remap[v] = r; verts.push(v); }
        local[k] = r;
      }
      const tint = s.tint ? Array.from(s.tint) : WHITE;
      const atlas = s.lightmap ? s.lightmap.atlas : -1;
      const lightMask = (s.lightMask ?? 0xffffffff) >>> 0;
      const chunk = input.chunkOf ? input.chunkOf(si) : 0;
      // uv.zw is a lightmap UV on some meshes and vertex colours on others, so the two never share a merged mesh.
      const colors = m.vertexColors === true;
      const key = `${chunk}|${material}|${tint.join(',')}|${atlas}|${lightMask}${colors ? '|c' : ''}`;
      let g = groups.get(key);
      if (!g) { g = { chunk, material, tint, atlas, lightMask, colors, units: [] }; groups.set(key, g); }
      g.units.push({ stat: si, mesh: s.mesh, verts: Int32Array.from(verts), local });
    }
  }

  const decoded = new Map<number, VertexStreams>();
  const decode = (mi: number): VertexStreams => {
    let d = decoded.get(mi);
    if (!d) {
      const m = meshes[mi];
      d = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
      decoded.set(mi, d);
    }
    return d;
  };

  const outMeshes: MeshDesc[] = [];
  const merged: MergedStatic[] = [];
  for (const g of groups.values()) {
    let vcount = 0, icount = 0;
    for (const u of g.units) { vcount += u.verts.length; icount += u.local.length; }
    const out: VertexStreams = {
      count: vcount,
      positions: new Float32Array(vcount * 3), normals: new Float32Array(vcount * 3),
      tangents: new Float32Array(vcount * 4), uv0: new Float32Array(vcount * 2), uv1: new Float32Array(vcount * 2),
    };
    const indices = vcount > 65535 ? new Uint32Array(icount) : new Uint16Array(icount);
    let vo = 0, io = 0;
    const sources: number[] = [];
    for (const u of g.units) {
      const s = statics[u.stat];
      const d = decode(u.mesh);
      sources.push(u.stat);
      const [px, py, pz] = [s.position[0], s.position[1], s.position[2]];
      const [qx, qy, qz, qw] = [s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3]];
      const sc = s.scale;
      const lm = s.lightmap;
      const rot = (x: number, y: number, z: number, o: Float32Array, at: number): void => {
        const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
        o[at] = x + qw * tx + (qy * tz - qz * ty);
        o[at + 1] = y + qw * ty + (qz * tx - qx * tz);
        o[at + 2] = z + qw * tz + (qx * ty - qy * tx);
      };
      for (let k = 0; k < u.verts.length; k++) {
        const v = u.verts[k], w = vo + k;
        rot(d.positions[v * 3] * sc, d.positions[v * 3 + 1] * sc, d.positions[v * 3 + 2] * sc, out.positions, w * 3);
        out.positions[w * 3] += px; out.positions[w * 3 + 1] += py; out.positions[w * 3 + 2] += pz;
        rot(d.normals[v * 3], d.normals[v * 3 + 1], d.normals[v * 3 + 2], out.normals, w * 3);
        rot(d.tangents[v * 4], d.tangents[v * 4 + 1], d.tangents[v * 4 + 2], out.tangents, w * 4);
        out.tangents[w * 4 + 3] = d.tangents[v * 4 + 3];
        out.uv0[w * 2] = d.uv0[v * 2]; out.uv0[w * 2 + 1] = d.uv0[v * 2 + 1];
        const u1 = d.uv1![v * 2], v1 = d.uv1![v * 2 + 1];
        out.uv1![w * 2] = lm ? u1 * lm.scale[0] + lm.offset[0] : u1;
        out.uv1![w * 2 + 1] = lm ? v1 * lm.scale[1] + lm.offset[1] : v1;
      }
      for (let k = 0; k < u.local.length; k++) indices[io + k] = u.local[k] + vo;
      vo += u.verts.length;
      io += u.local.length;
    }
    const enc = encodeVertices('static', out);
    outMeshes.push({
      name: `merged.${outMeshes.length}.m${g.material}`,
      layout: 'static', vertexCount: vcount, vertices: enc.bytes,
      indices: new Uint8Array(indices.buffer), indexFormat: vcount > 65535 ? 'uint32' : 'uint16',
      aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax,
      // The colour bytes pass through decode and encode unchanged: uv1 is plain unorm16, and no lightmap moves it here.
      ...(g.colors ? { vertexColors: true } : {}),
      submeshes: [{ firstIndex: 0, indexCount: icount, material: g.material }],
    });
    merged.push({ mesh: outMeshes.length - 1, chunk: g.chunk, material: g.material, tint: g.tint, atlas: g.atlas, lightMask: g.lightMask, sources });
  }
  return { instanced, meshes: outMeshes, merged };
}

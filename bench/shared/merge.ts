// Spatial static merging with Zorza's granularity
// (src/render/static-world.ts planStatics): a placement belongs to the chunk
// floor(centre of its world AABB / chunkSize) and is merged with the other
// placements of that chunk that share its material. Competitor adapters use
// this so their culling granularity and draw count match the engine's
// chunked bundles instead of one giant mesh or 10,000 separate draws.

import type { Scene } from './types.ts';
import { rotate } from './math.ts';

export interface MergedGroup {
  material: number;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array | Uint32Array;
  min: Float32Array;
  max: Float32Array;
  sources: number;
}

export function mergeStatics(scene: Scene): MergedGroup[] {
  const st = scene.statics, cs = scene.chunkSize;
  const tmp = new Float64Array(3);
  const groups = new Map<string, number[]>();
  for (let i = 0; i < st.count; i++) {
    const m = scene.meshes[st.mesh[i]], o = i * 8;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let c = 0; c < 8; c++) {
      const s = st.trs[o + 3];
      rotate(st.trs, o + 4, (c & 1 ? m.max[0] : m.min[0]) * s, (c & 2 ? m.max[1] : m.min[1]) * s, (c & 4 ? m.max[2] : m.min[2]) * s, tmp);
      for (let k = 0; k < 3; k++) { const v = tmp[k] + st.trs[o + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
    }
    const key = `${Math.floor((lo[0] + hi[0]) * 0.5 / cs)},${Math.floor((lo[1] + hi[1]) * 0.5 / cs)},${Math.floor((lo[2] + hi[2]) * 0.5 / cs)}|${st.material[i]}`;
    let list = groups.get(key);
    if (!list) { list = []; groups.set(key, list); }
    list.push(i);
  }
  const out: MergedGroup[] = [];
  for (const list of groups.values()) {
    let verts = 0, idx = 0;
    for (const i of list) { const m = scene.meshes[st.mesh[i]]; verts += m.positions.length / 3; idx += m.indices.length; }
    const positions = new Float32Array(verts * 3), normals = new Float32Array(verts * 3), uvs = new Float32Array(verts * 2);
    const indices = verts > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
    const min = new Float32Array([Infinity, Infinity, Infinity]), max = new Float32Array([-Infinity, -Infinity, -Infinity]);
    let vb = 0, ib = 0;
    for (const i of list) {
      const m = scene.meshes[st.mesh[i]], o = i * 8, s = st.trs[o + 3];
      const n = m.positions.length / 3;
      for (let v = 0; v < n; v++) {
        rotate(st.trs, o + 4, m.positions[v * 3] * s, m.positions[v * 3 + 1] * s, m.positions[v * 3 + 2] * s, tmp);
        for (let k = 0; k < 3; k++) {
          const p = tmp[k] + st.trs[o + k];
          positions[(vb + v) * 3 + k] = p;
          if (p < min[k]) min[k] = p;
          if (p > max[k]) max[k] = p;
        }
        rotate(st.trs, o + 4, m.normals[v * 3], m.normals[v * 3 + 1], m.normals[v * 3 + 2], tmp);
        normals[(vb + v) * 3] = tmp[0]; normals[(vb + v) * 3 + 1] = tmp[1]; normals[(vb + v) * 3 + 2] = tmp[2];
        uvs[(vb + v) * 2] = m.uvs[v * 2]; uvs[(vb + v) * 2 + 1] = m.uvs[v * 2 + 1];
      }
      for (let k = 0; k < m.indices.length; k++) indices[ib + k] = m.indices[k] + vb;
      vb += n; ib += m.indices.length;
    }
    out.push({ material: st.material[list[0]], positions, normals, uvs, indices, min, max, sources: list.length });
  }
  return out;
}

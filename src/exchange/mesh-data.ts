// A MeshDesc back as arrays, for the exporters: the inverse of the §5 vertex layout (src/asset/pack-codec.ts).
// Static geometry only; what a file cannot hold is listed in the losses.

import { dequantizeUnorm16, octDecodeSnorm16, VERTEX_OFFSET_COLOR, VERTEX_OFFSET_NORMAL_TANGENT, VERTEX_OFFSET_POSITION, VERTEX_OFFSET_UV, vertexStrideOf } from '../asset/pack-format.ts';
import { fail } from '../core/assert.ts';
import type { MeshDesc, MeshPlacement, NamedMesh } from '../scene-contract/content-types.ts';
import { toFile, type ExportContent, type Losses, type Space } from './common.ts';

export interface MeshArrays {
  readonly name: string;
  readonly count: number;
  /** In file space. */
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  /** Engine convention (origin top left); null where the mesh's uv range is empty. */
  readonly uvs: Float32Array | null;
  /** Linear RGBA. */
  readonly colors: Float32Array | null;
  /** One run of triangles per submesh, over this mesh's vertices. */
  readonly parts: readonly { readonly material: number; readonly indices: Uint32Array }[];
}

/** Whether a mesh holds lightmap UVs: they take the words of the vertex colour, so a mesh without colours has them
 * where one of those words is not zero. */
export function hasLightmapUvs(mesh: Pick<MeshDesc, 'vertices' | 'vertexCount' | 'vertexColors' | 'layout'>): boolean {
  if (mesh.vertexColors) return false;
  const stride = vertexStrideOf(mesh.layout);
  const view = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  for (let v = 0; v < mesh.vertexCount; v++) if (view.getUint32(v * stride + VERTEX_OFFSET_COLOR, true) !== 0) return true;
  return false;
}

export function readMeshes(fn: string, content: ExportContent, space: Space, losses: Losses): MeshArrays[] {
  if (!content || !Array.isArray(content.meshes)) fail(`${fn}: the content has no list of meshes`);
  if (content.statics && content.statics.length > 0) losses.add('statics', 'placements are not written; meshes are in their own space', content.statics.length);
  if (content.lights !== undefined && Object.keys(content.lights as object).length > 0) losses.add('lights', 'lights are not written');
  const materialNames = content.materials?.map((m) => m.name) ?? [];
  return content.meshes.flatMap((mesh, m) => {
    const name = mesh.name || `mesh${m}`;
    const where = `${fn}: mesh '${name}'`;
    const count = mesh.vertexCount;
    if (!(mesh.vertices instanceof Uint8Array)) fail(`${where}: no vertex bytes; build it with buildMesh first`);
    const stride = vertexStrideOf(mesh.layout);
    if (!Number.isSafeInteger(count) || count <= 0 || mesh.vertices.length < count * stride) fail(`${where}: vertices do not hold ${count} vertices`);
    const view = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
    const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3);
    const hasUv = mesh.uvMin[0] !== 0 || mesh.uvMin[1] !== 0 || mesh.uvMax[0] !== 0 || mesh.uvMax[1] !== 0;
    const uvs = hasUv ? new Float32Array(count * 2) : null;
    const colors = mesh.vertexColors ? new Float32Array(count * 4) : null;
    const n = [0, 0, 0];
    for (let v = 0; v < count; v++) {
      const o = v * stride;
      for (let c = 0; c < 3; c++) {
        positions[v * 3 + c] = dequantizeUnorm16(view.getUint16(o + VERTEX_OFFSET_POSITION + c * 2, true), mesh.aabbMin[c], mesh.aabbMax[c] - mesh.aabbMin[c]);
      }
      octDecodeSnorm16(view.getInt16(o + VERTEX_OFFSET_NORMAL_TANGENT, true), view.getInt16(o + VERTEX_OFFSET_NORMAL_TANGENT + 2, true), n);
      normals[v * 3] = n[0];
      normals[v * 3 + 1] = n[1];
      normals[v * 3 + 2] = n[2];
      if (uvs) {
        for (let c = 0; c < 2; c++) uvs[v * 2 + c] = dequantizeUnorm16(view.getUint16(o + VERTEX_OFFSET_UV + c * 2, true), mesh.uvMin[c], mesh.uvMax[c] - mesh.uvMin[c]);
      }
      if (colors) for (let c = 0; c < 4; c++) colors[v * 4 + c] = mesh.vertices[o + VERTEX_OFFSET_COLOR + c] / 255;
    }
    if (hasLightmapUvs(mesh)) losses.add(`mesh '${name}'.lightmapUvs`, 'the second UV set is not written');
    if (mesh.layout === 'skinned') losses.add(`mesh '${name}'.skin`, 'joints and weights are not written');
    if (mesh.morph) losses.add(`mesh '${name}'.morph`, 'morph targets are not written');
    if (mesh.secondaryUv) losses.add(`mesh '${name}'.secondaryUv`, 'the second UV set is not written');
    if (mesh.attributes?.length) losses.add(`mesh '${name}'.attributes`, 'custom vertex attributes are not written');
    if (uvs) losses.add('tangents', 'tangents are not written; importers generate them again');

    const wide = mesh.indexFormat === 'uint32';
    const indexCount = mesh.indices.length / (wide ? 4 : 2);
    const indexView = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength);
    const all = mesh.material;
    const parts = mesh.submeshes.map((s: NamedMesh['submeshes'][number]) => {
      const given = all ?? s.material;
      const material = typeof given === 'string' ? materialNames.indexOf(given) : given;
      if (material < 0) fail(`${where}: no material named '${String(given)}'`);
      const first = s.firstIndex, length = s.indexCount;
      if (!(first >= 0 && length >= 0 && length % 3 === 0 && first + length <= indexCount)) fail(`${where}: a submesh is outside the indices`);
      const indices = new Uint32Array(length);
      for (let i = 0; i < length; i++) {
        const v = (wide ? indexView.getUint32((first + i) * 4, true) : indexView.getUint16((first + i) * 2, true)) + (s.baseVertex ?? 0);
        if (v >= count) fail(`${where}: index ${first + i} is ${v}, past the ${count} vertices`);
        indices[i] = v;
      }
      return { material, indices };
    });
    if (mesh.placements?.some((copy: MeshPlacement) => copy.scale.includes(0))) losses.add(`mesh '${name}'.placements`, 'a copy with a scale of 0 on an axis is flat, and is written with the normals of the flat surface');
    // A mesh kept once is written where each of its copies stands in the model, as placeSharedModel places them.
    const read = { name, count, positions, normals, uvs, colors, parts };
    const copies = mesh.placements?.length ? mesh.placements.map((copy: MeshPlacement, k: number) => copyOf(read, copy, k)) : [read];
    for (const copy of copies) {
      toFile(copy.positions, space.zUp, 1 / space.unit);
      toFile(copy.normals, space.zUp, 1);
    }
    return copies;
  });
}

/** `mesh` moved, turned and scaled as `copy` says; a mirrored one turns its triangles round. */
function copyOf(mesh: MeshArrays, copy: MeshPlacement, index: number): MeshArrays {
  const { position: t, rotation: [x, y, z, w], scale: s } = copy;
  const turn = (v: Float32Array, i: number): void => {
    const a = v[i], b = v[i + 1], c = v[i + 2];
    const u = 2 * (y * c - z * b), p = 2 * (z * a - x * c), q = 2 * (x * b - y * a);
    v[i] = a + w * u + y * q - z * p;
    v[i + 1] = b + w * p + z * u - x * q;
    v[i + 2] = c + w * q + x * p - y * u;
  };
  const positions = mesh.positions.slice(), normals = mesh.normals.slice();
  // A scale of 0 cannot be divided by. The cofactors of the scale give the flat surface's normals instead.
  const det = s[0] * s[1] * s[2], cof = [s[1] * s[2], s[0] * s[2], s[0] * s[1]];
  for (let i = 0; i < positions.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      positions[i + c] *= s[c];
      normals[i + c] = det === 0 ? normals[i + c] * cof[c] : normals[i + c] / s[c];
    }
    // A normal along the flattened surface has nothing left: it takes the surface's. Two axes of 0 leave a line, and no
    // surface: the normal stays as the mesh has it.
    if (normals[i] === 0 && normals[i + 1] === 0 && normals[i + 2] === 0) normals.set(cof.some((v) => v !== 0) ? cof : mesh.normals.subarray(i, i + 3), i);
    turn(positions, i);
    for (let c = 0; c < 3; c++) positions[i + c] += t[c];
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    for (let c = 0; c < 3; c++) normals[i + c] /= l;
    turn(normals, i);
  }
  const parts = det >= 0 ? mesh.parts : mesh.parts.map(({ material, indices }) => {
    const back = indices.slice();
    for (let i = 0; i < back.length; i += 3) [back[i + 1], back[i + 2]] = [back[i + 2], back[i + 1]];
    return { material, indices: back };
  });
  return { ...mesh, name: `${mesh.name}.${index + 1}`, positions, normals, parts };
}

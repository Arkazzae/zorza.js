// A mesh's own vertex attributes (plan 0.6.0, custom vertex attributes): named float32 streams of 1 to 4 values a
// vertex, beside the built-in ones. The mesh builder takes them as MeshInput.attributes, the packer as the glTF
// attributes a pack selects (PackInput.attributes), and both give them on the mesh as `attributes`, which shader hooks
// and materials ask for by name. The name rules are the pack format's (vertexAttributeNameProblem).
//
// The field is the renderer's MeshDesc.attributes (VertexAttributeDesc, src/render/content-types.ts).

import type { MeshDesc, VertexAttributeDesc } from '../scene-contract/content-types.ts';

/** One attribute as a game gives it to buildMesh: `size` finite numbers a vertex, in vertex order. */
export interface VertexAttributeInput {
  readonly name: string;
  readonly size: 1 | 2 | 3 | 4;
  readonly values: ArrayLike<number>;
}

/** The attributes of a mesh, or an empty list. */
export function attributesOf(mesh: MeshDesc): readonly VertexAttributeDesc[] {
  return mesh.attributes ?? [];
}

/** The mesh's (name, size) list as one string: two meshes batch and take the same pipelines only with the same one. */
export function attributeSignature(mesh: MeshDesc): string {
  return attributesOf(mesh).map((a) => `${a.name}:${a.size}`).join(',');
}

/** Attribute `name` of a mesh as float32 values, or null. */
export function attributeValues(mesh: MeshDesc, name: string): Float32Array | null {
  const a = attributesOf(mesh).find((x) => x.name === name);
  if (a === undefined) return null;
  const view = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  const out = new Float32Array(a.data.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

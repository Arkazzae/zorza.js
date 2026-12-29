// A mesh's own vertex attributes (plan 0.6.0, custom vertex attributes): named float32 streams of 1 to 4 values a
// vertex, beside the built-in ones. The mesh builder takes them as MeshInput.attributes, the packer as the glTF
// attributes a pack selects (PackInput.attributes), and both give them on the mesh as `attributes`, which shader hooks
// and materials ask for by name. The name rules are the pack format's (vertexAttributeNameProblem).
//
// The field is the renderer's MeshDesc.attributes (VertexAttributeDesc, src/scene-contract/content-types.ts).

import type { MeshDesc, VertexAttributeDesc } from '../scene-contract/content-types.ts';
import { fail } from '../core/assert.ts';
import { attributeElementBytes, attributeFormatProblem, encodeAttribute, readAttributeValue, type VertexAttributeFormat } from '../core/attribute-format.ts';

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

/** Attribute `name` of a mesh as float32 values, `size` a vertex, or null. */
export function attributeValues(mesh: MeshDesc, name: string): Float32Array | null {
  const a = attributesOf(mesh).find((x) => x.name === name);
  if (a === undefined) return null;
  const view = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  const stride = attributeElementBytes(a.size, a.format), out = new Float32Array(a.data.byteLength / stride * a.size);
  for (let i = 0; i < out.length; i++) out[i] = readAttributeValue(view, Math.floor(i / a.size) * stride, a.format, i % a.size);
  return out;
}

/**
 * The mesh with the named attributes stored compactly, for a mesh made with float32 ones (buildMesh, a model, an
 * import): the memory falls from 4 bytes a value to `unorm8x4` 4 bytes a vertex, `float16x2` 4 or `float16x4` 8. A
 * hook reads them as before, whatever format it declares its own stream in. `unorm8x4` holds 0 to 1 in steps of 1/255;
 * the half formats hold ±65504 with 11 bits of precision. From 0.9.0.
 * @throws {EngineError} On a name the mesh does not have, a format that does not fit the attribute's size, an
 * attribute that is compact already, or a value the format cannot hold.
 * @example
 * const wall = compactAttributes(buildMesh({ name: 'wall', positions, indices, attributes: [{ name: 'bounce', size: 3, values }] }), { bounce: 'unorm8x4' });
 */
export function compactAttributes(mesh: MeshDesc, formats: Readonly<Record<string, VertexAttributeFormat>>): MeshDesc {
  const attributes = [...(mesh.attributes ?? [])];
  for (const [name, format] of Object.entries(formats)) {
    const i = attributes.findIndex((a) => a.name === name);
    const where = `compactAttributes: mesh ${mesh.name}: attribute ${name}`;
    if (i < 0) fail(`${where} is not in the mesh`);
    const a = attributes[i];
    if (a.format !== undefined && a.format !== 'float32') fail(`${where} is stored as ${a.format} already`);
    const problem = attributeFormatProblem(format, a.size);
    if (problem !== null) fail(`${where} ${problem}`);
    if (format === 'float32') continue;
    const data = encodeAttribute(a.data, a.size, format, (value, v) => fail(`${where}: value ${value} at vertex ${v} is outside what ${format} holds (${format === 'unorm8x4' ? '0 to 1' : '±65504'})`));
    attributes[i] = { name, size: a.size, format, data };
  }
  return { ...mesh, attributes };
}

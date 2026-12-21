// The triangles of a mesh given as arrays, for the tools that read one (edges, decals): validated once, at load.

import { fail } from '../core/assert.ts';
import type { GeometryInput } from './model.ts';

/** The vertex index of every corner, three per counter-clockwise triangle. */
export function triangleCorners(fn: string, mesh: GeometryInput): ArrayLike<number> {
  if (mesh === null || typeof mesh !== 'object') fail(`${fn}: the mesh is not an object with positions`);
  const p = mesh.positions;
  if (!p || typeof p.length !== 'number' || p.length === 0 || p.length % 3 !== 0) {
    fail(`${fn}: mesh.positions needs three numbers per vertex (a Geometry, or the arrays given to buildMesh, not a built mesh)`);
  }
  for (let i = 0; i < p.length; i++) if (!Number.isFinite(p[i])) fail(`${fn}: mesh.positions[${i}] is ${p[i]}, not a finite number`);
  const vertices = p.length / 3;
  const indices = mesh.indices ?? Array.from({ length: vertices }, (_, i) => i);
  if (indices.length % 3 !== 0) fail(`${fn}: mesh has ${indices.length} indices, not three per triangle`);
  for (let i = 0; i < indices.length; i++) {
    const k = indices[i];
    if (!(Number.isInteger(k) && k >= 0 && k < vertices)) fail(`${fn}: mesh.indices[${i}] is ${k}, not a vertex from 0 to ${vertices - 1}`);
  }
  return indices;
}

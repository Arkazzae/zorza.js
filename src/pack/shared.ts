// PackInput.sharedGeometry: which meshes of a model are kept once, in their own space, with a placement per copy
// (EXT_mesh_gpu_instancing instances and nodes that repeat a mesh), and which stay baked as without the option.
//
// A copy is kept when an instance can show what baking would: its node's world matrix (with the instance's T · R · S)
// is a rotation times a per-axis scale, mirrors included. Baked: skinned, morphed and rigidly animated geometry (their
// vertices move by joints or weights), points and lines, volume materials (their thickness is scaled per baked
// placement), and a node with a sheared copy.

import type { MeshPlacement } from '../asset/placements.ts';
import { GlbError, chargeBytes } from './glb.ts';
import { INSTANCING_EXTENSION, readNodeInstances } from './instancing.ts';
import { mat4Decompose, mat4FromTRS, type Mat4 } from './math.ts';
import type { RiggedModel } from './build-rigs.ts';

/** Copies one mesh may have; the pack stores 48 bytes for each. */
export const MAX_PLACEMENTS = 1 << 20;

/** Primitive modes drawn as triangles: list, strip and fan. */
export const TRIANGLE_MODES: readonly unknown[] = [4, 5, 6];

/** How far, of an axis's length, a matrix may be from its rotation × scale before it counts as sheared. */
const SHEAR = 1e-5;

/**
 * The position, rotation and per-axis scale of an affine matrix; 'empty' when an axis has no length (nothing of the
 * copy shows, as baked), null when it is sheared.
 */
export function placementOf(m: Mat4): Omit<MeshPlacement, 'node' | 'instance'> | 'empty' | null {
  const { t, r, s } = mat4Decompose(m);
  if (s.some((v) => !(Math.abs(v) > 1e-12))) return 'empty';
  // Equal factors that differ by rounding are one uniform scale, which needs no stretch.
  const size = s.map(Math.abs);
  if (Math.max(...size) - Math.min(...size) <= 1e-6 * size[0]) for (let k = 0; k < 3; k++) s[k] = Math.sign(s[k]) * size[0];
  const back = mat4FromTRS(t, r, s);
  for (let c = 0; c < 3; c++) {
    for (let k = 0; k < 3; k++) if (Math.abs(back[c * 4 + k] - m[c * 4 + k]) > SHEAR * Math.abs(s[c])) return null;
  }
  return {
    position: t as [number, number, number], rotation: r as [number, number, number, number], scale: s as [number, number, number],
  };
}

/** Why the triangles of `mesh` are baked whatever places them, or null when they can be shared. */
export function bakedMesh(model: RiggedModel, mesh: any): string | null {
  const materials: any[] = model.json.materials ?? [];
  // Assigned to `reason`, the name under which the production build codes a phrase (tools/error-codes.ts).
  let reason: string | null = null;
  for (const p of mesh.primitives) {
    const mappings: any[] = p?.extensions?.KHR_materials_variants?.mappings ?? [];
    const solid = [p?.material, ...mappings.map((v) => v?.material)].some((i) => materials[i]?.extensions?.KHR_materials_volume?.thicknessFactor > 0);
    if (!TRIANGLE_MODES.includes(p?.mode ?? 4)) reason = 'it has points or lines';
    else if (p?.targets !== undefined) reason = 'it has morph targets';
    else if (solid) reason = 'it has a volume material';
    if (reason !== null) break;
  }
  return reason;
}

/**
 * The placements of each node whose mesh is kept once (PackInput.sharedGeometry): empty without the option. A mesh
 * that would have one copy is baked as before.
 */
export function planShared(model: RiggedModel, warn: (m: string) => void): Map<number, MeshPlacement[]> {
  const out = new Map<number, MeshPlacement[]>();
  const { input, glb, nodes, nodeDefs, meshDefs, rigid, morphTargets } = model;
  if (input.sharedGeometry !== true) return out;
  const copies = new Map<number, number>();
  const refused = new Set<number>();
  for (const i of nodes.order) {
    const n = nodeDefs[i];
    if (n.mesh === undefined || n.skin !== undefined || !Array.isArray(meshDefs[n.mesh]?.primitives)) continue;
    const instanced = n.extensions?.[INSTANCING_EXTENSION] !== undefined;
    const reason = rigid ? 'the model has animated or selected nodes' : morphTargets.has(i) ? 'it has morph targets' : bakedMesh(model, meshDefs[n.mesh]);
    if (reason !== null) {
      // Said once a mesh, and only where sharing would have saved something.
      if (instanced && !refused.has(n.mesh)) warn(`${input.file}: sharedGeometry: the copies of meshes[${n.mesh}] are baked, because ${reason}`);
      refused.add(n.mesh);
      continue;
    }
    const instances = readNodeInstances(glb, i, nodes.world[i] as Mat4);
    const count = instances ? instances.count : 1;
    const total = (copies.get(n.mesh) ?? 0) + count;
    if (total > MAX_PLACEMENTS) throw new GlbError(`${input.file}: meshes[${n.mesh}] is placed over ${MAX_PLACEMENTS} times`);
    chargeBytes(glb, count * 160, `the placements of nodes[${i}]`);
    const list: MeshPlacement[] = [];
    let sheared = false;
    for (let k = 0; k < count; k++) {
      const at = placementOf(instances ? instances.world(k) : (nodes.world[i] as Mat4));
      if (at === null) { sheared = true; break; }
      if (at !== 'empty') list.push({ ...at, node: i, instance: instances ? k : -1 });
    }
    if (sheared) {
      warn(`${input.file}: sharedGeometry: node '${n.name ?? i}' is baked, because a copy of it is sheared`);
      continue;
    }
    copies.set(n.mesh, total);
    out.set(i, list);
  }
  for (const [i, list] of out) if (list.length === 0 || (copies.get(nodeDefs[i].mesh) as number) < 2) out.delete(i);
  return out;
}

// Where a baked impostor (MaterialDesc.impostor; materials.ts FEATURE_IMPOSTOR) can be drawn: on an impostor quad
// (src/asset/impostor-mesh.ts impostorQuad), whose mesh box is its bounding sphere's cube, so the instance record
// gives the impostor text (shaders/impostor-draw.wgsl.ts) the sphere's centre and radius; and as statics that are
// never merged, since the quad turns to the camera about its instance. A scene edit (RFC 22) is held to the same rules
// for what it adds (checkImpostorEdit).

import { fail } from '../core/assert.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { MaterialDesc, MeshDesc } from '../scene-contract/content-types.ts';
import { impostorFeatures } from './materials.ts';

/** Why `mesh` cannot draw an impostor, or null: a static four-vertex quad whose box is a cube (impostorQuad's). */
export function impostorQuadProblem(mesh: Pick<MeshDesc, 'layout' | 'vertexCount' | 'morph' | 'secondaryUv' | 'aabbMin' | 'aabbMax' | 'positionStep'>): string | null {
  if (mesh.layout !== 'static') return 'is skinned';
  if (mesh.morph !== undefined) return 'has morph targets';
  if (mesh.secondaryUv !== undefined) return 'has a secondary UV set';
  if (mesh.positionStep !== undefined) return 'has a position step, which widens the box that gives an impostor its size';
  if (mesh.vertexCount !== 4) return `has ${mesh.vertexCount} vertices, not an impostor quad's 4`;
  const ex = mesh.aabbMax[0] - mesh.aabbMin[0], ey = mesh.aabbMax[1] - mesh.aabbMin[1], ez = mesh.aabbMax[2] - mesh.aabbMin[2];
  const tol = 1e-5 * Math.max(ex, ey, ez);
  if (!(ex > 0) || Math.abs(ex - ey) > tol || Math.abs(ex - ez) > tol) return 'has a box that is not a cube (its bounding sphere\'s), as impostorQuad builds';
  return null;
}

type Impostor = (material: number) => boolean;

/** Fails when mesh `mesh` draws an impostor material (`material`) but is not an impostor quad. */
function checkQuad(meshes: readonly (MeshDesc | undefined)[], materials: readonly (MaterialDesc | undefined)[], mesh: number, material: number, where: string): void {
  const problem = impostorQuadProblem(meshes[mesh]!);
  if (problem !== null) fail(`${where}: material ${material} (${materials[material]!.name}) is an impostor, but mesh ${mesh} (${meshes[mesh]!.name}) ${problem}`);
}

/** Fails when static `k` (placing mesh `s.mesh`) overrides an impostor with a plain material or the reverse, or puts an impostor on a mesh that is not a quad. */
function checkStatic(
  meshes: readonly (MeshDesc | undefined)[], materials: readonly (MaterialDesc | undefined)[], impostor: Impostor,
  s: { readonly mesh: number; readonly materials?: readonly number[] }, k: number,
): void {
  s.materials?.forEach((m, j) => {
    const own = meshes[s.mesh]!.submeshes[j]?.material ?? m;
    if (m !== undefined && impostor(m) !== impostor(own)) {
      fail(`static ${k}: material ${m} (${materials[m]!.name}) cannot replace material ${own} (${materials[own]!.name}) of mesh ${s.mesh}: an impostor material draws only on an impostor quad, which draws only with one`);
    }
    if (impostor(m ?? own)) checkQuad(meshes, materials, s.mesh, m ?? own, `static ${k}`);
  });
}

/** Refuses an impostor material on a mesh that is not an impostor quad (its own submeshes and the statics' material overrides). */
export function checkImpostorContent(
  meshes: readonly MeshDesc[], statics: readonly { readonly mesh: number; readonly materials?: readonly number[] }[],
  materials: readonly MaterialDesc[],
): void {
  const impostor = (m: number): boolean => materials[m] !== undefined && impostorFeatures(materials[m]) !== 0;
  if (!materials.some((_, m) => impostor(m))) return;
  meshes.forEach((mesh, i) => mesh.submeshes.forEach((sm) => { if (impostor(sm.material)) checkQuad(meshes, materials, i, sm.material, `mesh ${i}`); }));
  statics.forEach((s, k) => checkStatic(meshes, materials, impostor, s, k));
}

/**
 * The same rules for what a scene edit adds: its meshes (new or replacing one) and its statics, against the scene's
 * meshes and materials by content index (`meshes`, `materials`: before the edit; a released one is undefined) with
 * the edit's added to them. Run by both appliers when they prepare an edit.
 */
export function checkImpostorEdit(plan: EditPlan, meshes: readonly (MeshDesc | undefined)[], materials: readonly (MaterialDesc | undefined)[]): void {
  const allMaterials = [...materials];
  plan.addMaterials.descs.forEach((d, k) => { allMaterials[plan.addMaterials.first + k] = d; });
  const impostor = (m: number): boolean => allMaterials[m] !== undefined && impostorFeatures(allMaterials[m]!) !== 0;
  if (!allMaterials.some((_, m) => impostor(m))) return;
  const allMeshes = [...meshes];
  plan.addMeshes.descs.forEach((d, k) => { allMeshes[plan.addMeshes.first + k] = d; });
  for (const r of plan.replaceMeshes) allMeshes[r.index] = r.desc;
  const check = (i: number): void => allMeshes[i]!.submeshes.forEach((sm) => { if (impostor(sm.material)) checkQuad(allMeshes, allMaterials, i, sm.material, `mesh ${i}`); });
  plan.addMeshes.descs.forEach((_, k) => check(plan.addMeshes.first + k));
  for (const r of plan.replaceMeshes) check(r.index);
  plan.addStatics.descs.forEach((s, k) => checkStatic(allMeshes, allMaterials, impostor, s, plan.addStatics.first + k));
}

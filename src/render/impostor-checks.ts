// Where a baked impostor (MaterialDesc.impostor; materials.ts FEATURE_IMPOSTOR) can be drawn: on an impostor quad
// (src/asset/impostor-mesh.ts impostorQuad), whose mesh box is its bounding sphere's cube, so the instance record
// gives the impostor text (shaders/impostor-draw.wgsl.ts) the sphere's centre and radius; as statics that are never
// merged, since the quad turns to the camera about its instance; and not yet in an editable scene (RFC 22).

import { fail } from '../core/assert.ts';
import type { MaterialDesc, MeshDesc } from './content-types.ts';
import { impostorFeatures } from './materials.ts';

/** Why `mesh` cannot draw an impostor, or null: a static four-vertex quad whose box is a cube (impostorQuad's). */
export function impostorQuadProblem(mesh: Pick<MeshDesc, 'layout' | 'vertexCount' | 'morph' | 'secondaryUv' | 'aabbMin' | 'aabbMax'>): string | null {
  if (mesh.layout !== 'static') return 'is skinned';
  if (mesh.morph !== undefined) return 'has morph targets';
  if (mesh.secondaryUv !== undefined) return 'has a secondary UV set';
  if (mesh.vertexCount !== 4) return `has ${mesh.vertexCount} vertices, not an impostor quad's 4`;
  const ex = mesh.aabbMax[0] - mesh.aabbMin[0], ey = mesh.aabbMax[1] - mesh.aabbMin[1], ez = mesh.aabbMax[2] - mesh.aabbMin[2];
  const tol = 1e-5 * Math.max(ex, ey, ez);
  if (!(ex > 0) || Math.abs(ex - ey) > tol || Math.abs(ex - ez) > tol) return 'has a box that is not a cube (its bounding sphere\'s), as impostorQuad builds';
  return null;
}

/**
 * Refuses an impostor material on a mesh that is not an impostor quad (its own submeshes and the statics' material
 * overrides), and impostor materials in an editable scene.
 */
export function checkImpostorContent(
  meshes: readonly MeshDesc[], statics: readonly { readonly mesh: number; readonly materials?: readonly number[] }[],
  materials: readonly MaterialDesc[], editable: boolean,
): void {
  const impostor = (m: number): boolean => materials[m] !== undefined && impostorFeatures(materials[m]) !== 0;
  const first = materials.findIndex((_, m) => impostor(m));
  if (first < 0) return;
  if (editable) fail(`material ${first} (${materials[first].name}): impostor materials are not yet drawn in an editable scene (SceneOptions.editable)`);
  const check = (mesh: number, material: number, where: string): void => {
    if (!impostor(material)) return;
    const problem = impostorQuadProblem(meshes[mesh]);
    if (problem !== null) fail(`${where}: material ${material} (${materials[material].name}) is an impostor, but mesh ${mesh} (${meshes[mesh].name}) ${problem}`);
  };
  meshes.forEach((mesh, i) => mesh.submeshes.forEach((sm) => check(i, sm.material, `mesh ${i}`)));
  statics.forEach((s, k) => s.materials?.forEach((m, j) => {
    const own = meshes[s.mesh].submeshes[j]?.material ?? m;
    if (m !== undefined && impostor(m) !== impostor(own)) {
      fail(`static ${k}: material ${m} (${materials[m].name}) cannot replace material ${own} (${materials[own].name}) of mesh ${s.mesh}: an impostor material draws only on an impostor quad, which draws only with one`);
    }
    check(s.mesh, m ?? own, `static ${k}`);
  }));
}

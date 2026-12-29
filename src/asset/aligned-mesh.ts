// buildAlignedMesh and buildAlignedMeshes: buildMesh and buildMeshes on a grid that separate meshes share
// (position-grid.ts). Each pins the mesh's ranges to a box of 65,535 steps and adds the box of the rounded positions,
// which the mesh is culled by. Functions of their own, so that a page which does not call them carries nothing of them.

import { fail } from '../core/assert.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { buildMesh, buildMeshes, type MeshInput } from './mesh-builder.ts';
import { positionGrid, positionStepProblem } from './position-grid.ts';

/**
 * buildMesh with positions rounded to multiples of `positionStep` metres, in the mesh's own coordinates, so that
 * separate meshes that meet give one point the same float32 and no background shows between them.
 *
 * The step is a power of two (1/2048 rounds a corner by 0.25 mm at most). Use it for level geometry: the corners, and
 * the distances between the origins, of meshes that shall meet are multiples of the step. A mesh wider than 65,535
 * steps takes the step times the power of two that holds it, and its points may round apart from a finer mesh's. Meshes
 * built in one frame within 32,768 steps of its origin give the same float32 on every GPU; others differ by at most
 * step / 512 where the GPU fuses its multiply and add.
 *
 * The mesh has `positionStep`, an aabbMin and aabbMax 65,535 steps apart to decode with, and boundsMin and boundsMax,
 * the box it is culled by. To build it again with other values (SceneEdit.updateMesh), give it as `input.ranges`.
 * Skinned input is refused: a posed surface meets nothing exactly.
 */
export function buildAlignedMesh(input: MeshInput, positionStep: number): MeshDesc {
  const grid = pinned(input, positionStep, 'buildAlignedMesh');
  return culled(buildMesh(grid.input), grid.step);
}

/**
 * buildMeshes on the grid of buildAlignedMesh: an input of more than 65,535 vertices as several meshes, which share one
 * decode box and are each culled by the box of their own vertices.
 */
export function buildAlignedMeshes(input: MeshInput, positionStep: number): MeshDesc[] {
  const grid = pinned(input, positionStep, 'buildAlignedMeshes');
  return buildMeshes(grid.input).map((mesh) => culled(mesh, grid.step));
}

/** `input` with its ranges pinned to a box of the grid, and the step that box has. */
function pinned(input: MeshInput, positionStep: number, fn: string): { input: MeshInput; step: number } {
  const where = `${fn}: mesh '${input?.name}'`;
  const problem = positionStepProblem(positionStep);
  if (problem !== null) fail(`${where}: ${problem}`);
  if (input?.joints !== undefined) fail(`${where}: positionStep is for meshes that are not skinned`);
  if (input?.ranges !== undefined) {
    const step = (input.ranges as Partial<MeshDesc>).positionStep ?? positionStep;
    for (let c = 0; c < 3; c++) {
      if (input.ranges.aabbMax[c] - input.ranges.aabbMin[c] !== 65535 * step) fail(`${where}: ranges must be a box 65,535 steps of ${step} wide, as a mesh of buildAlignedMesh is`);
    }
    return { input, step };
  }
  const positions = input?.positions;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions?.length; i++) {
    // As float32, which is what buildMesh quantises.
    const v = Math.fround(positions[i]), c = i % 3;
    if (v < lo[c]) lo[c] = v;
    if (v > hi[c]) hi[c] = v;
  }
  // Positions that are not finite numbers are left for buildMesh to name.
  if (!(lo.every(Number.isFinite) && hi.every(Number.isFinite))) return { input, step: positionStep };
  const grid = positionGrid(lo, hi, positionStep);
  return { input: { ...input, ranges: { aabbMin: grid.offset, aabbMax: grid.offset.map((v, c) => v + grid.scale[c]) } }, step: grid.step };
}

/** The mesh with its step and the box of its own vertices, decoded from their codes: offset + code · step, exactly. */
function culled(mesh: MeshDesc, step: number): MeshDesc {
  const view = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  const stride = mesh.vertices.byteLength / mesh.vertexCount;
  const lo = [65535, 65535, 65535], hi = [0, 0, 0];
  for (let at = 0; at < view.byteLength; at += stride) {
    for (let c = 0; c < 3; c++) {
      const code = view.getUint16(at + c * 2, true);
      if (code < lo[c]) lo[c] = code;
      if (code > hi[c]) hi[c] = code;
    }
  }
  const box = (codes: number[]): number[] => codes.map((code, c) => mesh.aabbMin[c] + code * step);
  return { ...mesh, positionStep: step, boundsMin: box(lo), boundsMax: box(hi) };
}

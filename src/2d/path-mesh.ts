import { assert } from '../core/assert.ts';
import type { PathGeometry2D } from './vector-paths.ts';

// A reserved mesh can be larger than this edit. Checking its full buffers
// after copying would let a short edit reuse stale vertices or colors.
function validGeometry(positions: Float32Array, colors: Float32Array, indices: Uint32Array): boolean {
  if (!(positions instanceof Float32Array) || !(colors instanceof Float32Array) || !(indices instanceof Uint32Array) ||
    positions.length % 2 || colors.length !== positions.length * 2 || indices.length % 3) return false;
  const vertices = positions.length / 2;
  for (let i = 0; i < indices.length; i++) if (indices[i] >= vertices) return false;
  for (let i = 0; i < positions.length; i++) if (!Number.isFinite(positions[i])) return false;
  for (let i = 0; i < colors.length; i++) if (!Number.isFinite(colors[i])) return false;
  return true;
}

/** Use a dedicated mesh with reserved capacity for edits. Never pass the
 * borrowed arrays of a cached path as the writable destination. */
export function updatePathMesh(mesh: PathGeometry2D & {
  indexCount: number;
  changed(field: 'positions' | 'indices' | 'colors'): void;
}, data: PathGeometry2D): void {
  const { positions, colors, indices } = data;
  assert(positions.length <= mesh.positions.length && colors.length <= mesh.colors.length
    && indices.length <= mesh.indices.length, 'Path exceeds mesh capacity');
  if (indices.length) {
    assert(validGeometry(positions, colors, indices), '2D mesh: invalid vertex or triangle index');
    mesh.positions.set(positions);
    mesh.colors.set(colors);
    mesh.indices.set(indices);
    mesh.changed('positions');
    mesh.changed('colors');
    mesh.changed('indices');
  }
  mesh.indexCount = indices.length;
}

import { assert } from '../core/assert.ts';
import type { PathGeometry2D } from './vector-paths.ts';

/** Use a dedicated mesh with reserved capacity for edits. Never pass the
 * borrowed arrays of a cached path as the writable destination. */
export function updatePathMesh(mesh: PathGeometry2D & {
  indexCount: number;
  changed(field: 'positions' | 'indices' | 'colors'): void;
}, data: PathGeometry2D): void {
  assert(data.positions.length <= mesh.positions.length && data.colors.length <= mesh.colors.length
    && data.indices.length <= mesh.indices.length, 'Path exceeds mesh capacity');
  if (data.indices.length) {
    mesh.positions.set(data.positions);
    mesh.colors.set(data.colors);
    mesh.indices.set(data.indices);
    mesh.changed('positions');
    mesh.changed('colors');
    mesh.changed('indices');
  }
  mesh.indexCount = data.indices.length;
}

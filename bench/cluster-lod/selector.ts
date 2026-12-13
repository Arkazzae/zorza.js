import type { ClusterLodNode } from './types.ts';

/** The selector needs metadata only. Index payloads can be fetched after selection. */
export interface ClusterLodHierarchy {
  readonly nodes: readonly Pick<ClusterLodNode, 'bounds' | 'children' | 'error' | 'indexCount'>[];
  readonly root: number;
  readonly originalIndices: { readonly length: number };
  readonly fallbackReason: string | null;
}

export interface ClusterLodView {
  readonly position: ArrayLike<number>;
  /** View direction pointing into the scene. The selector normalizes it. */
  readonly forward: ArrayLike<number>;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly near: number;
  readonly projection: 'perspective' | 'orthographic';
  /** Actual vertical field of view, in radians. */
  readonly fovY?: number;
  /** Actual vertical span in world units. */
  readonly orthoHeight?: number;
  /** Actual projection aspect, when different from the output aspect. */
  readonly aspect?: number;
}

export interface ClusterLodInstance {
  /** Affine object-to-world matrix, column-major. Omit the instance for identity. */
  readonly matrix: ArrayLike<number>;
}

export type ClusterLodMode = 'cluster' | 'object' | 'original';

export interface ClusterLodSelection {
  /** Reused by the next select call. Only elements before count are selected. */
  readonly nodes: Uint32Array;
  readonly count: number;
  readonly original: boolean;
  readonly triangles: number;
}

/** Whole-object LOD cuts refine all branches to the same depth, with early leaves carried forward. */
export function clusterLodObjectLevels(tree: ClusterLodHierarchy): Uint32Array[] {
  const result: Uint32Array[] = [];
  if (tree.fallbackReason !== null) return result;
  const seen = new Uint8Array(tree.nodes.length);
  seen[tree.root] = 1;
  let current = [tree.root];
  for (;;) {
    const next: number[] = [];
    let refined = false;
    for (const id of current) {
      const node = tree.nodes[id];
      if (!node) throw new Error('Cluster LOD: invalid node index');
      if (!node.children.length) next.push(id);
      else {
        refined = true;
        for (const child of node.children) {
          if (!Number.isInteger(child) || child < 0 || child >= seen.length || seen[child]) {
            throw new Error('Cluster LOD: refinements must form a tree');
          }
          seen[child] = 1;
          next.push(child);
        }
      }
    }
    result.push(Uint32Array.from(current));
    if (!refined) return result;
    current = next;
  }
}

const EYE_X = 0, EYE_Y = 1, EYE_Z = 2, DIR_X = 3, DIR_Y = 4, DIR_Z = 5, SCALE = 6, PIXELS = 7, NEAR = 8;

export function prepareView(viewData: Float64Array, view: ClusterLodView, instance?: ClusterLodInstance): boolean {
  const { position, forward, outputWidth, outputHeight } = view;
  const eyeX = position[0], eyeY = position[1], eyeZ = position[2];
  const dirX = forward[0], dirY = forward[1], dirZ = forward[2];
  const length = Math.sqrt(dirX * dirX + dirY * dirY + dirZ * dirZ);
  const near = view.near;
  if (!(length > 0) || !Number.isFinite(length) || !Number.isFinite(eyeX) || !Number.isFinite(eyeY) || !Number.isFinite(eyeZ)
    || !(near > 0) || !Number.isFinite(near) || !(outputWidth > 0) || !(outputHeight > 0)) return false;
  viewData[EYE_X] = eyeX; viewData[EYE_Y] = eyeY; viewData[EYE_Z] = eyeZ;
  viewData[DIR_X] = dirX / length; viewData[DIR_Y] = dirY / length; viewData[DIR_Z] = dirZ / length;
  viewData[NEAR] = near;
  const aspect = view.aspect ?? outputWidth / outputHeight;
  if (!(aspect > 0) || !Number.isFinite(aspect)) return false;
  const pixelsPerVerticalSpan = Math.max(outputHeight, outputWidth / aspect);
  const perspective = view.projection === 'perspective';
  let pixels: number;
  if (perspective) {
    const fov = view.fovY ?? NaN;
    if (!(fov > 0 && fov < Math.PI)) return false;
    pixels = pixelsPerVerticalSpan / (2 * Math.tan(fov / 2));
  } else {
    const height = view.orthoHeight ?? NaN;
    if (view.projection !== 'orthographic' || !(height > 0) || !Number.isFinite(height)) return false;
    pixels = pixelsPerVerticalSpan / height;
  }
  if (!Number.isFinite(pixels) || !(pixels > 0)) return false;

  const matrix = instance?.matrix;
  viewData[PIXELS] = pixels;
  viewData[SCALE] = 1;
  if (!matrix) return true;
  if (matrix.length !== 16 || matrix[3] !== 0 || matrix[7] !== 0 || matrix[11] !== 0 || matrix[15] !== 1) return false;
  for (let i = 0; i < 16; i++) if (!Number.isFinite(matrix[i])) return false;
  const ax = matrix[0], ay = matrix[1], az = matrix[2];
  const bx = matrix[4], by = matrix[5], bz = matrix[6];
  const cx = matrix[8], cy = matrix[9], cz = matrix[10];
  // The operator norm is bounded by the square root of the largest absolute row sum of AᵀA.
  // Orthogonal axes attain the bound, including rotation with nonuniform or negative scale.
  const ab = Math.abs(ax * bx + ay * by + az * bz);
  const ac = Math.abs(ax * cx + ay * cy + az * cz);
  const bc = Math.abs(bx * cx + by * cy + bz * cz);
  const scale = Math.sqrt(Math.max(ax * ax + ay * ay + az * az + ab + ac,
    bx * bx + by * by + bz * bz + ab + bc, cx * cx + cy * cy + cz * cz + ac + bc));
  viewData[SCALE] = scale;
  return scale > 0 && Number.isFinite(scale);
}

export function createClusterLodSelector(tree: ClusterLodHierarchy): {
  select(view: ClusterLodView, instance?: ClusterLodInstance, pixelError?: number, mode?: ClusterLodMode): ClusterLodSelection;
} {
  const objectLevels = clusterLodObjectLevels(tree);
  const stack = new Uint32Array(tree.nodes.length);
  const result = { nodes: new Uint32Array(tree.nodes.length), count: 0, original: false, triangles: 0 };
  // Scratch belongs to this selector. It is overwritten for each input before traversing.
  let matrix: ArrayLike<number> | undefined;
  const viewData = new Float64Array(9);
  let perspective = true;

  function useOriginal(): ClusterLodSelection {
    result.count = 0;
    result.triangles = tree.originalIndices.length / 3;
    result.original = true;
    return result;
  }

  function accepts(node: ClusterLodHierarchy['nodes'][number], pixelError: number): boolean {
    if (!node.children.length) return true;
    const scale = viewData[SCALE], pixels = viewData[PIXELS];
    const center = node.bounds.center, radius = node.bounds.radius * scale;
    const x = center[0], y = center[1], z = center[2];
    const m = matrix;
    const dx = (m ? m[0] * x + m[4] * y + m[8] * z + m[12] : x) - viewData[EYE_X];
    const dy = (m ? m[1] * x + m[5] * y + m[9] * z + m[13] : y) - viewData[EYE_Y];
    const dz = (m ? m[2] * x + m[6] * y + m[10] * z + m[14] : z) - viewData[EYE_Z];
    const dirX = viewData[DIR_X], dirY = viewData[DIR_Y], dirZ = viewData[DIR_Z];
    const depth = dx * dirX + dy * dirY + dz * dirZ;
    const closest = depth - radius;
    if (!(closest > viewData[NEAR])) return false;
    const error = node.error * scale;
    if (!perspective) return error * pixels <= pixelError;
    // Over the enclosing sphere, bound the projection derivative using its minimum depth
    // and maximum distance from the optical axis. Depth-changing displacements count off axis.
    const rx = dx - depth * dirX, ry = dy - depth * dirY, rz = dz - depth * dirZ;
    const radial = (Math.sqrt(rx * rx + ry * ry + rz * rz) + radius) / closest;
    return (error / closest) * pixels * Math.sqrt(1 + radial * radial) <= pixelError;
  }

  function append(id: number): void {
    result.nodes[result.count++] = id;
    result.triangles += tree.nodes[id].indexCount / 3;
  }

  function select(view: ClusterLodView, instance?: ClusterLodInstance, pixelError = 1, mode: ClusterLodMode = 'cluster'): ClusterLodSelection {
    if (mode === 'original' || tree.fallbackReason !== null || !Number.isFinite(pixelError) || pixelError < 0
      || !prepareView(viewData, view, instance)) return useOriginal();
    matrix = instance?.matrix;
    perspective = view.projection === 'perspective';
    result.original = false;
    result.count = 0;
    result.triangles = 0;
    if (mode === 'object') {
      for (let i = 0; i < objectLevels.length; i++) {
        const level = objectLevels[i];
        let index = 0;
        while (index < level.length && accepts(tree.nodes[level[index]], pixelError)) index++;
        if (index < level.length) continue;
        for (let j = 0; j < level.length; j++) append(level[j]);
        return result;
      }
    }
    let pending = 0;
    stack[pending++] = tree.root;
    while (pending) {
      const id = stack[--pending], node = tree.nodes[id];
      if (accepts(node, pixelError)) append(id);
      else for (let i = node.children.length - 1; i >= 0; i--) stack[pending++] = node.children[i];
    }
    return result;
  }

  return { select };
}

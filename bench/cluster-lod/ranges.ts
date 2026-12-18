// Compare identical cuts, preserving the original packed tangent, normal, UV and position bytes.
// Only the shared mode touches internal geometry rows. No part of this experiment ships in the engine.
import type { Instance } from '../../src/scene/instance.ts';
import type { MeshDesc, Scene } from '../../src/engine.ts';
import { proveClusterLodFullCut } from './full-cut.ts';
import { createClusterLodSelector, clusterLodObjectLevels, type ClusterLodSelection, type ClusterLodView } from './selector.ts';
import { instances } from './track.ts';
import type { ClusterLodTree } from './types.ts';

export type Mode = 'original' | 'object' | 'cluster' | 'shared';

function mesh(source: MeshDesc, name: string, vertices: Uint8Array, indices: Uint32Array): MeshDesc {
  const count = vertices.length / 24;
  if (indices.some(v => v >= count)) throw Error('Index outside shared records');
  const wide = count > 65535;
  const array = wide ? indices : Uint16Array.from(indices);
  return { ...source, name, vertices, vertexCount: count, indices: new Uint8Array(array.buffer, array.byteOffset, array.byteLength),
    indexFormat: wide ? 'uint32' : 'uint16', submeshes: [{ firstIndex: 0, indexCount: indices.length, material: 0 }] };
}

export function copyCut(source: MeshDesc, name: string, indices: Uint32Array) {
  const local = new Map<number, number>();
  const remapped = indices.map(i => {
    if (i >= source.vertexCount) throw Error('Index outside packed mesh');
    if (!local.has(i)) local.set(i, local.size);
    return local.get(i)!;
  });
  const vertices = new Uint8Array(local.size * 24);
  for (const [id, at] of local) vertices.set(source.vertices.subarray(id * 24, id * 24 + 24), at * 24);
  // Same conservative source box in all four modes. This isolates submission from differences in culling.
  return mesh(source, name, vertices, remapped);
}

function gather(tree: ClusterLodTree, nodes: Uint32Array) {
  const indices = new Uint32Array(nodes.reduce((n, id) => n + tree.nodes[id].indexCount, 0));
  let cursor = 0;
  for (const id of nodes) {
    const { indexOffset, indexCount } = tree.nodes[id];
    indices.set(tree.indices.subarray(indexOffset, indexOffset + indexCount), cursor);
    cursor += indexCount;
  }
  return indices;
}

// Group adjacent selected nodes in breadth-first order. No allocation or index upload per cut.
export function sharedRanges(tree: ClusterLodTree) {
  const order = [tree.root];
  for (const id of order) order.push(...tree.nodes[id].children);
  const selected = new Uint8Array(order.length);
  const start = new Uint32Array(order.length), count = new Uint32Array(order.length);
  const indices = gather(tree, Uint32Array.from(order));
  function choose(cut: ClusterLodSelection) {
    selected.fill(0);
    for (let i = 0; i < cut.count; i++) selected[cut.nodes[i]] = 1;
    let offset = 0, ranges = 0, sum = 0;
    for (const id of order) {
      const n = tree.nodes[id].indexCount;
      if (selected[id]) {
        if (ranges && start[ranges - 1] + count[ranges - 1] === offset) count[ranges - 1] += n;
        else { start[ranges] = offset; count[ranges++] = n; }
        sum += n;
      }
      offset += n;
    }
    return sum === cut.triangles * 3 ? ranges : 0;
  }
  return { indices, start, count, choose };
}

export function prepareRanges(source: MeshDesc, tree: ClusterLodTree | null, mode: Mode, multi: boolean) {
  const placements = instances(multi);
  const meshes = [source];
  const full = tree && proveClusterLodFullCut(tree);
  const selector = tree && full && mode !== 'original' && source.indexFormat === 'uint16' ? createClusterLodSelector(tree) : null;
  const levels = tree && selector ? clusterLodObjectLevels(tree) : [];
  const shared = tree && selector && mode === 'shared' ? sharedRanges(tree) : null;
  const leaves = levels.at(-1)?.length ?? 0;
  if (tree && selector) {
    if (shared) {
      // The first mesh holds all levels once. The extra rows reserve independent dynamic draw slots and
      // identical quantisation boxes. Count their tiny backing triangles in upload and resident bytes.
      const indices = new Uint32Array(tree.originalIndices.length + shared.indices.length);
      indices.set(tree.originalIndices);
      indices.set(shared.indices, tree.originalIndices.length);
      meshes[0] = mesh(source, 'levels', source.vertices, indices);
      for (let i = 0; i < placements.length * leaves; i++) {
        meshes.push(mesh(source, 'slot' + i, source.vertices.slice(0, 72), Uint32Array.of(0, 1, 2)));
      }
    } else if (mode === 'object') {
      for (const [i, level] of levels.slice(0, -1).entries()) meshes.push(copyCut(source, 'level' + i, gather(tree, level)));
    } else {
      for (const [i, n] of tree.nodes.entries()) {
        meshes.push(copyCut(source, 'node' + i, tree.indices.subarray(n.indexOffset, n.indexOffset + n.indexCount)));
      }
    }
  }
  const slots = shared ? leaves + 1 : meshes.length;
  const rows = placements.map((instance, i) => ({
    instance, target: new Uint8Array(slots), visible: new Uint8Array(slots).fill(1), handles: new Array<Instance>(slots),
    mesh: Uint32Array.from({ length: slots }, (_, j) => shared && j ? i * leaves + j : j),
  }));
  function bind(scene: Scene, pixels: number) {
    const arena = shared ? scene.internal.arena : null;
    const base = arena?.firstGeometry[0] ?? 0;
    const first = (arena?.geometry.firstIndex[base] ?? 0) + source.submeshes[0].indexCount;
    if (arena) arena.geometry.indexCount[base] = source.submeshes[0].indexCount;
    for (const [material, row] of rows.entries()) {
      for (let i = 0; i < slots; i++) {
        row.handles[i] = scene.add(row.mesh[i], { position: row.instance.position, materials: [material] });
      }
    }
    const stats = { triangles: 0, ranges: 0, nodes: 0, shortcuts: 0 };
    return function select(view: ClusterLodView) {
      stats.triangles = stats.nodes = stats.ranges = stats.shortcuts = 0;
      for (const row of rows) {
        const { target, visible, handles } = row;
        target.fill(0);
        const cut = selector?.select(view, row.instance, pixels, mode === 'object' ? 'object' : 'cluster');
        if (cut && !cut.original && full && !full(cut)) {
          if (shared && arena) {
            const n = shared.choose(cut);
            const g = arena.geometry;
            for (let i = 0; i < n; i++) {
              const id = arena.firstGeometry[row.mesh[i + 1]];
              // A new range can reuse a visible slot. Invalidate its shadow coverage even if the
              // number of ranges stayed the same and the camera and transforms did not change.
              if (visible[i + 1] && (g.firstIndex[id] !== first + shared.start[i] || g.indexCount[id] !== shared.count[i])) {
                handles[i + 1].visible = false;
                visible[i + 1] = 0;
              }
              g.baseVertex[id] = g.baseVertex[base];
              g.firstIndex[id] = first + shared.start[i];
              g.indexCount[id] = shared.count[i];
              target[i + 1] = 1;
            }
          } else if (mode === 'object') {
            const i = levels.findIndex(level => level.length === cut.count && level.every((id, j) => id === cut.nodes[j]));
            if (i >= 0 && i < levels.length - 1) target[i + 1] = 1;
          } else {
            for (let i = 0; i < cut.count; i++) target[cut.nodes[i] + 1] = 1;
          }
        } else if (cut && !cut.original) stats.shortcuts++;
        if (!target.includes(1)) target[0] = 1;
        stats.triangles += target[0] ? source.submeshes[0].indexCount / 3 : cut!.triangles;
        stats.nodes += cut?.count ?? 0;
        for (let i = 0; i < slots; i++) {
          stats.ranges += target[i];
          if (target[i] !== visible[i]) {
            visible[i] = target[i];
            handles[i].visible = target[i] === 1;
          }
        }
      }
      return stats;
    };
  }
  const geometryBytes = meshes.reduce((n, m) => n + m.vertices.length + m.indices.length, 0);
  return { meshes, geometryBytes, bind, dynamicCapacity: placements.length * slots };
}

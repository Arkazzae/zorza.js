// A small directory replaces the all-in-one audit archive at runtime. One node is one page.
// The original draw stays resident and is used whenever a complete cut is unavailable.
import { digest } from './inputs.ts';
import { traversal } from './project.ts';
import type { ClusterLodHierarchy, ClusterLodSelection } from './selector.ts';
import type { ClusterLodTree } from './types.ts';
import { proveClusterLodFullCut } from './full-cut.ts';

export interface Directory extends ClusterLodHierarchy {
  source: string;
  nodes: (ClusterLodHierarchy['nodes'][number] & { sha256: string })[];
}

export async function makePages(tree: ClusterLodTree, source: string, write: (id: number, bytes: Uint8Array) => Promise<void>): Promise<Directory> {
  if (!proveClusterLodFullCut(tree) || tree.positions.length / 3 > 65535) throw Error('Invalid cluster LOD page source');
  const nodes: Directory['nodes'] = [];
  for (const [id, node] of tree.nodes.entries()) {
    const { bounds, error, indexCount, indexOffset, children } = node;
    const bytes = new Uint8Array(indexCount * 2);
    const out = new DataView(bytes.buffer);
    for (let i = 0; i < indexCount; i++) {
      const index = tree.indices[indexOffset + i];
      if (!(index < tree.positions.length / 3)) throw Error('Invalid page vertex');
      out.setUint16(i * 2, index, true);
    }
    nodes.push({ bounds, error, children, indexCount, sha256: await digest(bytes) });
    await write(id, bytes);
  }
  return { source, root: tree.root, nodes, originalIndices: { length: tree.originalIndices.length }, fallbackReason: null };
}

export function checkDirectory(dir: Directory, source: string, indexCount: number) {
  if (dir.source !== source || dir.originalIndices?.length !== indexCount || dir.fallbackReason !== null
    || !Array.isArray(dir.nodes) || !dir.nodes.length || dir.nodes.length > 65535) throw Error('Invalid cluster LOD directory');
  let fullCount = 0, leaves = 0;
  for (const n of dir.nodes) {
    if (!Array.isArray(n.children) || !Number.isSafeInteger(n.indexCount) || n.indexCount <= 0
      || n.indexCount > indexCount || n.indexCount % 3 || !(n.error >= 0 && Number.isFinite(n.error))
      || !Array.isArray(n.bounds?.center) || n.bounds.center.length !== 3 || !n.bounds.center.every(Number.isFinite)
      || !(n.bounds.radius >= 0 && Number.isFinite(n.bounds.radius)) || !/^[0-9a-f]{64}$/.test(n.sha256)) {
      throw Error('Invalid cluster LOD page metadata');
    }
    if (!n.children.length) { fullCount += n.indexCount; leaves++; }
  }
  if (fullCount !== indexCount) throw Error('Incomplete leaf coverage');
  traversal(dir);
  return leaves;
}

/** Reject both short and overlong bodies, including chunked responses. */
export async function readPage(response: Response, expected: number) {
  if (!response.ok || !response.body) throw Error('Missing cluster LOD detail');
  const bytes = new Uint8Array(expected);
  const reader = response.body.getReader();
  let filled = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.byteLength > expected - filled) {
        await reader.cancel();
        throw Error('Oversized cluster LOD detail');
      }
      bytes.set(part.value, filled);
      filled += part.value.byteLength;
    }
  } finally { reader.releaseLock(); }
  if (filled !== expected) throw Error('Truncated cluster LOD detail');
  return bytes;
}

/** Serial requests bound memory in flight to one new payload. A failed page never replaces good data. */
export function pageCache(dir: Directory, vertexCount: number, capacity: number, allowance: number,
  read: (id: number) => Promise<Uint8Array>) {
  if (![capacity, allowance].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid cluster LOD streaming budget');
  const resident = new Map<number, Uint16Array>();
  const failed = new Set<number>();
  const stats = { requests: 0, fetched: 0, errors: 0, evictions: 0, used: 0, peak: 0, maxRequested: 0, capacity, allowance };

  async function load(cuts: readonly ClusterLodSelection[], signal?: AbortSignal) {
    const wanted = new Set<number>();
    let reserved = 0;
    for (const cut of cuts) {
      if (cut.original) continue;
      let extra = 0;
      for (let i = 0; i < cut.count; i++) {
        const id = cut.nodes[i];
        const size = dir.nodes[id].indexCount * 2;
        if (failed.has(id) || size > allowance) { extra = Infinity; break; }
        if (!wanted.has(id)) extra += size;
      }
      // Admit whole cuts only. A never-fitting cut cannot churn the cache indefinitely.
      if (reserved + extra > capacity) continue;
      reserved += extra;
      for (let i = 0; i < cut.count; i++) wanted.add(cut.nodes[i]);
    }
    let requested = 0;
    for (const id of wanted) {
      if (signal?.aborted) break;
      const hit = resident.get(id);
      if (hit) { resident.delete(id); resident.set(id, hit); continue; }
      const node = dir.nodes[id], bytes = node.indexCount * 2;
      if (requested + bytes > allowance) continue;
      requested += bytes;
      stats.requests++;
      try {
        const page = await read(id);
        stats.fetched += page.byteLength;
        if (page.byteLength !== bytes || await digest(page) !== node.sha256) throw Error('Invalid cluster LOD page');
        if (signal?.aborted) break;
        const view = new DataView(page.buffer, page.byteOffset, bytes);
        const indices = new Uint16Array(node.indexCount);
        for (let i = 0; i < indices.length; i++) {
          indices[i] = view.getUint16(2 * i, true);
          if (indices[i] >= vertexCount) throw Error('Invalid page index');
        }
        for (const [victim, data] of resident) {
          if (stats.used + bytes <= capacity) break;
          if (wanted.has(victim)) continue;
          resident.delete(victim);
          stats.used -= data.byteLength;
          stats.evictions++;
        }
        resident.set(id, indices);
        stats.used += bytes;
        stats.peak = Math.max(stats.peak, stats.used);
      } catch {
        if (signal?.aborted) break;
        failed.add(id);
        stats.errors++;
      }
    }
    stats.maxRequested = Math.max(stats.maxRequested, requested);
  }

  // Never publish a partial replacement. A missing child leaves the full source visible.
  function copy(cut: ClusterLodSelection, target: Uint16Array) {
    if (cut.original || !cut.count || cut.triangles * 3 > target.length) return 0;
    let count = 0;
    for (let i = 0; i < cut.count; i++) {
      const page = resident.get(cut.nodes[i]);
      if (!page || count + page.length > target.length) return 0;
      count += page.length;
    }
    if (count !== cut.triangles * 3) return 0;
    let cursor = 0;
    for (let i = 0; i < cut.count; i++) {
      const page = resident.get(cut.nodes[i])!;
      target.set(page, cursor);
      cursor += page.length;
    }
    return cursor;
  }
  return { load, copy, stats };
}

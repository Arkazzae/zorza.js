import type { ClusterLodSelection } from './selector.ts';
import type { ClusterLodTree } from './types.ts';

type Counts = [forward: number, reverse: number];
interface Topology {
  readonly edges: Map<string, Counts>;
  readonly vertices: Map<string, string>;
  readonly faces: Set<string>;
  triangles: number;
  duplicates: number;
  invalid: number;
}

export interface ClusterLodAudit {
  readonly valid: boolean;
  readonly triangles: number;
  readonly missingSourceTriangles: number;
  readonly repeatedSourceTriangles: number;
  readonly sourceOpenEdges: number;
  readonly sourceAttributeOpenEdges: number;
  /** Differences on the whole cut, in the welded position topology. */
  readonly newOpenEdges: number;
  readonly missingOpenEdges: number;
  /** Differences on the whole cut when vertices are also split by UV and normal. */
  readonly newAttributeOpenEdges: number;
  readonly missingAttributeOpenEdges: number;
  readonly issues: readonly string[];
}

function topology(): Topology {
  return { edges: new Map(), vertices: new Map(), faces: new Set(), triangles: 0, duplicates: 0, invalid: 0 };
}

function root(vertices: Map<string, string>, vertex: string): string {
  let parent = vertices.get(vertex);
  if (parent === undefined) {
    vertices.set(vertex, vertex);
    return vertex;
  }
  while (parent !== vertex) {
    const next: string = vertices.get(parent)!;
    vertices.set(vertex, next);
    vertex = parent;
    parent = next;
  }
  return vertex;
}

function edge(mesh: Topology, a: string, b: string): void {
  const forward = a < b, key = forward ? `${a}|${b}` : `${b}|${a}`;
  let counts = mesh.edges.get(key);
  if (!counts) mesh.edges.set(key, counts = [0, 0]);
  counts[forward ? 0 : 1]++;
  const ra = root(mesh.vertices, a), rb = root(mesh.vertices, b);
  if (ra !== rb) mesh.vertices.set(rb, ra);
}

function triangle(mesh: Topology, a: string, b: string, c: string): void {
  const key = [a, b, c].sort().join('|');
  if (mesh.faces.has(key)) mesh.duplicates++;
  else mesh.faces.add(key);
  mesh.triangles++;
  edge(mesh, a, b);
  edge(mesh, b, c);
  edge(mesh, c, a);
}

interface Surface { position: Topology; attributes: Topology }

function emptySurface(): Surface {
  return { position: topology(), attributes: topology() };
}

function compareEdges(source: Topology, selected: Topology): {
  added: number; missing: number; nonManifold: number; topologyChanged: boolean;
} {
  let added = 0, missing = 0, nonManifold = 0;
  let sourceComponents = 0, selectedComponents = 0;
  for (const [vertex, parent] of source.vertices) if (vertex === parent) sourceComponents++;
  for (const [vertex, parent] of selected.vertices) if (vertex === parent) selectedComponents++;
  for (const key of new Set([...source.edges.keys(), ...selected.edges.keys()])) {
    const orig = source.edges.get(key), cut = selected.edges.get(key);
    const before = orig ? orig[0] - orig[1] : 0, after = cut ? cut[0] - cut[1] : 0;
    for (const direction of [-1, 1]) {
      const delta = Math.max(0, after * direction) - Math.max(0, before * direction);
      added += Math.max(0, delta);
      missing += Math.max(0, -delta);
    }
    if (cut && cut[0] + cut[1] > 2 && cut[0] + cut[1] > (orig ? orig[0] + orig[1] : 0)) nonManifold++;
  }
  const euler = (mesh: Topology) => mesh.vertices.size - mesh.edges.size + mesh.triangles;
  return { added, missing, nonManifold, topologyChanged: sourceComponents !== selectedComponents || euler(source) !== euler(selected) };
}

function openEdges(mesh: Topology): number {
  let total = 0;
  for (const [forward, reverse] of mesh.edges.values()) total += Math.abs(forward - reverse);
  return total;
}

/** Rebuild source and cut topology from indices and vertex attributes. No builder topology tables are used. */
export function auditClusterLodCut(tree: ClusterLodTree, cut: ClusterLodSelection): ClusterLodAudit {
  const issues: string[] = [];
  const { positions, normals, uvs, originalIndices, indices } = tree;
  const vertices = positions.length / 3;
  const count = originalIndices.length / 3;
  const positionKeys: string[] = [], attributeKeys: string[] = [];
  if (!Number.isInteger(vertices) || normals.length !== positions.length || uvs.length !== vertices * 2
    || !Number.isInteger(count)) issues.push('inconsistent source array lengths');
  for (let i = 0; i < vertices; i++) {
    const p = i * 3, uv = i * 2;
    const values = [positions[p], positions[p + 1], positions[p + 2], normals[p], normals[p + 1], normals[p + 2], uvs[uv], uvs[uv + 1]];
    if (!values.every(Number.isFinite)) {
      issues.push(`invalid vertex ${i}`);
      continue;
    }
    positionKeys[i] = values.slice(0, 3).join(',');
    attributeKeys[i] = values.join(',');
  }

  function add(surface: Surface, buffer: Uint32Array, offset: number): void {
    const a = buffer[offset], b = buffer[offset + 1], c = buffer[offset + 2];
    if (positionKeys[a] === undefined || positionKeys[b] === undefined || positionKeys[c] === undefined) {
      surface.position.invalid++;
      return;
    }
    const p = a * 3, q = b * 3, r = c * 3;
    const ux = positions[q] - positions[p], uy = positions[q + 1] - positions[p + 1], uz = positions[q + 2] - positions[p + 2];
    const vx = positions[r] - positions[p], vy = positions[r + 1] - positions[p + 1], vz = positions[r + 2] - positions[p + 2];
    if (uy * vz === uz * vy && uz * vx === ux * vz && ux * vy === uy * vx) {
      surface.position.invalid++;
      return;
    }
    triangle(surface.position, positionKeys[a], positionKeys[b], positionKeys[c]);
    triangle(surface.attributes, attributeKeys[a], attributeKeys[b], attributeKeys[c]);
  }

  const original = emptySurface(), selected = emptySurface();
  for (let i = 0; i < originalIndices.length; i += 3) add(original, originalIndices, i);
  let triangles = 0, missingSourceTriangles = 0, repeatedSourceTriangles = 0;
  if (cut.original) {
    triangles = count;
    if (cut.count !== 0) issues.push('an original cut also selected hierarchy nodes');
    if (originalIndices.some(id => positionKeys[id] === undefined)) issues.push('original cut has an invalid index');
  } else {
    if (original.position.invalid) issues.push('source contains invalid or degenerate triangles');
    if (tree.fallbackReason !== null) issues.push('a fallback tree must draw the original');
    const visits = new Uint8Array(Math.floor(count)), selectedNodes = new Set<number>();
    if (!Number.isInteger(cut.count) || cut.count < 0 || cut.count > cut.nodes.length) issues.push('invalid selector count');
    const entries = Math.max(0, Math.min(cut.nodes.length, cut.count));
    for (let i = 0; i < entries; i++) {
      const id = cut.nodes[i], node = tree.nodes[id];
      if (!node || selectedNodes.has(id)) {
        issues.push(`invalid or repeated node ${id}`);
        continue;
      }
      selectedNodes.add(id);
      const source = emptySurface(), patch = emptySurface();
      if (!node.sourceTriangles.length) issues.push(`node ${id} covers no source triangles`);
      for (const sourceId of node.sourceTriangles) {
        if (sourceId >= count) {
          issues.push(`node ${id} claims invalid source triangle ${sourceId}`);
          continue;
        }
        if (visits[sourceId]) repeatedSourceTriangles++;
        visits[sourceId] = 1;
        add(source, originalIndices, sourceId * 3);
      }
      const { indexOffset, indexCount } = node;
      if (!Number.isSafeInteger(indexOffset) || indexOffset < 0 || indexOffset % 3 || !Number.isSafeInteger(indexCount)
        || indexCount < 3 || indexCount % 3 || indexOffset + indexCount > indices.length) {
        issues.push(`node ${id} has an invalid index range`);
        continue;
      }
      for (let offset = indexOffset; offset < indexOffset + indexCount; offset += 3) {
        add(patch, indices, offset);
        add(selected, indices, offset);
      }
      triangles += indexCount / 3;
      for (const kind of ['position', 'attributes'] as const) {
        const { added, missing, nonManifold, topologyChanged } = compareEdges(source[kind], patch[kind]);
        if (added || missing || nonManifold || topologyChanged) issues.push(`node ${id} changed its ${kind} topology or boundary`);
      }
    }
    for (const visit of visits) if (!visit) missingSourceTriangles++;
    if (missingSourceTriangles || repeatedSourceTriangles) issues.push('cut does not cover every source triangle exactly once');
    if (selected.position.invalid || selected.position.duplicates > original.position.duplicates) issues.push('cut contains invalid or duplicate triangles');
  }
  if (triangles !== cut.triangles) issues.push('selector triangle count does not match the drawn indices');
  const geometric = compareEdges(original.position, cut.original ? original.position : selected.position);
  const attributed = compareEdges(original.attributes, cut.original ? original.attributes : selected.attributes);
  if (geometric.added || geometric.missing || geometric.nonManifold || geometric.topologyChanged) issues.push('complete cut changed its position topology or boundary');
  if (attributed.added || attributed.missing || attributed.nonManifold || attributed.topologyChanged) issues.push('complete cut changed its attribute topology or boundary');
  return {
    valid: issues.length === 0, triangles, missingSourceTriangles, repeatedSourceTriangles,
    sourceOpenEdges: openEdges(original.position), sourceAttributeOpenEdges: openEdges(original.attributes),
    newOpenEdges: geometric.added, missingOpenEdges: geometric.missing,
    newAttributeOpenEdges: attributed.added, missingAttributeOpenEdges: attributed.missing, issues,
  };
}

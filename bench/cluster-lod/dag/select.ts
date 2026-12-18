import type { ClusterLodBounds } from '../types.ts';
import { createClusterLodSelector, type ClusterLodHierarchy, type ClusterLodInstance, type ClusterLodView } from '../selector.ts';
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';

export interface ClusterLodDagSelection {
  /** Reused by the next select call. Only elements before count are selected. */
  readonly clusters: Uint32Array;
  readonly count: number;
  readonly triangles: number;
  /** True when the view, instance or τ was rejected or the DAG fell back: draw the original instead. */
  readonly original: boolean;
}

interface ProbeNode {
  readonly bounds: ClusterLodBounds;
  readonly error: number;
  readonly children: readonly number[];
  readonly indexCount: number;
}

/**
 * Decision C4. A cluster is drawn when the error of the group that produced it projects to at most τ pixels
 * and the error of the group it belongs to projects to more than τ. A leaf's produced-by test always passes
 * and a parentless cluster's belongs-to test always fails. Both tests use group spheres, so the clusters of
 * one group switch together and no traversal order is involved.
 *
 * The projection is accepts() of selector.ts, reached through its exported selector: one probe hierarchy
 * holds a root that never accepts (error Infinity) over one node per group, each with a private leaf child.
 * The walk tests every group node once; a group node in the result means its error projects to at most τ.
 */
export function createClusterLodDagSelector(dag: ClusterLodDag): {
  select(view: ClusterLodView, instance?: ClusterLodInstance, pixelError?: number): ClusterLodDagSelection;
  /** Per group, 1 when its error projected to at most τ in the last select call. */
  readonly accepted: Uint8Array;
} {
  const groups = dag.groups.length;
  const nodes: ProbeNode[] = [{ bounds: { center: [0, 0, 0], radius: 0 }, error: Infinity, children: [], indexCount: 0 }];
  const top: number[] = [];
  for (const group of dag.groups) {
    top.push(nodes.length);
    nodes.push({ bounds: group.bounds, error: group.error, children: [nodes.length + 1], indexCount: 0 });
    nodes.push({ bounds: group.bounds, error: 0, children: [], indexCount: 0 });
  }
  nodes[0] = { ...nodes[0], children: top };
  const probe: ClusterLodHierarchy = { nodes, root: 0, originalIndices: { length: 0 }, fallbackReason: null };
  const projector = createClusterLodSelector(probe);
  const accepted = new Uint8Array(groups);
  const result = { clusters: new Uint32Array(dag.clusters.length), count: 0, triangles: 0, original: false };

  function select(view: ClusterLodView, instance?: ClusterLodInstance, pixelError = 1): ClusterLodDagSelection {
    result.count = 0;
    result.triangles = 0;
    accepted.fill(0);
    const probed = projector.select(view, instance, pixelError, 'cluster');
    result.original = dag.fallbackReason !== null || probed.original;
    if (result.original) {
      result.triangles = dag.originalIndices.length / 3;
      return result;
    }
    for (let i = 0; i < probed.count; i++) {
      const node = probed.nodes[i];
      if (node % 2 === 1) accepted[(node - 1) / 2] = 1;
    }
    const { clusters } = dag;
    for (let c = 0; c < clusters.length; c++) {
      const { producedBy, belongsTo } = clusters[c];
      if ((producedBy < 0 || accepted[producedBy]) && (belongsTo < 0 || !accepted[belongsTo])) {
        result.clusters[result.count++] = c;
        result.triangles += clusters[c].indexCount / 3;
      }
    }
    return result;
  }

  return { select, accepted };
}

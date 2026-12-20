// Selected model nodes (PackInput.nodes, TocModel.nodes): the nodes of a model the pack author wants to address at
// run time, a door's hinge or an empty camera mount, picked by unique name or by glTF node index. Everything about
// the selection that can be wrong is reported here, at pack time, naming the file and the selector: a name no node
// has, a name several nodes share (with their indices, to select one of them), an index out of range, a node the
// packed scene does not reach, a node selected twice.

import { GlbError } from './glb.ts';
import type { Glb, NodeInfo } from './glb.ts';

/** A node selector: the node's name (unique among the nodes of the packed scene) or its glTF node index. */
export type NodeSelector = string | number;

/** The name a selected node is stored under: its glTF name, else `node<index>` (as rigid.ts names joints). */
export function selectedNodeName(glb: Glb, node: number): string {
  const name = (glb.json.nodes ?? [])[node]?.name;
  return typeof name === 'string' && name ? name : `node${node}`;
}

/** The glTF node indices `selectors` name, in their order. Throws a GlbError for any selector that names no single node of the scene. */
export function resolveSelection(glb: Glb, nodes: NodeInfo, selectors: readonly NodeSelector[]): number[] {
  const nodeDefs: any[] = glb.json.nodes ?? [];
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: node selection: ${msg}`);
  };
  const label = (node: number): string => (typeof nodeDefs[node]?.name === 'string' && nodeDefs[node].name ? `${node} ('${nodeDefs[node].name}')` : `${node}`);
  const out: number[] = [];
  const by = new Map<number, string>();
  // Read each selector once. Index only the requested names, retaining scene order for ambiguity diagnostics.
  const requested = [...selectors];
  const matches = new Map<string, number[]>();
  for (const sel of requested) if (typeof sel === 'string') matches.set(sel, []);
  if (matches.size) for (const i of nodes.order) matches.get(nodeDefs[i].name)?.push(i);
  for (const sel of requested) {
    let node: number;
    let what: string;
    if (typeof sel === 'number') {
      what = `index ${sel}`;
      if (!Number.isInteger(sel) || sel < 0) fail(`${sel} is not a node index (a non-negative integer) or a name`);
      if (sel >= nodeDefs.length) fail(`selects node index ${sel}; the file has ${nodeDefs.length} nodes`);
      if (!nodes.world[sel]) fail(`selects node ${label(sel)}, which is not in the packed scene`);
      node = sel;
    } else if (typeof sel === 'string') {
      what = `'${sel}'`;
      if (sel === '') fail('selects a node by an empty name');
      const named = matches.get(sel)!;
      if (named.length === 0) {
        const outside = nodeDefs.findIndex((n) => n?.name === sel);
        fail(outside >= 0 ? `selects node ${label(outside)}, which is not in the packed scene` : `no node is named '${sel}'`);
      }
      if (named.length > 1) fail(`${named.length} nodes are named '${sel}' (indices ${named.join(', ')}); select one by its index`);
      node = named[0];
    } else {
      return fail(`${JSON.stringify(sel)} is not a node name or index`);
    }
    const first = by.get(node);
    if (first !== undefined) fail(`selects node ${label(node)} twice (as ${first} and as ${what})`);
    by.set(node, what);
    out.push(node);
  }
  return out;
}

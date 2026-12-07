// Selected model nodes (TocModel.nodes): the nodes of a packed model its author chose to keep addressable, a door's
// hinge or an empty camera mount. The packer makes each one a joint of the model's skeleton, so a placement poses it
// through its AnimInstance as it poses any joint (write `input` and set `dirty`, or let a clip, IK or look-at move
// it), attachments follow it with `joint: { source, index }`, and the scene's nodeWorldPose reads where it is. Two
// placements are two AnimInstances, each with its own pose.
//
// A node is looked up once, at load, by its unique name or its model-local id (its position in TocModel.nodes, the
// order the author listed the selection in); the answer is its joint index, which every later call takes.
// Load-time code: lookups allocate their messages and throw on a miss.

import type { TocModelNode } from '../asset/pack-format.ts';
import type { Pack } from '../asset/pack-reader.ts';
import { fail } from '../core/assert.ts';

/** The selected nodes of one packed model, in id order (an empty list for a model without any). */
export interface ModelNodes {
  /** The model's name in its pack, for messages. */
  readonly model: string;
  readonly list: readonly TocModelNode[];
}

/** The selected nodes of `model` in `pack` (TocModel.nodes); an empty list when its author selected none. */
export function modelNodes(pack: Pack, model: string): ModelNodes {
  const entry = pack.toc.models[pack.modelIndex(model)];
  return { model, list: entry.nodes ?? [] };
}

/**
 * The joint of a selected node, by its name or its model-local id (an integer: its position in `nodes.list`).
 * Throws, naming the model and listing its selected nodes, when no node matches or when the name is shared by
 * several (two nodes selected by index can share a name; look those up by id).
 */
export function nodeJoint(nodes: ModelNodes, key: string | number): number {
  const names = (): string => (nodes.list.length === 0
    ? 'it has no selected nodes (select them when packing: tools/pack.ts --node)'
    : `its selected nodes are ${nodes.list.map((n, id) => `${id} '${n.name}'`).join(', ')}`);
  if (typeof key === 'number') {
    if (!Number.isInteger(key) || key < 0 || key >= nodes.list.length) fail(`nodeJoint: model '${nodes.model}' has no selected node with id ${key}; ${names()}`);
    return nodes.list[key].joint;
  }
  let found = -1;
  for (let id = 0; id < nodes.list.length; id++) {
    if (nodes.list[id].name !== key) continue;
    if (found >= 0) fail(`nodeJoint: model '${nodes.model}' has several selected nodes named '${key}' (ids ${found} and ${id}); look one up by its id`);
    found = id;
  }
  if (found < 0) fail(`nodeJoint: model '${nodes.model}' has no selected node named '${key}'; ${names()}`);
  return nodes.list[found].joint;
}

// Rigid node animation, packed as a synthetic skeleton. A model whose clips
// move plain nodes (wheels, a loader arm) has no skin, yet the pack and the
// runtime animate joints only. So the animated nodes become joints, every
// vertex follows one joint with full weight, and the clips are the ordinary
// joint clips: nothing in the format, the reader or src/anim knows the
// difference.
//
// The runtime composes model[j] = model[parent] · T · R · S from one shared
// root matrix (src/anim/skinning.ts), and clips replace a joint's T, R or S
// with the node's own key values. A node's world transform is that product
// only if every transform on its path is a joint's. So, besides the animated
// nodes, each never-animated node above one of them that has a transform of
// its own is a joint too (nodes that are exactly identity add nothing and are
// left out). Joint 0 is a root that never moves; all geometry that follows no
// animated node is bound to it, which keeps the model one skinned mesh.
//
// Nodes the pack author selects (PackInput.nodes, TocModel.nodes) are joints of
// the same skeleton whether or not a clip moves them, and so are empty nodes
// (a camera mount) when selected: the game poses them per placement through
// the ordinary pose evaluation, and attachments and world-pose queries name
// them by joint. A model with neither animated nor selected nodes never comes
// here and keeps its static bake.
//
// Geometry is baked into model space at the rest pose, as static geometry is,
// and a joint's inverse bind matrix is the inverse of its rest transform:
// identity joint matrices draw the rest pose, and at time t a vertex lands at
// world(t) · world(rest)⁻¹ · baked position.

import { skeletonSectionLayout } from '../../src/asset/pack-format.ts';
import { GlbError } from './glb.ts';
import type { Glb, NodeInfo } from './glb.ts';
import { isIdentity, mat4Decompose, mat4FromTRS, mat4Identity, mat4InvertAffine, mat4Mul, quatNormalized } from './math.ts';
import type { Mat4 } from './math.ts';
import type { VertexStreams } from '../../src/asset/vertex-streams.ts';
import { MAX_JOINTS } from './skin.ts';
import type { BuiltSkeleton } from './skin.ts';

export const RIGID_SKELETON_NAME = 'nodes';
/** In brackets so it cannot be mistaken for, or hide, a node of the same name. */
export const RIGID_ROOT_JOINT = '(root)';

export interface AnimatedNodes {
  /** Nodes that clips move and that static meshes move with, parents first; empty when the model has none. */
  nodes: number[];
  /** Those among them (and other targets) with a rotation channel. */
  rotating: Set<number>;
}

export interface RigidSkeleton extends BuiltSkeleton {
  /** Per glTF node: the joint its geometry follows (its nearest animated or selected ancestor or itself), else the root joint 0. */
  follows: Int32Array;
  /** Per glTF node: 1 when clips move it. */
  animated: Uint8Array;
  animatedCount: number;
  /** Per glTF node: 1 when the pack author selected it (PackInput.nodes). */
  selected: Uint8Array;
  /** Selected nodes that no clip moves (the others count in animatedCount). */
  selectedCount: number;
  /** Joints of never-animated, unselected nodes that only carry a transform above an animated or selected node. */
  staticCount: number;
}

/**
 * The nodes rigid animation is about: targets of translation, rotation or
 * scale channels that are in the scene, are not joints of a skin in use, and
 * have a static mesh at or below them. A target that moves no mesh (a camera,
 * an empty) needs no joint and is left to buildClips, which reports it.
 */
export function findAnimatedNodes(glb: Glb, nodes: NodeInfo, skinJoints: ReadonlySet<number>): AnimatedNodes {
  const nodeDefs: any[] = glb.json.nodes ?? [];
  const targets = new Set<number>();
  const rotating = new Set<number>();
  for (const anim of glb.json.animations ?? []) {
    // Malformed animations are reported by buildClips with their index and name; this only collects targets.
    if (!Array.isArray(anim?.channels)) continue;
    for (const ch of anim.channels) {
      const node = ch?.target?.node;
      const path = ch?.target?.path;
      if (!Number.isInteger(node) || node < 0 || node >= nodeDefs.length) continue;
      if (path !== 'translation' && path !== 'rotation' && path !== 'scale') continue;
      if (!nodes.world[node] || skinJoints.has(node)) continue;
      targets.add(node);
      if (path === 'rotation') rotating.add(node);
    }
  }
  if (targets.size === 0) return { nodes: [], rotating };
  // Children come after their parents in `order`, so one backward pass carries "has a static mesh" upwards.
  // Not through a skin's joint: a static mesh hung on a joint is baked at rest and reported as such, as
  // it always was, and must not turn an animated node above the skeleton into a case of this file.
  const meshBelow = new Uint8Array(nodeDefs.length);
  for (let k = nodes.order.length - 1; k >= 0; k--) {
    const i = nodes.order[k];
    if (nodeDefs[i].mesh !== undefined && nodeDefs[i].skin === undefined) meshBelow[i] = 1;
    if (meshBelow[i] && nodes.parent[i] !== -1 && !skinJoints.has(i)) meshBelow[nodes.parent[i]] = 1;
  }
  return { nodes: nodes.order.filter((i) => targets.has(i) && meshBelow[i] === 1), rotating };
}

/**
 * The skeleton of a model without a skin whose nodes move: those clips animate (`animatedNodes`) and those the
 * pack author selected (`selected`, glTF node indices in the packed scene). Either list can be empty.
 */
export function buildRigidSkeleton(
  glb: Glb, nodes: NodeInfo, animatedNodes: AnimatedNodes, warn: (m: string) => void, selected: readonly number[] = [],
): RigidSkeleton {
  const nodeDefs: any[] = glb.json.nodes;
  const nodeCount = nodeDefs.length;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: rigid node animation: ${msg}`);
  };
  const nameOf = (node: number): string => (typeof nodeDefs[node].name === 'string' && nodeDefs[node].name ? nodeDefs[node].name : `node${node}`);

  const animated = new Uint8Array(nodeCount);
  for (const a of animatedNodes.nodes) animated[a] = 1;
  const chosen = new Uint8Array(nodeCount);
  for (const s of selected) chosen[s] = 1;
  // Nodes that move: a joint each, followed by the geometry at and below them.
  const moving = nodes.order.filter((i) => animated[i] === 1 || chosen[i] === 1);
  const selectedCount = moving.length - animatedNodes.nodes.length;
  // Ancestors of moving nodes: their transforms are part of what the moving nodes compose with.
  const above = new Uint8Array(nodeCount);
  for (const a of moving) {
    for (let p = nodes.parent[a]; p !== -1 && !above[p]; p = nodes.parent[p]) above[p] = 1;
  }
  const jointNodes = nodes.order.filter((i) => animated[i] === 1 || chosen[i] === 1 || (above[i] === 1 && !isIdentity(nodes.local[i])));
  const jointCount = 1 + jointNodes.length;
  const staticCount = jointNodes.length - moving.length;
  if (jointCount > MAX_JOINTS) {
    fail(
      `needs ${jointCount} joints (${animatedNodes.nodes.length} animated nodes, ${selectedCount > 0 ? `${selectedCount} other selected nodes, ` : ''}` +
        `${staticCount} transformed nodes above them and the root); the skinned vertex layout stores joint indices as uint8 (max ${MAX_JOINTS})`,
    );
  }
  const jointOf = new Int32Array(nodeCount);
  jointNodes.forEach((node, k) => (jointOf[node] = k + 1));
  // Parents come first in `order`, so a node's parent already knows which joint it follows.
  const follows = new Int32Array(nodeCount);
  for (const i of nodes.order) follows[i] = animated[i] || chosen[i] ? jointOf[i] : nodes.parent[i] === -1 ? 0 : follows[nodes.parent[i]];

  const layout = skeletonSectionLayout(jointCount);
  const data = new Float32Array(layout.floatCount);
  data.set(mat4Identity(), layout.rootMatrix);
  data.set(mat4Identity(), layout.inverseBind);
  data.set([0, 0, 0, 1], layout.restRotation);
  data.set([1, 1, 1], layout.restScale);
  const names = [RIGID_ROOT_JOINT];
  const parents = [-1];
  const rest: Mat4[] = [mat4Identity()];
  const nodeToJoint = new Map<number, number>();
  jointNodes.forEach((node, k) => {
    const j = k + 1;
    let parent = 0;
    for (let p = nodes.parent[node]; p !== -1; p = nodes.parent[p]) {
      if (jointOf[p] > 0) {
        parent = jointOf[p];
        break;
      }
    }
    let trs = nodes.trs[node];
    if (!trs) {
      warn(`${glb.file}: joint node ${node} uses a matrix; decomposed into TRS for the rest pose`);
      trs = mat4Decompose(nodes.local[node]);
    }
    data.set(trs.t, layout.restTranslation + j * 3);
    data.set(trs.r, layout.restRotation + j * 4);
    data.set(trs.s, layout.restScale + j * 3);
    // The rest transform as the runtime will compose it, from the float32 values just stored, so that
    // the inverse bind cancels it exactly and the rest pose draws the baked positions.
    const t = Array.from(data.subarray(layout.restTranslation + j * 3, layout.restTranslation + j * 3 + 3));
    const r = quatNormalized(Array.from(data.subarray(layout.restRotation + j * 4, layout.restRotation + j * 4 + 4))) as number[];
    const s = Array.from(data.subarray(layout.restScale + j * 3, layout.restScale + j * 3 + 3));
    rest.push(mat4Mul(rest[parent], mat4FromTRS(t, r, s)));
    // It must be the node's own rest transform. TRS nodes always are; a matrix that shears has no TRS form.
    const world = nodes.world[node] as Mat4;
    let size = 1;
    for (let i = 0; i < 16; i++) size = Math.max(size, Math.abs(world[i]));
    for (let i = 0; i < 16; i++) {
      if (!(Math.abs(rest[j][i] - world[i]) <= 1e-4 * size)) {
        fail(`node '${nameOf(node)}' has a transform that translation, rotation and scale cannot express (a matrix that shears)`);
      }
    }
    const inverse = mat4InvertAffine(rest[j]);
    if (!inverse) fail(`node '${nameOf(node)}' has a singular rest transform (a zero scale on it or above it), so nothing can follow it`);
    data.set(inverse as Mat4, layout.inverseBind + j * 16);
    names.push(nameOf(node));
    parents.push(parent);
    nodeToJoint.set(node, j);
  });

  // A turn below a non-uniform scale is a shear in model space. Positions go through the full joint
  // matrix and stay exact; normals assume a uniformly scaled rotation (ARCHITECTURE.md §2).
  const uneven = (node: number): boolean => {
    const s = (nodes.trs[node] ?? mat4Decompose(nodes.local[node])).s.map(Math.abs);
    const hi = Math.max(s[0], s[1], s[2]);
    return hi - Math.min(s[0], s[1], s[2]) > 1e-4 * hi;
  };
  // A selected node is the game's to turn, so it counts as turning wherever a clip does not.
  const shearedOf = (list: readonly number[]): string[] => {
    const out: string[] = [];
    for (const a of list) {
      for (let p = nodes.parent[a]; p !== -1; p = nodes.parent[p]) {
        if (uneven(p)) {
          out.push(`'${nameOf(a)}' below '${nameOf(p)}'`);
          break;
        }
      }
    }
    return out;
  };
  const shearNote = 'their positions are exact, their shading is approximate while turned (joint matrices assume uniform scale for normals)';
  const sheared = shearedOf(animatedNodes.nodes.filter((a) => animatedNodes.rotating.has(a)));
  if (sheared.length > 0) {
    warn(
      `${glb.file}: ${sheared.length} animated nodes turn below a non-uniformly scaled node (${sheared.slice(0, 3).join(', ')}` +
        `${sheared.length > 3 ? ', …' : ''}); ${shearNote}`,
    );
  }
  const shearedSelected = shearedOf(moving.filter((a) => chosen[a] === 1 && !animatedNodes.rotating.has(a)));
  if (shearedSelected.length > 0) {
    warn(
      `${glb.file}: ${shearedSelected.length} selected nodes sit below a non-uniformly scaled node (${shearedSelected.slice(0, 3).join(', ')}` +
        `${shearedSelected.length > 3 ? ', …' : ''}); turned by the game, ${shearNote}`,
    );
  }

  return {
    skin: -1,
    name: RIGID_SKELETON_NAME,
    jointCount,
    names,
    parents,
    data,
    slotToJoint: new Int32Array(0),
    nodeToJoint,
    follows,
    animated,
    animatedCount: animatedNodes.nodes.length,
    selected: chosen,
    selectedCount,
    staticCount,
  };
}

/** Binds every vertex of a baked primitive to one joint with full weight. */
export function bindToJoint(streams: VertexStreams, joint: number): void {
  const joints = new Uint8Array(streams.count * 4);
  const weights = new Uint8Array(streams.count * 4);
  for (let v = 0; v < streams.count; v++) {
    joints[v * 4] = joint;
    weights[v * 4] = 255;
  }
  streams.joints = joints;
  streams.weights = weights;
}

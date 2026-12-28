// The rigs of one model: the skins its nodes use, the skeleton made from the nodes its clips move (rigid.ts), the
// nodes and vertex attributes the input selects, and its morph targets with the weights its clips reach. Hands on
// the skeletons the model is written with (rigs) and, per morphed node, its default weights and the rig that
// drives them.

import { attributeFormatProblem, parseAttributeSelection, type VertexAttributeFormat } from '../core/attribute-format.ts';
import { vertexAttributeNameProblem } from '../asset/pack-format.ts';
import { GlbError, chargeBytes, chargeSteps, readFloatAccessor } from './glb.ts';
import type { Glb, NodeInfo } from './glb.ts';
import { buildRigidSkeleton, findAnimatedNodes } from './rigid.ts';
import type { RigidSkeleton } from './rigid.ts';
import { resolveSelection, selectedNodeName } from './select.ts';
import { buildSkeleton, weightsSkeleton } from './skin.ts';
import type { BuiltSkeleton } from './skin.ts';
import type { PackBuild } from './build-state.ts';
import type { ModelBuild } from './build-model.ts';

/** A model with its rigs: what rigModel hands the placement of its nodes. */
export interface RiggedModel extends ModelBuild {
  /** The skins in use, in skin-index order, as skeletons. */
  readonly built: BuiltSkeleton[];
  /** Per node, 1 when an ancestor is a joint of a skin. */
  readonly underJoint: Uint8Array;
  readonly skinToLocal: Map<number, number>;
  /** The application vertex attributes the input selects (PackInput.attributes). */
  readonly attributes: readonly string[];
  /** The compact format of those stored in one, by name (attribute-format.ts); the rest are float32. */
  readonly attributeFormats: ReadonlyMap<string, VertexAttributeFormat>;
  /** The selected nodes (PackInput.nodes), by node index. */
  readonly selected: number[];
  /** The skeleton made from the model's animated or selected nodes, if any. */
  readonly rigid: RigidSkeleton | null;
  /** Per node whose mesh has morph targets, how many. */
  readonly morphTargets: Map<number, number>;
  readonly weightKeys: Map<number, Float64Array>;
  /** The skeletons the model is written with. */
  readonly rigs: BuiltSkeleton[];
  readonly morphOf: Map<number, { defaults: number[]; names: string[] | null; rig: number; first: number }>;
}

/**
 * Morph targets of a glTF mesh: how many each of its primitives has. glTF requires the same number in every
 * primitive (they share the mesh's weights); a mesh that breaks that is refused.
 */
function targetCountOf(file: string, meshDefs: any[], meshIndex: number): number {
  const mesh = meshDefs[meshIndex];
  if (!Array.isArray(mesh?.primitives)) return 0;
  const counts = mesh.primitives.map((p: any) => (Array.isArray(p?.targets) ? p.targets.length : 0));
  if (counts.some((c: number) => c !== counts[0])) {
    throw new GlbError(
      `${file}: meshes[${meshIndex}]${typeof mesh.name === 'string' ? ` ('${mesh.name}')` : ''}: its primitives have different numbers of morph targets ` +
        `(${counts.join(', ')}); glTF requires the same number in every primitive of a mesh`,
    );
  }
  // A clip's weights channel counts the weights it drives in 16 bits of its path word (skin.ts), so 65,536 would wrap.
  if ((counts[0] ?? 0) > MAX_MORPH_TARGETS) {
    throw new GlbError(
      `${file}: meshes[${meshIndex}]${typeof mesh.name === 'string' ? ` ('${mesh.name}')` : ''}: has ${counts[0]} morph targets; ` +
        `a pack holds at most ${MAX_MORPH_TARGETS} for a mesh`,
    );
  }
  return counts[0] ?? 0;
}

/** Morph targets a mesh may have in a pack: what a clip's weights channel can count (bits 16–31 of its path word). */
const MAX_MORPH_TARGETS = 65535;

/** Hermite basis functions h10 and h11 reach at most 4/27 in magnitude on [0, 1]. */
const HERMITE_TANGENT_REACH = 4 / 27;

/**
 * The weights clips give each morphed node's targets: per node, two per target, the lowest and highest
 * value any 'weights' channel reaches (+∞ and −∞ for a target no channel animates). Step and linear
 * channels reach their key values; a cubic-spline segment stays within its end values widened by 4/27 of
 * each end's tangent times the segment's length. Malformed channels are skipped here: buildClips reports them.
 */
function scanWeightKeys(glb: Glb, morphTargets: ReadonlyMap<number, number>): Map<number, Float64Array> {
  const out = new Map<number, Float64Array>();
  for (const anim of glb.json.animations ?? []) {
    if (!Array.isArray(anim?.channels) || !Array.isArray(anim.samplers)) continue;
    for (const ch of anim.channels) {
      const node = ch?.target?.node;
      const T = morphTargets.get(node);
      if (ch?.target?.path !== 'weights' || T === undefined) continue;
      let range = out.get(node);
      if (!range) {
        range = new Float64Array(T * 2);
        for (let t = 0; t < T; t++) { range[t * 2] = Infinity; range[t * 2 + 1] = -Infinity; }
        out.set(node, range);
      }
      const sampler = anim.samplers[ch.sampler];
      let times: Float32Array, values: Float32Array;
      try {
        times = readFloatAccessor(glb, sampler?.input, 'weights input', ['SCALAR']).data;
        values = readFloatAccessor(glb, sampler?.output, 'weights output', ['SCALAR']).data;
      } catch {
        continue;
      }
      const keys = times.length;
      const r = range;
      const reach = (t: number, lo: number, hi: number): void => {
        if (lo < r[t * 2]) r[t * 2] = lo;
        if (hi > r[t * 2 + 1]) r[t * 2 + 1] = hi;
      };
      if (sampler.interpolation === 'CUBICSPLINE') {
        if (values.length !== keys * 3 * T) continue;
        for (let k = 0; k < keys; k++) {
          for (let t = 0; t < T; t++) {
            const v = values[(k * 3 + 1) * T + t];
            reach(t, v, v);
            if (k + 1 === keys) continue;
            const dt = times[k + 1] - times[k];
            const p1 = values[((k + 1) * 3 + 1) * T + t];
            const m = HERMITE_TANGENT_REACH * (Math.abs(values[(k * 3 + 2) * T + t] * dt) + Math.abs(values[((k + 1) * 3) * T + t] * dt));
            reach(t, Math.min(v, p1) - m, Math.max(v, p1) + m);
          }
        }
      } else {
        if (values.length !== keys * T) continue;
        for (let i = 0; i < values.length; i++) reach(i % T, values[i], values[i]);
      }
    }
  }
  return out;
}

/** Parents come first. Reuse the union of all skins' joints, regardless of the number of skeletons. */
function underJoints(nodes: NodeInfo, joints: ReadonlySet<number>): Uint8Array {
  const under = new Uint8Array(nodes.parent.length);
  if (!joints.size) return under;
  for (const i of nodes.order) {
    const p = nodes.parent[i];
    if (p !== -1 && (under[p] === 1 || joints.has(p))) under[i] = 1;
  }
  return under;
}

/** The model's skins, rigid skeleton, selections and morph targets, checked in the order the packer always has. */
export function rigModel(build: PackBuild, model: ModelBuild): RiggedModel {
  const { options, warn } = build;
  const { input, glb, json, nodes, nodeDefs, meshDefs } = model;
  const separator = ' in some primitives and ';

  // Skins in use, in skin-index order.
  const skinsUsed = new Set<number>();
  for (const i of nodes.order) {
    const n = nodeDefs[i];
    if (n.mesh === undefined) continue;
    if (!Number.isInteger(n.mesh) || n.mesh < 0 || n.mesh >= meshDefs.length) {
      throw new GlbError(`${input.file}: nodes[${i}] refers to missing mesh ${n.mesh}`);
    }
    if (n.skin !== undefined) {
      if (!Number.isInteger(n.skin) || n.skin < 0 || n.skin >= (json.skins ?? []).length) {
        throw new GlbError(`${input.file}: nodes[${i}] refers to missing skin ${n.skin}`);
      }
      skinsUsed.add(n.skin);
    }
  }
  const built = [...skinsUsed].sort((a, b) => a - b).map((s) => buildSkeleton(glb, s, nodes, warn));
  const skinToLocal = new Map<number, number>();
  built.forEach((b, k) => skinToLocal.set(b.skin, k));

  // Rigid node animation: clips that move plain nodes with static meshes below them. Such a model
  // is packed as one skinned mesh on a skeleton made from those nodes (rigid.ts). A model without
  // any goes through none of this and is packed as it always was.
  const skinJoints = new Set<number>();
  for (const b of built) for (const node of b.nodeToJoint.keys()) skinJoints.add(node);
  const underJoint = underJoints(nodes, skinJoints);
  const animatedNodes = findAnimatedNodes(glb, nodes, skinJoints);
  // Selected vertex attributes: names a mesh can have, each once (in any case), and of one size in every primitive
  // that has them, since meshes match attributes by name; a name no primitive has fails, as a missing node does.
  // A selection may name the format its values are stored in ('bounce:unorm8x4'); one of two values or more that is
  // normalized bytes in every primitive is kept as such without one. A scalar takes 4 bytes either way, so it stays
  // float32, which an engine older than 0.9.0 reads.
  const selections = (input.attributes ?? []).map(parseAttributeSelection), attributes = selections.map((s) => s.name);
  const attributeFormats = new Map<string, VertexAttributeFormat>();
  attributes.forEach((name, k) => {
    const problem = vertexAttributeNameProblem(name);
    if (problem !== null) throw new GlbError(`${input.file}: attribute '${String(name)}' ${problem}`);
    if (attributes.findIndex((other) => other.toLowerCase() === name.toLowerCase()) !== k) {
      throw new GlbError(`${input.file}: attribute '${name}' is selected twice`);
    }
    const types = new Set<string>();
    let unormBytes = true;
    for (const m of meshDefs) {
      for (const p of Array.isArray(m?.primitives) ? m.primitives : []) {
        const accessor = p?.attributes?.[`_${name}`];
        if (accessor === undefined) continue;
        const a = json.accessors?.[accessor];
        types.add(String(a?.type));
        unormBytes &&= a?.componentType === 5121 && a.normalized === true;
      }
    }
    if (types.size === 0) throw new GlbError(`${input.file}: attribute '${name}' is selected, but no primitive has a _${name} attribute`);
    if (types.size > 1) throw new GlbError(`${input.file}: attribute '${name}' is ${[...types].join(separator)} in others; a mesh attribute has one size`);
    const size = ['SCALAR', 'VEC2', 'VEC3', 'VEC4'].indexOf([...types][0]) + 1;
    const format = selections[k].format ?? (unormBytes && size > 1 ? 'unorm8x4' : 'float32');
    const unfit = attributeFormatProblem(format, size);
    if (unfit !== null) throw new GlbError(`${input.file}: attribute '${name}' ${unfit}`);
    if (format !== 'float32') attributeFormats.set(name, format);
  });
  // Selected nodes (select.ts): joints of the skeleton made from the moving nodes, or of the model's skin.
  const selected = input.nodes && input.nodes.length > 0 ? resolveSelection(glb, nodes, input.nodes) : [];
  if (built.length > 0) {
    for (const node of selected) {
      if (!built[0].nodeToJoint.has(node)) {
        throw new GlbError(
          `${input.file}: node selection: node ${node} ('${selectedNodeName(glb, node)}') is not a joint of the model's ` +
            `${built.length > 1 ? 'first ' : ''}skin; in a model with a skin only that skin's joints can be selected`,
        );
      }
    }
  }
  let rigid: RigidSkeleton | null = null;
  const animate = animatedNodes.nodes.length > 0 && options.nodeAnimation !== false;
  if (animatedNodes.nodes.length > 0) {
    const count = animatedNodes.nodes.length;
    const some = animatedNodes.nodes.slice(0, 3).map((i) => `'${nodeDefs[i].name ?? i}'`).join(', ') + (count > 3 ? ', …' : '');
    if (options.nodeAnimation === false) {
      warn(`${input.file}: node animation is switched off: ${count} animated nodes (${some}) are packed at rest, as static geometry`);
    } else if (built.length > 0) {
      // One mesh cannot follow a skin and a second skeleton made from nodes, and a model lists one skeleton.
      throw new GlbError(
        `${input.file}: animates ${count} nodes that carry static meshes (${some}) in a model that also has a skin; ` +
          `rigid node animation and a skin in one model are not supported`,
      );
    }
  }
  if (built.length === 0 && (animate || selected.length > 0)) {
    rigid = buildRigidSkeleton(glb, nodes, animate ? animatedNodes : { nodes: [], rotating: animatedNodes.rotating }, warn, selected);
  }
  // Morph targets: every node whose mesh has them is a mesh of its own (its primitives share the node's
  // weights, which nothing else does), with the weights its clips animate on one of the model's skeletons.
  const morphTargets = new Map<number, number>();
  for (const i of nodes.order) {
    const n = nodeDefs[i];
    if (n.mesh === undefined) continue;
    const count = targetCountOf(input.file, meshDefs, n.mesh);
    if (count === 0) continue;
    // Each node of a morphed mesh carries a weight per target (defaults, ranges, its skeleton's weights), before any
    // vertex is read: a mesh of 65,535 targets placed by many nodes multiplies them.
    chargeBytes(glb, count * 64, `keeping ${count} morph weights for nodes[${i}]`);
    chargeSteps(glb, count, `keeping ${count} morph weights for nodes[${i}]`);
    morphTargets.set(i, count);
  }
  const weightKeys = scanWeightKeys(glb, morphTargets);

  // The skeletons the model is written with: its skins, or the one made from its animated nodes; and when
  // clips animate the weights of a mesh no skeleton moves, one that carries those weights only.
  const rigs: BuiltSkeleton[] = rigid ? [rigid] : [...built];
  if (rigs.length === 0 && [...weightKeys.keys()].some((i) => nodeDefs[i].skin === undefined)) rigs.push(weightsSkeleton());
  // Per morphed node: its default weights, and the skeleton (index into rigs) and first weight its clips drive.
  const morphOf = new Map<number, { defaults: number[]; names: string[] | null; rig: number; first: number }>();
  for (const [i, count] of morphTargets) {
    const n = nodeDefs[i];
    const mesh = meshDefs[n.mesh];
    const where = `node '${n.name ?? i}'`;
    const given = Array.isArray(n.weights) ? n.weights : Array.isArray(mesh.weights) ? mesh.weights : null;
    const defaults: number[] = [];
    for (let t = 0; t < count; t++) {
      const w = given?.[t];
      defaults.push(typeof w === 'number' && Number.isFinite(w) ? Math.fround(w) : 0);
    }
    if (given && given.length !== count) {
      warn(`${input.file}: ${where} gives ${given.length} morph weights for ${count} targets; ${given.length > count ? 'the extra ones are ignored' : 'the missing ones are 0'}`);
    }
    const names = mesh.extras?.targetNames;
    let rig = -1, first = 0;
    if (weightKeys.has(i)) {
      rig = n.skin !== undefined && !rigid ? (skinToLocal.get(n.skin) as number) : 0;
      const r = rigs[rig];
      r.morphWeights ??= [];
      r.weightsOf ??= new Map();
      first = r.morphWeights.length;
      r.morphWeights.push(...defaults);
      r.weightsOf.set(i, { first, count });
    }
    morphOf.set(i, {
      defaults,
      names: Array.isArray(names) && names.length === count && names.every((s) => typeof s === 'string') ? names : null,
      rig,
      first,
    });
  }
  return Object.assign(model, { built, underJoint, skinToLocal, attributes, attributeFormats, selected, rigid, morphTargets, weightKeys, rigs, morphOf });
}

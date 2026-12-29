// PackInput.statics: every node that places a mesh is a static of its own, with the flags the caller's function gives
// it. A mesh is kept once, as with sharedGeometry (shared.ts), and each static is a placement of it; a mesh that an
// instance cannot show as baking would (sheared, a volume material, points or lines beside triangles) is baked for its
// one node, with a placement at the model's origin. All records of a model share one section (placements.ts).

import type { MeshPlacement } from '../asset/placements.ts';
import { GlbError, chargeBytes } from './glb.ts';
import { INSTANCING_EXTENSION, readNodeInstances } from './instancing.ts';
import type { Mat4 } from './math.ts';
import { MAX_PLACEMENTS, TRIANGLE_MODES, bakedMesh, placementOf } from './shared.ts';
import type { RiggedModel } from './build-rigs.ts';

/** @experimental The node PackInput.statics is asked about. */
export interface PackStaticNode {
  /** The glTF node's name, else `node<index>`. */
  readonly name: string;
  /** Its glTF node index. */
  readonly index: number;
  /** The EXT_mesh_gpu_instancing instance asked about, or −1 for a node that places its mesh itself. */
  readonly instance: number;
  /** The node's `extras` as the file has them; undefined without. */
  readonly extras: unknown;
}

/** @experimental The flags of one static (PackInput.statics); what is left out keeps the engine's default. */
export interface PackStatic {
  /** Light channels it receives (StaticInstanceDesc.lightMask). Default: all. */
  readonly lightMask?: number;
  /** Draws into shadow maps. Default true. */
  readonly castShadows?: boolean;
  /** Visibility bits, not 0 (StaticInstanceDesc.visibility). Default 1. */
  readonly visibility?: number;
  /** The scene edit group it is added in (an integer from 0 to 2³¹ − 1); 0, the default, is no group. */
  readonly group?: number;
}

const KEYS = ['lightMask', 'castShadows', 'visibility', 'group'];

/** The flags the caller gave node `node`, checked. */
function flagsOf(model: RiggedModel, node: PackStaticNode): PackStatic {
  const where = `${model.input.file}: statics of node '${node.name}'${node.instance < 0 ? '' : ` instance ${node.instance}`}`;
  const given: unknown = model.input.statics!(node);
  if (given === undefined || given === null) return {};
  if (typeof given !== 'object' || Array.isArray(given)) throw new GlbError(`${where}: the function returned neither an object nor nothing`);
  for (const key of Object.keys(given)) {
    if (!KEYS.includes(key)) throw new GlbError(`${where}: unknown key '${key}'; it takes lightMask, castShadows, visibility and group`);
  }
  const { lightMask, castShadows, visibility, group } = given as PackStatic;
  const bits = (v: unknown, min: number, max: number): boolean => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
  if (lightMask !== undefined && !bits(lightMask, -0x80000000, 0xffffffff)) throw new GlbError(`${where}: lightMask ${String(lightMask)} is not 32 bits`);
  if (visibility !== undefined && (!bits(visibility, -0x80000000, 0xffffffff) || visibility >>> 0 === 0)) {
    throw new GlbError(`${where}: visibility ${String(visibility)} is not a non-zero 32-bit integer`);
  }
  if (group !== undefined && !bits(group, 0, 0x7fffffff)) throw new GlbError(`${where}: group ${String(group)} is not an integer from 0 to 2147483647`);
  if (castShadows !== undefined && typeof castShadows !== 'boolean') throw new GlbError(`${where}: castShadows must be a boolean`);
  return {
    ...(lightMask === undefined || lightMask >>> 0 === 0xffffffff ? {} : { lightMask: lightMask >>> 0 }),
    ...(castShadows === false ? { castShadows } : {}),
    ...(visibility === undefined || visibility >>> 0 === 1 ? {} : { visibility: visibility >>> 0 }),
    ...(group === undefined || group === 0 ? {} : { group }),
  };
}

/** What one node's mesh becomes under PackInput.statics. */
export interface StaticPlan {
  /** A placement per copy; empty for a node nothing of shows (a scale of 0). */
  readonly placements: MeshPlacement[];
  /** True when the node's mesh is baked in model space for this node alone, instead of being shared. */
  readonly baked: boolean;
}

/** Why the nodes of `model` cannot be statics at all, or null. */
function refusal(model: RiggedModel): string | null {
  const { input, rigid, morphTargets } = model;
  // Assigned to `reason`, the name under which the production build codes a phrase (tools/error-codes.ts).
  let reason: string | null = null;
  if (input.authored === true) reason = 'authored keeps the node hierarchy, which statics replace';
  else if (rigid) reason = 'the model has animated or selected nodes (nodeAnimation: false packs it at rest)';
  else if (morphTargets.size > 0) reason = 'the model has morph targets';
  return reason;
}

/** The statics of every node with triangles and no skin, by node index, in node order. */
export function planStatics(model: RiggedModel): Map<number, StaticPlan> {
  const { input, glb, nodes, nodeDefs, meshDefs } = model;
  const reason = refusal(model);
  if (reason !== null) throw new GlbError(`${input.file}: statics: ${reason}`);
  if (typeof input.statics !== 'function') throw new GlbError(`${input.file}: statics must be a function`);
  const out = new Map<number, StaticPlan>();
  const copies = new Map<number, number>();
  for (const i of nodes.order) {
    const n = nodeDefs[i];
    const primitives: any[] = n.mesh === undefined ? [] : meshDefs[n.mesh]?.primitives ?? [];
    if (n.skin !== undefined || !Array.isArray(primitives) || !primitives.some((p) => TRIANGLE_MODES.includes(p?.mode ?? 4))) continue;
    const name = typeof n.name === 'string' && n.name ? n.name : `node${i}`;
    const instances = readNodeInstances(glb, i, nodes.world[i] as Mat4);
    const count = instances ? instances.count : 1;
    chargeBytes(glb, count * 224, `the statics of nodes[${i}]`);
    let baked = bakedMesh(model, meshDefs[n.mesh]) !== null;
    const placements: MeshPlacement[] = [];
    for (let k = 0; k < count; k++) {
      const at = placementOf(instances ? instances.world(k) : (nodes.world[i] as Mat4));
      if (at === 'empty') continue;
      if (at === null) { baked = true; break; }
      placements.push({ ...at, node: i, instance: instances ? k : -1 });
    }
    if (baked) {
      if (instances) {
        throw new GlbError(`${input.file}: statics: node '${name}' has ${INSTANCING_EXTENSION} copies of a mesh that cannot be shared (sheared, a volume material, or points or lines beside triangles)`);
      }
      placements.length = 0;
      placements.push({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], node: i, instance: -1 });
    }
    for (let k = 0; k < placements.length; k++) {
      const extras: unknown = n.extras;
      placements[k] = { ...placements[k], ...flagsOf(model, { name, index: i, instance: placements[k].instance, extras }) };
    }
    if (!baked) {
      const total = (copies.get(n.mesh) ?? 0) + placements.length;
      if (total > MAX_PLACEMENTS) throw new GlbError(`${input.file}: meshes[${n.mesh}] is placed over ${MAX_PLACEMENTS} times`);
      copies.set(n.mesh, total);
    }
    out.set(i, { placements, baked });
  }
  return out;
}

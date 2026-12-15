// EXT_mesh_gpu_instancing, expanded when packing. The pack bakes static
// geometry into model space (ARCHITECTURE.md §8), so an instanced node needs
// nothing new in the format: every instance is one more placement of the
// node's mesh, with the matrix an ordinary node at that place would have, and
// it goes through the same extraction as one.
//
// What the specification fixes: the instance transform is T · R · S built from
// the TRANSLATION, ROTATION and SCALE accessors (each optional), applied in
// the node's local space before the node's world transform; all accessors of
// a node have the same count; TRANSLATION and SCALE are float VEC3, ROTATION
// is a VEC4 quaternion in floats or normalised signed bytes or shorts. The
// mesh is not drawn a further time at the node itself, and the node's
// children are not multiplied (they keep the node's own transform).

import { GlbError, readFloatAccessor } from './glb.ts';
import type { Glb } from './glb.ts';
import { mat4FromTRS, mat4Mul, quatNormalized } from './math.ts';
import type { Mat4 } from './math.ts';

export const INSTANCING_EXTENSION = 'EXT_mesh_gpu_instancing';

/**
 * Vertices one model may gain from expanded instances. An instance costs the
 * file a few bytes (none, when only a custom attribute's count declares it)
 * and the pack a whole copy of the mesh, so without a limit a small file could
 * ask for more memory than the machine has. No model meant for a pack (16 MiB,
 * 24 bytes a vertex) comes near it.
 */
export const MAX_EXPANDED_VERTICES = 1 << 26;

export interface NodeInstances {
  count: number;
  /**
   * Model-space matrix of instance `k`: node world · T · R · S. Computed when
   * asked for, so nothing is allocated per instance before the caller has
   * checked the count against MAX_EXPANDED_VERTICES.
   */
  world(k: number): Mat4;
  /** Custom attribute names ('_' prefix) found on the node; they are not packed. */
  custom: string[];
}

const COMPONENT_NAMES: Record<number, string> = {
  5120: 'BYTE',
  5121: 'UNSIGNED_BYTE',
  5122: 'SHORT',
  5123: 'UNSIGNED_SHORT',
  5125: 'UNSIGNED_INT',
  5126: 'FLOAT',
};

/**
 * Reads the instances of a node, or returns null when the node does not use
 * the extension. Fails on what cannot be baked (a skinned node) and on data
 * the specification forbids, naming the file and the node.
 */
export function readNodeInstances(glb: Glb, nodeIndex: number, nodeWorld: Mat4): NodeInstances | null {
  const node = glb.json.nodes[nodeIndex];
  const ext = node.extensions?.[INSTANCING_EXTENSION];
  if (ext === undefined) return null;
  const where = `nodes[${nodeIndex}] ('${node.name ?? ''}') ${INSTANCING_EXTENSION}`;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: ${msg}`);
  };
  // Baking moves vertices; a skinned mesh is placed by its joints, and one skeleton cannot pose N copies.
  if (node.skin !== undefined) fail('is on a skinned node; instancing of skinned meshes is not supported');
  if (typeof ext !== 'object' || ext === null) fail('is not an object');
  const attrs = ext.attributes;
  if (typeof attrs !== 'object' || attrs === null || Array.isArray(attrs)) fail('has no attributes object');
  const keys = Object.keys(attrs);
  if (keys.length === 0) fail('has no attributes, so the number of instances is unknown');

  let count = -1;
  let countKey = '';
  const sameCount = (key: string, c: number): void => {
    if (count < 0) {
      count = c;
      countKey = key;
    } else if (c !== count) {
      fail(`${key} has ${c} elements but ${countKey} has ${count}; every instance attribute must have the same count`);
    }
  };
  const read = (key: string, type: 'VEC3' | 'VEC4'): Float32Array => {
    const a = readFloatAccessor(glb, attrs[key], `${where} ${key}`, [type]);
    const def = glb.json.accessors[attrs[key]];
    const float = def.componentType === 5126;
    const signedNormalized = (def.componentType === 5120 || def.componentType === 5122) && def.normalized === true;
    if (!(float || (key === 'ROTATION' && signedNormalized))) {
      const found = `${def.normalized === true ? 'normalized ' : ''}${Object.hasOwn(COMPONENT_NAMES, def.componentType) ? COMPONENT_NAMES[def.componentType] : def.componentType}`;
      const allowed = key === 'ROTATION' ? 'FLOAT, normalized BYTE or normalized SHORT' : 'FLOAT';
      fail(`${key} is stored as ${found}; the extension allows ${allowed}`);
    }
    for (let i = 0; i < a.data.length; i++) {
      if (!Number.isFinite(a.data[i])) fail(`${key} has a non-finite value at instance ${Math.floor(i / a.components)}`);
    }
    sameCount(key, a.count);
    return a.data;
  };

  let translation: Float32Array | null = null;
  let rotation: Float32Array | null = null;
  let scale: Float32Array | null = null;
  const custom: string[] = [];
  for (const key of keys) {
    if (key === 'TRANSLATION') translation = read(key, 'VEC3');
    else if (key === 'ROTATION') rotation = read(key, 'VEC4');
    else if (key === 'SCALE') scale = read(key, 'VEC3');
    else if (key.startsWith('_')) {
      // Not decoded: only its count matters, since it may be the one attribute that says how many instances there are.
      const accessors: any[] = glb.json.accessors ?? [];
      const index = attrs[key];
      if (!Number.isInteger(index) || index < 0 || index >= accessors.length) fail(`${key} refers to missing accessor ${String(index)}`);
      const c = accessors[index]?.count;
      if (!Number.isInteger(c) || c < 1) fail(`${key} (accessors[${index}]) has invalid count ${c}`);
      sameCount(key, c);
      custom.push(key);
    } else {
      fail(`has attribute ${key}, which the extension does not define (TRANSLATION, ROTATION, SCALE, or a custom name starting with '_')`);
    }
  }

  const quaternion = (q: Float32Array, i: number): number[] | null => quatNormalized([q[i * 4], q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3]]);
  if (rotation) {
    // Checked for every instance now, so asking for a matrix later cannot fail.
    for (let i = 0; i < count; i++) if (!quaternion(rotation, i)) fail(`ROTATION is a zero quaternion at instance ${i}`);
  }
  const world = (i: number): Mat4 => {
    const t = translation ? [translation[i * 3], translation[i * 3 + 1], translation[i * 3 + 2]] : [0, 0, 0];
    const r = rotation ? (quaternion(rotation, i) as number[]) : [0, 0, 0, 1];
    const s = scale ? [scale[i * 3], scale[i * 3 + 1], scale[i * 3 + 2]] : [1, 1, 1];
    return mat4Mul(nodeWorld, mat4FromTRS(t, r, s));
  };
  return { count, world, custom };
}

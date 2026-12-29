// Static positions already include each source node's world matrix. Keep the visibility tree separately:
// attaching the instances to transformed parents would move the vertices a second time.
import type { AuthoredNode, Light, Scene } from '../engine.ts';

export type { AuthoredNode } from '../engine.ts';
type AuthoredPiece = AuthoredNode['_entries'][number];
import * as mat4 from '../core/math/mat4.ts';
import * as quat from '../core/math/quat.ts';
import { authoredLights } from './authored-view.ts';
import { PackError } from './pack-format.ts';
import { poseCopy } from './place-copies.ts';
import type { PackContent } from './pack-reader.ts';

type Instance = ReturnType<Scene['add']>;

/** One placement of a packed scene. Every node argument is its glTF source index, even for repeated names. */
export interface AuthoredModel {
  /** The model's name in the pack. */
  readonly model: string;
  /** The source indices of its nodes, parents before children; empty once removed. */
  sources(): number[];
  /** The node's own flag, as setVisible left it: a hidden ancestor does not change it. */
  localVisible(source: number): boolean;
  /**
   * Where groups last put what the file baked for this node: translation, scale, rotation quaternion, eight numbers.
   * zorzajs/snapshot reads them, and writes them back on restore before the node is linked.
   */
  movement(source: number): Float64Array;
  /** Change local visibility. A hidden ancestor still hides the entire subtree. */
  setVisible(source: number, visible: boolean): void;
  /** Effective visibility, including all ancestors. */
  isVisible(source: number): boolean;
  /** Live instances owned directly by the node, in packed chunk order, including hidden ones. */
  instances(source: number): readonly Instance[];
  /** The live light attached directly to the node, if any. */
  light(source: number): Light | undefined;
  /**
   * The node and everything under it as one thing a group can carry (SceneNode.add, SceneOptions.groups). The same
   * object each call.
   */
  node(source: number): AuthoredNode;
  /** Remove every instance and light in this placement. Safe to repeat. */
  remove(): void;
}

const unmoved = (): Float64Array => new Float64Array([0, 0, 0, 1, 0, 0, 0, 1]);

interface Entry {
  /** False while a group hides the subtree. */
  shown: boolean;
  matrix: ArrayLike<number>;
  handle?: AuthoredNode;
  parent?: Entry;
  child?: Entry;
  sibling?: Entry;
  local: boolean;
  visible: boolean;
  /** Removed with a node handle. */
  gone?: boolean;
  instances: readonly Instance[];
  light?: Light;
  /** The light's position and direction in the frame its file baked, six numbers. */
  restLight?: Float64Array;
  /** Where groups last put what the file baked here (translation, scale, rotation), once a handle holds the node. */
  at?: Float64Array;
}

/**
 * Place a model packed with `authored: true` in a scene built from this content's meshes, materials and textures.
 * The scene needs room for its lights, including hidden lights. To pick an instance, enable `pick` on its mesh
 * before creating the scene. Visibility changes belong to this placement and leave the pack unchanged.
 */
export function addAuthoredModel(
  scene: Scene, content: PackContent, model: string, options?: { defaultRange?: number },
): AuthoredModel {
  const entry = content.models.get(model);
  if (!entry) throw new PackError(`addAuthoredModel: model '${model}' is missing from this content`);
  const authored = entry.authored;
  if (!authored) throw new PackError(`addAuthoredModel: pack '${model}' with authored: true`);
  const range = options?.defaultRange;
  if (range !== undefined && !(Number.isFinite(range) && Math.fround(range) > 0 && Math.fround(range) < Infinity)) {
    throw new PackError('addAuthoredModel: defaultRange must be positive and finite in float32');
  }
  const nodes = new Map<number, Entry>();
  const empty: readonly Instance[] = Object.freeze([]);
  let removed = false;
  const get = (source: number): Entry => {
    if (removed) throw new PackError(`addAuthoredModel: placement of '${model}' was removed`);
    const node = nodes.get(source);
    if (!node) throw new PackError(`addAuthoredModel: no source node ${source} in '${model}'`);
    return node;
  };
  const remove = (): void => {
    for (const node of nodes.values()) {
      for (const instance of node.instances) instance.remove();
      node.light?.remove();
    }
    nodes.clear();
    removed = true;
  };
  const lights = authoredLights(authored, range);
  try {
    // The reader guarantees parents precede children. A node can have descendants without owning a mesh.
    for (const source of authored.nodes) {
      const parent = source.parent < 0 ? undefined : get(source.parent);
      const visible = source.visible && (parent?.visible ?? true);
      const node: Entry = { shown: true, matrix: source.local, parent, sibling: parent?.child, local: source.visible, visible, instances: empty };
      nodes.set(source.source, node);
      if (parent) parent.child = node;
      if (source.meshes?.length) {
        const instances: Instance[] = [];
        node.instances = instances;
        // A mesh kept once (MeshDesc.placements) is one instance per copy this node places.
        for (const mesh of source.meshes) {
          for (const copy of content.meshes[mesh].placements?.filter((c) => c.node === source.source) ?? [undefined]) {
            const part = scene.add(mesh, { visible, position: copy?.position, quaternion: copy?.rotation, scale: copy?.scale });
            part._source = copy;
            instances.push(part);
          }
        }
        Object.freeze(instances);
      }
    }
    for (const { node: source, light } of lights) {
      const node = get(source);
      const added = node.light = scene.addLight({ ...light, visible: node.visible });
      const rest = node.restLight = new Float64Array(6);
      for (let k = 0; k < 3; k++) {
        if (added.kind !== 'directional') rest[k] = added.position[k];
        if (added.kind !== 'point') rest[3 + k] = added.direction[k];
      }
    }
  } catch (error) {
    remove();
    throw error;
  }

  // Follow child and sibling links without a stack. Hidden branches need no work until their visibility changes.
  const refresh = (root: Entry): void => {
    let node = root;
    for (;;) {
      const next = node.local && node.shown && (node.parent?.visible ?? true);
      if (node.visible !== next) {
        node.visible = next;
        for (let i = 0; i < node.instances.length; i++) {
          const instance = node.instances[i];
          if (instance.alive) instance.visible = next;
        }
        if (node.light?.alive) node.light.visible = next;
        if (node.child) { node = node.child; continue; }
      }
      // A subtree update must never enter a sibling of the requested root.
      while (node !== root && !node.sibling) node = node.parent!;
      if (node === root) return;
      node = node.sibling!;
    }
  };
  const subtree = (source: number, root: Entry): AuthoredNode => {
    const parts: Instance[] = [], lights: Light[] = [], entries: AuthoredPiece[] = [], below: Entry[] = [];
    const stack = [root];
    while (stack.length) {
      const e = stack.pop()!;
      below.push(e);
      const own = e.instances.filter((part) => part.alive), light = e.light?.alive ? e.light : undefined;
      for (const part of own) parts.push(part); // not spread: one node's instances can be past a call's arguments
      if (light) lights.push(light);
      // The root comes first; handles that share a node share where it is.
      entries.push({
        parts: own, light, restLight: e.restLight,
        at: e.at ??= unmoved(), rel: new Float64Array(8),
      });
      for (let c = e.child; c; c = c.sibling) stack.push(c);
    }
    return {
      source,
      get alive() { return !removed && !root.gone; },
      remove() {
        for (const e of below) e.gone = true;
        for (const part of parts) part.remove();
        for (const light of lights) light.remove();
      },
      _parts: parts, _poseCopy: poseCopy, _lights: lights, _entries: entries, _rest: restFrame(root), _pose: new Float64Array(8),
      _setShown(shown) {
        if (removed || root.shown === shown) return;
        root.shown = shown;
        refresh(root);
      },
      _release(own) {
        if (removed) return;
        root.shown = true;
        // Hidden by its own group node: it stays so, and setVisible shows it.
        if (!own) root.local = false;
        refresh(root);
      },
    };
  };
  return {
    model,
    sources: () => [...nodes.keys()],
    localVisible: source => get(source).local,
    movement: source => get(source).at ??= unmoved(),
    setVisible(source, visible) {
      if (typeof visible !== 'boolean') throw new PackError('addAuthoredModel: expected a boolean for visibility');
      const root = get(source);
      if (root.local === visible) return;
      root.local = visible;
      refresh(root);
    },
    isVisible: source => get(source).visible,
    instances(source) {
      const node = get(source);
      // A caller can remove an individual chunk. Its slot can already belong to an unrelated instance.
      for (const part of node.instances) if (!part.alive) {
        node.instances = node.instances.filter(instance => instance.alive);
        Object.freeze(node.instances);
        break;
      }
      return node.instances;
    },
    light(source) {
      const light = get(source).light;
      return light?.alive ? light : undefined;
    },
    node(source) {
      const entry = get(source);
      // A removed node keeps its handle, which says so.
      return entry.handle ??= subtree(source, entry);
    },
    remove,
  };
}

/**
 * The node's origin and the directions of its axes made orthonormal, at rest: its world matrix is the product of the
 * local ones up the chain. Scale, mirror and shear stay in the baked vertices, so any rotation serves.
 */
function restFrame(entry: Entry): Float64Array {
  const m = mat4.create();
  m.set(entry.matrix);
  for (let p = entry.parent; p; p = p.parent) mat4.mul(m, Float32Array.from(p.matrix), m);
  const x = [m[0], m[1], m[2]], y = [m[4], m[5], m[6]];
  const unit = (v: number[]): boolean => {
    const l = Math.hypot(v[0], v[1], v[2]);
    if (!(l > 1e-12)) return false;
    for (let k = 0; k < 3; k++) v[k] /= l;
    return true;
  };
  const q = quat.create();
  if (unit(x)) {
    const d = x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
    for (let k = 0; k < 3; k++) y[k] -= d * x[k];
    if (unit(y)) {
      const z = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
      quat.fromMat4(q, [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, 0, 0, 0, 1]);
    }
  }
  return new Float64Array([m[12], m[13], m[14], 1, q[0], q[1], q[2], q[3]]);
}

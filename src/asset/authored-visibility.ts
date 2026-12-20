// Static positions already include each source node's world matrix. Keep the visibility tree separately:
// attaching the instances to transformed parents would move the vertices a second time.
import type { Light, Scene } from '../engine.ts';
import { authoredLights } from './authored-view.ts';
import { PackError } from './pack-format.ts';
import type { PackContent } from './pack-reader.ts';

type Instance = ReturnType<Scene['add']>;

/** One placement of a packed scene. Every node argument is its glTF source index, even for repeated names. */
export interface AuthoredModel {
  /** Change local visibility. A hidden ancestor still hides the entire subtree. */
  setVisible(source: number, visible: boolean): void;
  /** Effective visibility, including all ancestors. */
  isVisible(source: number): boolean;
  /** Live instances owned directly by the node, in packed chunk order, including hidden ones. */
  instances(source: number): readonly Instance[];
  /** The live light attached directly to the node, if any. */
  light(source: number): Light | undefined;
  /** Remove every instance and light in this placement. Safe to repeat. */
  remove(): void;
}

interface Entry {
  parent?: Entry;
  child?: Entry;
  sibling?: Entry;
  local: boolean;
  visible: boolean;
  instances: readonly Instance[];
  light?: Light;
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
      const node: Entry = { parent, sibling: parent?.child, local: source.visible, visible, instances: empty };
      nodes.set(source.source, node);
      if (parent) parent.child = node;
      if (source.meshes?.length) {
        const instances: Instance[] = [];
        node.instances = instances;
        for (const mesh of source.meshes) instances.push(scene.add(mesh, { visible }));
        Object.freeze(instances);
      }
    }
    for (const { node: source, light } of lights) {
      const node = get(source);
      node.light = scene.addLight({ ...light, visible: node.visible });
    }
  } catch (error) {
    remove();
    throw error;
  }

  // Follow child and sibling links without a stack. Hidden branches need no work until their visibility changes.
  return {
    setVisible(source, visible) {
      if (typeof visible !== 'boolean') throw new PackError('addAuthoredModel: expected a boolean for visibility');
      const root = get(source);
      if (root.local === visible) return;
      root.local = visible;
      let node = root;
      for (;;) {
        const next = node.local && (node.parent?.visible ?? true);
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
    remove,
  };
}

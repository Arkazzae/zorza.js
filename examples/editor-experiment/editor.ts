// The model of a small level editor built only from the package's public entries (zorzajs, zorzajs/editing,
// zorzajs/snapshot): the items of a level, the selection, the edits as commands that can be undone, and the document as
// text. It holds no DOM, so the page and the tests drive the same code.
//
// An item is one node under the group 'level': an object of scene.add, or a group that holds a lamp and the small box
// that stands for it (a light cannot be picked). Its id is the node id, which a snapshot keeps.

import { addSubtree, restoreScene, saveScene, snapshotToJson, type SceneSnapshot, type SnapshotOmission } from '../../src/snapshot/index.ts';
import { applyTransform, type GizmoChange, type GizmoTransform } from '../../src/scene/editing.ts';
import { createMeshHit, type Camera, type Engine, type Instance, type Scene, type SceneContent, type SceneNode, type SceneOptions } from '../../src/index.ts';
import { createHistory, type History } from './history.ts';

/** What the level is made of: the game's assets and scene options, which a saved document names but does not hold. */
export interface EditorAssets {
  content(): SceneContent;
  options(): SceneOptions;
  /** The bytes the content was made from, which a document is checked against. */
  readonly bytes: Uint8Array;
}

/** A pose as JSON: position, quaternion and scale in the parent's space. */
export interface Pose {
  readonly position: readonly number[];
  readonly quaternion: readonly number[];
  readonly scale: readonly number[];
}

export type Command =
  | { readonly kind: 'insert' | 'delete'; readonly id: string; readonly subtree: SceneSnapshot }
  | { readonly kind: 'pose'; readonly id: string; readonly before: Pose; readonly after: Pose }
  | { readonly kind: 'visible'; readonly id: string; readonly before: boolean; readonly after: boolean }
  | { readonly kind: 'tint'; readonly id: string; readonly before: readonly number[]; readonly after: readonly number[] }
  | { readonly kind: 'material'; readonly id: string; readonly before: string | number; readonly after: string | number };

export interface NewItem {
  readonly mesh: string;
  readonly position?: readonly [number, number, number];
  readonly tint?: readonly [number, number, number, number];
  readonly material?: string;
}

export interface NewLamp {
  readonly position: readonly [number, number, number];
  readonly color?: readonly [number, number, number];
  readonly intensity?: number;
  readonly range?: number;
}

export interface Editor {
  readonly scene: Scene;
  /** The view's camera, which the document keeps. */
  readonly camera: Camera;
  readonly history: History<Command>;
  /** Item ids in the level's order. */
  items(): string[];
  node(id: string): SceneNode;
  /** The object of an instance item; null for a lamp. */
  object(id: string): Instance | null;
  addItem(item: NewItem): string;
  addLamp(lamp: NewLamp): string;
  /** Removes the items; one undo step. */
  remove(ids: readonly string[]): void;
  /** Copies of the items, moved by `offset`; one undo step. */
  duplicate(ids: readonly string[], offset?: readonly [number, number, number]): string[];
  /** Records a finished gizmo drag; the pose was written already. */
  commitDrag(change: GizmoChange): void;
  /** Writes a pose (an inspector field) and records it. */
  setPose(id: string, pose: Partial<Pose>): void;
  pose(id: string): Pose;
  setVisible(id: string, visible: boolean): void;
  setTint(id: string, tint: readonly [number, number, number, number]): void;
  setMaterial(id: string, material: string | number): void;
  /** Selected ids, the last one primary. Removed items leave it by themselves. */
  readonly selection: readonly string[];
  select(id: string | null, extend?: boolean): void;
  /** Selects the item whose picking mesh the ray meets, or nothing; returns its id. */
  pick(ray: ArrayLike<number>, extend?: boolean): string | null;
  /** The document as text; `onOmitted` hears what a snapshot cannot keep. */
  save(onOmitted?: (omission: SnapshotOmission) => void): string;
  /** Replaces the scene with a saved document's. The history of this session stays unless `history` replaces it. */
  load(text: string): Promise<void>;
  /** The history as JSON, to store beside the document. */
  saveHistory(): string;
  loadHistory(text: string): void;
  destroy(): void;
}

const LEVEL = 'level';

export async function createEditor(engine: Engine, assets: EditorAssets, camera: Camera): Promise<Editor> {
  const options = (): SceneOptions => ({ ...assets.options(), groups: true, lines: true });
  let scene: Scene = await engine.createScene(assets.content(), options());
  scene.createGroup({ id: LEVEL, name: LEVEL });
  let selection: string[] = [];
  let serial = 0;
  const hit = createMeshHit();

  const level = (): SceneNode => scene.findById(LEVEL) ?? fail('the document has no group \'level\'');
  const node = (id: string): SceneNode => {
    const found = scene.findById(id);
    return found !== null && found.parent?.id === LEVEL ? found : fail(`no item '${id}'`);
  };
  const object = (id: string): Instance | null => node(id).object as Instance | null;
  const instance = (id: string): Instance => object(id) ?? fail(`'${id}' is a lamp, which has no surface`);
  const newId = (): string => `item-${++serial}`;

  const subtree = (id: string): SceneSnapshot => saveScene(scene, { root: node(id) });
  const insert = (saved: SceneSnapshot): void => { addSubtree(engine, scene, saved, { parent: level() }); };
  const drop = (id: string): void => {
    node(id).remove();
    selection = selection.filter((s) => s !== id);
  };

  const transform = (p: Pose): GizmoTransform => ({
    position: Float64Array.from(p.position), quaternion: Float64Array.from(p.quaternion), scale: Float64Array.from(p.scale),
  });
  const pose = (id: string): Pose => {
    const n = node(id), p = n.position, q = n.quaternion, s = n.scale;
    return { position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w], scale: [s.x, s.y, s.z] };
  };
  const tintOf = (o: Instance): number[] => { const t = o.tint; return [t.r, t.g, t.b, t.a]; };

  function apply(command: Command, forward: boolean): void {
    switch (command.kind) {
      case 'insert': return forward ? insert(command.subtree) : drop(command.id);
      case 'delete': return forward ? drop(command.id) : insert(command.subtree);
      case 'pose': return applyTransform(scene, node(command.id), transform(forward ? command.after : command.before));
      case 'visible': node(command.id).visible = forward ? command.after : command.before; return;
      case 'tint': instance(command.id).tint = forward ? command.after : command.before; return;
      case 'material': instance(command.id).material = forward ? command.after : command.before; return;
    }
  }
  const history = createHistory<Command>(apply);
  const perform = (step: readonly Command[]): void => {
    for (const command of step) apply(command, true);
    history.record(step);
  };

  /** Records an item that was just built, so that redo can build it again from its snapshot. */
  const added = (id: string): string => {
    history.record([{ kind: 'insert', id, subtree: subtree(id) }]);
    return id;
  };

  const editor: Editor = {
    get scene() { return scene; },
    camera,
    history,
    items: () => level().children.map((n) => n.id),
    node,
    object,
    addItem(item) {
      const o = scene.add(item.mesh, { position: item.position, ...(item.material === undefined ? {} : { material: item.material }) });
      if (item.tint !== undefined) o.tint = item.tint;
      const id = newId();
      level().add(o, { id, name: item.mesh });
      return added(id);
    },
    addLamp(lamp) {
      const id = newId(), color = lamp.color ?? [1, 0.8, 0.5], range = lamp.range ?? 8;
      const group = scene.createGroup({ id, name: 'lamp', parent: level(), position: lamp.position });
      const marker = scene.add('marker', {});
      marker.tint = [color[0], color[1], color[2], 1];
      group.add(marker);
      group.add(scene.addLight({ kind: 'point', position: [0, 0, 0], color, intensity: lamp.intensity ?? 12, range }));
      return added(id);
    },
    remove(ids) {
      // Every snapshot is taken before anything is removed, so a refused id leaves the level as it was.
      perform([...new Set(ids)].map((id) => ({ kind: 'delete', id, subtree: subtree(id) })));
    },
    duplicate(ids, offset = [1, 0, 0]) {
      // Each copy is the source's own snapshot under a fresh id, moved: adding it is then one step like any other.
      const step: Command[] = [...new Set(ids)].map((id) => {
        const fresh = newId();
        return { kind: 'insert', id: fresh, subtree: copyOf(subtree(id), fresh, offset) };
      });
      perform(step);
      return step.map((command) => command.id);
    },
    commitDrag(change) {
      if (!change.changed) return;
      const id = (change.object as SceneNode).id;
      const plain = (t: GizmoTransform): Pose => ({ position: [...t.position], quaternion: [...t.quaternion], scale: [...t.scale] });
      history.record([{ kind: 'pose', id, before: plain(change.before), after: plain(change.after) }]);
    },
    setPose(id, next) {
      const before = pose(id), after = { ...before, ...next };
      perform([{ kind: 'pose', id, before, after }]);
    },
    pose,
    setVisible(id, visible) {
      const before = node(id).visible;
      if (before !== visible) perform([{ kind: 'visible', id, before, after: visible }]);
    },
    setTint(id, tint) {
      perform([{ kind: 'tint', id, before: tintOf(instance(id)), after: [...tint] }]);
    },
    setMaterial(id, material) {
      const before = instance(id).material;
      if (before !== material) perform([{ kind: 'material', id, before, after: material }]);
    },
    get selection() { return selection; },
    select(id, extend = false) {
      if (id === null) { if (!extend) selection = []; return; }
      node(id);
      if (!extend) selection = [id];
      else if (selection.includes(id)) selection = selection.filter((s) => s !== id);
      else selection = [...selection, id];
    },
    pick(ray, extend = false) {
      let id: string | null = null;
      if (scene.pick(ray, hit) && hit.object !== null) {
        const found = level().children.find((n) => n.object === hit.object || n.children.some((c) => c.object === hit.object));
        id = found?.id ?? null;
      }
      editor.select(id, extend);
      return id;
    },
    save(onOmitted) {
      const text = snapshotToJson(saveScene(scene, { assets: { level: assets.bytes }, cameras: { view: camera }, onOmitted }));
      history.markSaved();
      return text;
    },
    async load(text) {
      // The new scene is made first: a document that is refused leaves the open one as it is.
      const restored = await restoreScene(engine, text, {
        resolve: () => ({ content: assets.content(), options: options(), assets: { level: assets.bytes } }),
        cameras: { view: camera },
      });
      scene.destroy();
      scene = restored.scene;
      selection = selection.filter((id) => scene.findById(id) !== null);
      for (const id of editor.items()) serial = Math.max(serial, Number(/^item-(\d+)$/.exec(id)?.[1] ?? 0));
    },
    saveHistory: () => JSON.stringify({ serial, ...history.stacks() }),
    loadHistory(text) {
      const saved = JSON.parse(text) as { serial: number; done: Command[][]; undone: Command[][] };
      serial = Math.max(serial, saved.serial);
      history.load(saved);
    },
    destroy() { scene.destroy(); },
  };
  return editor;
}

/** A subtree snapshot with its root renamed to `id` and moved by `offset`. */
function copyOf(saved: SceneSnapshot, id: string, offset: readonly [number, number, number]): SceneSnapshot {
  const old = saved.root!;
  return {
    ...saved,
    root: id,
    nodes: saved.nodes.map((n) => {
      if (n.id !== old) return n.parent === old ? { ...n, parent: id } : n;
      return { ...n, id, position: n.position.map((v, k) => v + offset[k]) };
    }),
  };
}

function fail(message: string): never {
  throw new Error(`editor: ${message}`);
}

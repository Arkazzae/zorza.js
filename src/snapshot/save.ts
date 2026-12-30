// saveScene: reads the live scene into the records of types.ts. It reads the same arrays the objects do (the public
// members and ManyHost.parts, scene/instance-transform.ts) and changes nothing in the scene. Load-time and tool-time code: it allocates.

import { fail } from '../core/assert.ts';
import { sha256Hex } from '../pack/sha256.ts';
import type { DynamicSet } from '../render/dynamic-draws.ts';
import { INSTANCE_FLOATS, I_LIGHT_MASK, I_MATERIAL } from '../render/instance-layout.ts';
import { FEATURE_IMPOSTOR, UNLIT } from '../render/materials.ts';
import type { AuthoredModel } from '../asset/authored-visibility.ts';
import type { LoadedModel } from '../asset/loaded-model.ts';
import type { VariantPack } from '../scene/variants.ts';
import type { PostSettings } from '../render/post-settings.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { Scene } from '../engine.ts';
import type { Groups, SceneNode, Taggable } from '../scene/groups.ts';
import type { SceneCore } from '../render/backend.ts';
import type { Instance, ObjectRoot } from '../scene/instance.ts';
import type { Light, LightRoot } from '../scene/light-object.ts';
import { manyHosts } from '../scene/instance-transform.ts';
import type { Attachments } from '../scene/attachments.ts';
import type { Many } from '../scene/many.ts';
import { parseSnapshot } from './check.ts';
import {
  SNAPSHOT_FORMAT, SNAPSHOT_VERSION, type SceneSnapshot, type SnapshotAsset, type SnapshotCamera, type SnapshotLight,
  type SnapshotNode, type SnapshotParams, type SnapshotPart, type SnapshotPlacement, type SnapshotRef,
} from './types.ts';

/**
 * Material variants of the game's own. A choice made with zorzajs/variants is saved and restored without this. With
 * `variants`, a snapshot takes a chosen variant's name from it in place of the materials, and restoreScene gives it back.
 */
export interface SnapshotVariants {
  /** The variant chosen on `object`, or null for the authored materials. */
  of(object: Instance): string | null;
  /** Chooses `variant` on `object`; false when it has none of that name, which leaves it as it is. */
  select(object: Instance, variant: string): boolean;
}

/** One kind of thing that the scene holds and the snapshot does not. */
export interface SnapshotOmission {
  readonly what:
    | 'follow' | 'joint attachment' | 'attachment' | 'listeners' | 'animation' | 'placement node'
    | 'particles' | 'particle forces' | 'lines' | 'volumes' | 'water' | 'irradiance grid' | 'labels' | 'shaped light'
    | 'decals' | 'background' | 'reflection probes' | 'first-person layer';
  /** How many there are. */
  readonly count: number;
  /**
   * The ids of the objects, for the kinds that belong to objects; else empty. For 'shaped light', each light's name, or
   * its slot in scene.lights when it has none.
   */
  readonly ids: readonly string[];
}

export interface SaveOptions {
  /**
   * A group, or one object, to save with everything below it in place of the whole scene. Its pose is saved in its
   * parent's space, without the parent. `addSubtree` and `restoreScene` read the result.
   */
  readonly root?: SceneNode | Instance;
  /**
   * The assets the scene's content was made from, by the name your resolver knows them by: their bytes, or a hash
   * hashAsset gave earlier. restoreScene refuses bytes that hash differently.
   */
  readonly assets?: Readonly<Record<string, Uint8Array | ArrayBuffer | string>>;
  /** The cameras to keep, by name. A camera in a group must be here. */
  readonly cameras?: Readonly<Record<string, Camera>>;
  /** The placements of addAuthoredModel to keep, by an id of your choice. */
  readonly placements?: Readonly<Record<string, AuthoredModel>>;
  /** Engine.post, to keep the post-processing settings. */
  readonly post?: PostSettings;
  readonly variants?: SnapshotVariants;
  /** Told once of each kind of thing that the snapshot leaves out. */
  readonly onOmitted?: (omission: SnapshotOmission) => void;
}

/** 'sha256:' and the SHA-256 (FIPS 180-4) of an asset's bytes in hex. */
export function hashAsset(bytes: Uint8Array | ArrayBuffer): string {
  return 'sha256:' + sha256Hex(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

/** The ids given to objects without one of their own: kept per object, so a second save names them as the first did. */
export const objectIds = new WeakMap<object, string>();
export const serials = new WeakMap<object, number>();

/** The record of submesh `k` of the instance in `slot`. Not dynamic-draws' itemOf: see the note in saveScene's readLight. */
export function itemOf(set: DynamicSet, slot: number, k: number): number {
  let item = set.firstItem[slot];
  for (let i = 0; i < k; i++) item = set.itemNext[item];
  return item;
}

/** The live Instance's members that the snapshot reads besides the public ones (src/scene/instance.ts). */
type Inner = Instance & {
  readonly _model?: string; readonly _modelParts?: readonly Instance[]; readonly _anim?: object | null; readonly _drawn?: Instance;
  // What zorzajs/variants keeps (src/scene/variants.ts).
  readonly _packed?: readonly [LoadedModel, unknown]; readonly _variant?: { readonly name: string }; readonly _variantOnly?: readonly number[];
};

const numbers = (a: ArrayLike<number>, from: number, n: number): number[] => {
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = a[from + i];
  return out;
};
const xyz = (v: { readonly x: number; readonly y: number; readonly z: number }): number[] => [v.x, v.y, v.z];
const sorted = <T>(record: Readonly<Record<string, T>> | undefined): [string, T][] =>
  Object.entries(record ?? {}).sort((a, b) => (a[0] < b[0] ? -1 : 1));

/** Whether a packed node's movement is more than the rounding of linking it, at a scale a snapshot can hold. */
const moved = (at: Float64Array): boolean => at[3] > 0
  && (Math.abs(at[3] - 1) > 1e-12 || [0, 1, 2, 4, 5, 6].some(k => Math.abs(at[k]) > 1e-9));

/** One number when the three are equal. */
const uniform = (x: number, y: number, z: number): number | number[] => (x === y && y === z ? x : [x, y, z]);

/** What load steps of optional entries leave on a scene's core: the entries themselves stay out of this file's imports. */
type Features = SceneCore & {
  readonly decalPool?: { readonly count: number };
  readonly probeSet?: { readonly count: number };
  readonly firstPerson?: object;
};

/** The parts of a live scene that a snapshot reads. */
export interface Inspected {
  readonly core: SceneCore;
  readonly dyn: DynamicSet;
  readonly att: Attachments;
  readonly objects: ObjectRoot | null;
  readonly lights: LightRoot;
  readonly groups: Groups | null;
  readonly blocks: readonly Many[];
  readonly materialNames: readonly (string | undefined)[];
}

/** The names of an arena's meshes by index. */
export function meshNames(state: Inspected): Map<number, string> {
  const out = new Map<number, string>();
  for (const [name, index] of state.core.arena.names) if (!out.has(index)) out.set(index, name);
  return out;
}

/** Each material's name when it names it alone, else its index. */
export function materialRef(state: Inspected): (index: number) => SnapshotRef {
  const count = new Map<string, number>();
  for (const name of state.materialNames) if (name) count.set(name, (count.get(name) ?? 0) + 1);
  return index => {
    const name = state.materialNames[index];
    return name && count.get(name) === 1 ? name : index;
  };
}

/** The scene's parts for a snapshot; refuses what is not a scene, or one with edits. */
export function inspect(scene: Scene, what: string): Inspected {
  const host = manyHosts.get(scene) ?? fail(`${what}: expected a scene of createScene`);
  if (scene.destroyed) fail(`${what}: the scene was destroyed`);
  const core = scene.internal as unknown as SceneCore;
  // Edits add and release meshes and materials that no asset holds (RFC 22).
  if (core.materialSlot !== undefined) fail(`${what}: a snapshot cannot hold an editable scene (SceneOptions.editable)`);
  // Reading it makes the light objects, which parts() hands out.
  void scene.lights;
  const [, blocks, objects, groups, lights] = host.parts();
  return { core, dyn: core.dynamic, att: scene.attachments, objects, lights: lights!, groups, blocks, materialNames: core.materials.names };
}

/**
 * The scene as it is now: groups, instances, lights, the cameras and placements named in `options`, live material and
 * scene values, and the assets by name and hash. No geometry, texture or code. The same scene gives the same
 * snapshot; snapshotToJson gives the same bytes.
 * @throws {EngineError} On application data that is not JSON, and on what cannot be named (docs/reference/api/snapshot.md).
 * @example
 * const text = snapshotToJson(saveScene(scene, { assets: { level: packBytes }, cameras: { main: camera } }));
 */
export function saveScene(scene: Scene, options: SaveOptions = {}): SceneSnapshot {
  const state = inspect(scene, 'saveScene');
  const { core, dyn, att, groups } = state;
  // What groups carry is where the next frame would draw it, a change since the last one included.
  dyn.syncGroups?.();
  const omitted = new Map<SnapshotOmission['what'], { count: number; ids: string[] }>();
  const omit = (what: SnapshotOmission['what'], id?: string, count = 1): void => {
    if (count === 0) return;
    const entry = omitted.get(what) ?? omitted.set(what, { count: 0, ids: [] }).get(what)!;
    entry.count += count;
    if (id !== undefined) entry.ids.push(id);
  };
  const root = options.root;
  // The node a subtree starts at: the group, or the node an object in a group has.
  let rootNode: SceneNode | null = null;
  let rootObject: Instance | null = null;
  if (root !== undefined) {
    if ('_handle' in root) {
      if (root._root !== state.objects || !root.alive || (root as Inner)._modelOwner !== undefined) fail('saveScene: root is not a live object of this scene');
      if (root._linked?.object === root) rootNode = root._linked; else rootObject = root;
    } else {
      if (groups === null || groups.findById(root.id) !== root) fail('saveScene: root is not a node of this scene');
      if (root.object !== null && !('_handle' in root.object)) fail('saveScene: root is a light, a camera or a packed node; save the group that holds it');
      rootNode = root;
    }
  }
  const meshes = meshNames(state);
  const meshRef = (index: number): SnapshotRef => meshes.get(index) ?? index;
  const material = materialRef(state);
  const tagsOf = (object: Taggable): { tags?: string[] } => {
    const tags = groups?.tagsOf(object) ?? [];
    return tags.length === 0 ? {} : { tags };
  };

  const assets: SnapshotAsset[] = sorted(options.assets).map(([name, value]) =>
    ({ name, hash: typeof value === 'string' ? value : hashAsset(value) }));

  const cameraList = sorted(options.cameras);
  const cameraNames = new Map<Camera, string>();
  for (const [name, camera] of cameraList) {
    if (cameraNames.has(camera)) fail(`saveScene: cameras.${name} is also cameras.${cameraNames.get(camera)}`);
    cameraNames.set(camera, name);
  }

  // The instances and lights of placements are saved with their placement.
  const placed = new Set<object>();
  const placementList = sorted(options.placements);
  const placementNodes = new Map<object, { id: string; source: number }>();
  for (const [id, placement] of placementList) {
    for (const source of placement.sources()) {
      for (const instance of placement.instances(source)) {
        if (instance._root !== state.objects) fail(`saveScene: placements.${id} is of another scene`);
        placed.add(instance);
      }
      const light = placement.light(source);
      if (light) placed.add(light);
    }
  }

  const lights: SnapshotLight[] = [];
  const lightIndex = new Map<Light, number>();
  const readLight = (light: Light): SnapshotLight => {
    // The record's `info` (kind, layer, shadow view, channels) is its last vec4 (LightStruct, src/render/lights.ts).
    // Not imported, nor is dynamic-draws.ts: what a public entry reaches statically changes what the package's start
    // barrels may list (tools/start-barrels.ts), which adds files to every 3D start.
    const list = light._list, at = (light.index + 1) * (list.u32.length / list.capacity) - 4, kind = light.kind, linked = light._linked !== null;
    // A light linked on its own keeps its direction in its node's space; a packed node derives it from its pose.
    const aim = light._linked?.object === light ? light._linked._aim : null;
    // A light of zorzajs/lights holds its shape's place above the kind in info.x (src/lights/shapes.ts). It is saved as
    // the spot light its record is.
    if (list.u32[at] > 255) omit('shaped light', light.name ?? String(light.index));
    return {
      slot: light.index,
      ...(light.name === null ? {} : { name: light.name }),
      kind, color: [light.color.x, light.color.y, light.color.z], intensity: light.intensity,
      ...(kind === 'directional' ? {} : { range: light.range, radius: list.descs[light.index]?.radius, ...(linked ? {} : { position: xyz(light.position) }) }),
      ...(kind === 'point' ? {} : aim ? { direction: numbers(aim, 0, 3) } : linked ? {} : { direction: xyz(light.direction) }),
      ...(kind === 'spot' ? { innerAngle: light.innerAngle, outerAngle: light.outerAngle } : {}),
      layer: list.u32[at + 1], channels: list.u32[at + 3],
      // A moved light keeps what it was loaded with (lights.ts `loaded`); one loaded with views that holds them says
      // what the game has set since.
      castShadows: list.loaded?.[light.index] !== 1 && (list.wantsShadow[light.index] !== 0 || list.loaded?.[light.index] === 2 && list.shadowView[light.index] < 0),
      visible: light.visible, ...tagsOf(light),
    };
  };
  const treeLights = new Set<object>();
  const findLights = (n: SceneNode): void => {
    if (n.object !== null && '_list' in n.object) treeLights.add(n.object);
    for (const child of n.children) findLights(child);
  };
  if (rootNode && root !== undefined) findLights(rootNode);
  for (const light of state.lights.bySlot) {
    if (light === null || placed.has(light) || (root !== undefined && !treeLights.has(light))) continue;
    lightIndex.set(light, lights.length);
    lights.push(readLight(light));
  }

  // The instances of scene.add, in slot order.
  const all = (state.objects?.objects ?? []).filter((o): o is Inner =>
    o !== undefined && o.alive && o._modelOwner === undefined && !placed.has(o));
  const nodes: SnapshotNode[] = [];
  const written = new Set<Instance>();
  const nodeIds = new Set<string>();
  const usedIds = new Set<string>();
  const roots: SceneNode[] = root === undefined ? groups?.roots() ?? [] : rootNode ? [rootNode] : [];
  const collect = (node: SceneNode): void => {
    nodeIds.add(node.id);
    for (const child of node.children) collect(child);
  };
  for (const top of groups?.roots() ?? []) collect(top);

  const idOf = (o: Instance): string => {
    let id = objectIds.get(o);
    if (id === undefined || nodeIds.has(id) || usedIds.has(id)) {
      let n = serials.get(scene) ?? 0;
      do id = `obj-${++n}`; while (nodeIds.has(id) || usedIds.has(id));
      serials.set(scene, n);
      objectIds.set(o, id);
    }
    usedIds.add(id);
    return id;
  };

  // The children each instance carries (instance.parent), in slot order.
  const children = new Map<Instance, Inner[]>();
  const parentOf = new Map<Instance, Instance>();
  const listed = new Set<Instance>(all);
  for (const o of all) {
    const slot = o.slot, row = att.count !== 0 && slot < att.slotCapacity ? att.rowOf[slot] : -1;
    if (row < 0 || att.joint[row] >= 0) continue;
    const parent = o.parent;
    if (parent === null || !listed.has(parent)) continue;
    parentOf.set(o, parent);
    const list = children.get(parent);
    if (list) list.push(o); else children.set(parent, [o]);
  }

  // A subtree holds the objects under its root node, or the root object, and what hangs from those.
  if (root !== undefined) {
    const included = new Set<Instance>(rootObject ? [rootObject] : []);
    const add = (n: SceneNode): void => {
      if (n.object !== null && '_handle' in n.object) included.add(n.object as Instance);
      for (const child of n.children) add(child);
    };
    for (const top of roots) add(top);
    for (const o of included) for (const child of children.get(o) ?? []) included.add(child);
    for (const [child, parent] of parentOf) if (!included.has(parent) || !included.has(child)) parentOf.delete(child);
  }

  /** The morph weights of a slot, one per target of its mesh. */
  const weightsOf = (slot: number): number[] => {
    const morph = dyn.morph, block = morph?.blockOf[slot] ?? 0;
    if (morph === null || block === 0) return [];
    return numbers(morph.weights, ((block - 1) / morph.blockSize) * morph.meshes.maxTargets, morph.meshes.targets[dyn.mesh[slot]]);
  };
  const morphOf = (o: Inner): { morph?: number[][] } => {
    const morph = (o._modelParts ?? [o]).map(part => weightsOf(part.slot));
    return morph.some(w => w.length > 0) ? { morph } : {};
  };
  /** The flags of each part, where the pack gives some of its own: scene.add gives those to a copy again. */
  const flagsOf = (o: Inner): Pick<SnapshotNode, 'parts'> => o._modelParts?.some(({ _source: s }) => (s?.lightMask ?? s?.castShadows ?? s?.visibility) !== undefined)
    ? { parts: o._modelParts.map(({ slot }) => ({
        castShadows: dyn.castShadow[slot] !== 0, visibility: dyn.visibility?.[slot] ?? 1, lightMask: dyn.recordsU32[itemOf(dyn, slot, 0) * INSTANCE_FLOATS + I_LIGHT_MASK],
      })) }
    : {};
  // The materials the saved objects draw with: a subtree keeps the live values of these alone.
  const usedMaterials = new Set<number>();
  const variantOnly = new Set<number>();
  const materialsOf = (slot: number): number[] => Array.from({ length: dyn.itemCount[slot] }, (_, k) => {
    const index = dyn.recordsU32[itemOf(dyn, slot, k) * INSTANCE_FLOATS + I_MATERIAL];
    usedMaterials.add(index);
    return index;
  });

  /** The fields of an instance but its place in the tree and its pose. */
  const look = (o: Inner): Partial<SnapshotNode> => {
    const slot = o.slot, first = itemOf(dyn, slot, 0) * INSTANCE_FLOATS;
    const uv = dyn.uvx !== null && dyn.uvx.on[slot] !== 0 ? numbers(dyn.uvx.values, slot * 4, 4) : undefined;
    const variant = options.variants ? options.variants.of(o) : o._variant?.name ?? null;
    for (const i of (o._packed?.[0].pack as VariantPack | undefined)?._variants?.only(o) ?? o._variantOnly ?? []) variantOnly.add(i);
    const visibility = dyn.visibility === null ? 1 : dyn.visibility[slot];
    const mask = dyn.recordsU32[first + I_LIGHT_MASK];
    const model = o._model;
    const drawn = materialsOf(slot);
    for (const part of o._modelParts ?? []) materialsOf(part.slot);
    return {
      ...(model !== undefined ? { model } : { mesh: meshRef(dyn.mesh[slot]) }),
      // A model's parts keep their own materials.
      ...(variant !== null ? { variant } : model !== undefined ? {} : { materials: drawn.map(material) }),
      tint: numbers(dyn.tint, slot * 4, 4),
      ...(dyn.user !== null && (dyn.user[slot * 3] || dyn.user[slot * 3 + 1] || dyn.user[slot * 3 + 2]) ? { user: numbers(dyn.user, slot * 3, 3) } : {}),
      ...(uv === undefined ? {} : { uv }),
      ...(dyn.fields === null ? {} : { params: fieldValues(dyn, slot) }),
      // A model of shared copies alone is held by a hidden anchor that casts no shadow: its first copy tells.
      castShadows: dyn.castShadow[(o._drawn ?? o).slot] !== 0, visibility, lightMask: mask,
      ...morphOf(o), ...flagsOf(o),
    };
  };

  /** The pose an instance keeps itself: its slot, or its offset as a child. */
  const pose = (o: Instance): Pick<SnapshotNode, 'position' | 'rotation' | 'euler' | 'scale'> => {
    // A root object that hangs from one outside the subtree keeps its offset, its pose in that parent's space.
    const slot = o.slot, hung = o === rootObject && att.count !== 0 && slot < att.slotCapacity && att.rowOf[slot] >= 0 && att.joint[att.rowOf[slot]] < 0;
    const row = parentOf.has(o) || hung ? att.rowOf[slot] : -1;
    const a = row < 0 ? dyn.transforms : att.offset, b = (row < 0 ? slot : row) * 8;
    const s = a[b + 3];
    let scale: number | number[] = s;
    if (row < 0) {
      const st = dyn.st;
      // The products are exact in double precision, so a restore divides them back into the same ratios.
      if (st !== null && st.capable[slot] !== 0) scale = uniform(s * st.ratios[slot * 4], s * st.ratios[slot * 4 + 1], s * st.ratios[slot * 4 + 2]);
    } else if (att.kind[row] !== 0) {
      scale = uniform(s * att.offsetAxes[row * 4], s * att.offsetAxes[row * 4 + 1], s * att.offsetAxes[row * 4 + 2]);
    }
    const r = o._rotation;
    const known = r !== null && r.x_ === r.x_ && a[b + 4] === r.lx && a[b + 5] === r.ly && a[b + 6] === r.lz && a[b + 7] === r.lw;
    return {
      position: numbers(a, b, 3), rotation: numbers(a, b + 4, 4), scale,
      ...(known ? { euler: [r.x_, r.y_, r.z_, r.order] } : {}),
    };
  };

  const noteLost = (o: Inner, id: string): void => {
    const slot = o.slot, row = att.count !== 0 && slot < att.slotCapacity ? att.rowOf[slot] : -1;
    if (row >= 0 && !parentOf.has(o)) omit(att.joint[row] >= 0 ? 'joint attachment' : 'attachment', id);
    if (o._binding !== null) omit('follow', id);
    if (o._on?.some(list => list.length > 0)) omit('listeners', id);
    // A model's clip, state graph, parameters and layers.
    if (o._anim) omit('animation', id);
  };

  /** An instance that is in no group, and what hangs from it. */
  const instance = (o: Inner, parent: string | undefined): void => {
    if (written.has(o)) return;
    written.add(o);
    const id = idOf(o), row = parentOf.has(o) ? att.rowOf[o.slot] : -1;
    noteLost(o, id);
    nodes.push({
      id, ...(parent === undefined ? {} : { parent, onParentRemoved: att.policy[row] === 1 ? 'detach' : 'remove' }),
      ...pose(o), visible: o.visible, ...tagsOf(o), ...look(o),
    } as SnapshotNode);
    for (const child of children.get(o) ?? []) instance(child, id);
  };

  const group = (n: SceneNode): void => {
    const object = n.object;
    const kind = object === null ? 'group' : 'viewProj' in object ? 'camera' : '_parts' in object && '_rest' in object ? 'placement'
      : '_list' in object ? 'light' : 'instance';
    const q = n.quaternion, rotation = [q.x, q.y, q.z, q.w];
    const entry: Record<string, unknown> = {
      id: n.id, ...(n.name === null ? {} : { name: n.name }), ...(n.parent === null || n === rootNode && root !== undefined ? {} : { parent: n.parent.id }),
      position: xyz(n.position), rotation, scale: uniform(n.scale.x, n.scale.y, n.scale.z),
      ...(n._angles ? { euler: [n.rotation.x, n.rotation.y, n.rotation.z, n.rotation.order] } : {}),
      visible: n.visible, ...(n.data === undefined ? {} : { data: n.data }),
    };
    if (kind === 'group') Object.assign(entry, tagsOf(n));
    else if (kind === 'instance') {
      const o = object as Inner;
      written.add(o);
      usedIds.add(n.id);
      objectIds.set(o, n.id);
      noteLost(o, n.id);
      Object.assign(entry, tagsOf(o), look(o));
    } else if (kind === 'light') {
      entry.light = lightIndex.get(object as Light) ?? fail(`saveScene: group '${n.id}' holds a light of a placement that is not in options.placements`);
    } else if (kind === 'camera') {
      entry.camera = cameraNames.get(object as Camera) ?? fail(`saveScene: group '${n.id}' holds a camera that options.cameras does not name`);
    } else {
      const at = placementNodes.get(object as object) ?? fail(`saveScene: group '${n.id}' holds a packed node of a placement that is not in options.placements`);
      entry.placement = at.id;
      entry.source = at.source;
      Object.assign(entry, tagsOf(n));
    }
    nodes.push(entry as unknown as SnapshotNode);
    if (kind === 'instance') for (const child of children.get(object as Instance) ?? []) instance(child, n.id);
    for (const child of n.children) group(child);
  };

  // A linked packed node is a handle that AuthoredModel.node gives again while it lives.
  const findPlacementNodes = (n: SceneNode): void => {
    if (n.object !== null && '_rest' in n.object) {
      const handle = n.object;
      for (const [id, placement] of placementList) {
        if (placement.sources().includes(handle.source) && placement.node(handle.source) === handle) placementNodes.set(handle, { id, source: handle.source });
      }
    }
    for (const child of n.children) findPlacementNodes(child);
  };
  for (const top of roots) findPlacementNodes(top);
  // The movements of the pieces of packed nodes left outside a subtree: their copies are where the model puts them.
  const atRest = new Set<ArrayLike<number>>();
  // A subtree keeps the placements it holds a packed node of, whole.
  const keptPlacements = root === undefined ? placementList : placementList.filter(([id]) => [...placementNodes.values()].some(at => at.id === id));
  if (root !== undefined) {
    // Packed nodes of a kept placement that hang outside the subtree stay where the model puts them.
    const inside = new Set(placementNodes.keys());
    const outside = (n: SceneNode): void => {
      const object = n.object;
      if (object !== null && '_rest' in object && !inside.has(object)) {
        for (const [id, placement] of keptPlacements) {
          if (placement.sources().includes(object.source) && placement.node(object.source) === object) {
            omit('placement node', `${id}/${object.source}`);
            for (const piece of object._entries) atRest.add(piece.at);
          }
        }
      }
      for (const child of n.children) outside(child);
    };
    for (const top of groups?.roots() ?? []) outside(top);
  }
  for (const top of roots) group(top);
  for (const o of all) if (root === undefined ? o._linked === null && !parentOf.has(o) : o === rootObject) instance(o, undefined);

  const placements: SnapshotPlacement[] = keptPlacements.map(([id, placement]) => ({
    id, model: placement.model,
    nodes: placement.sources().map(source => {
      const parts = placement.instances(source).map((o: Inner): SnapshotPart => {
        const { mesh, materials, variant, tint, morph } = look(o);
        noteLost(o, `${id}/${source}`);
        return {
          mesh: mesh!, visible: o.visible, tint: tint!,
          materials: materials ?? materialsOf(o.slot).map(material),
          ...(variant === undefined ? {} : { variant }), ...tagsOf(o), ...(morph ? { morph: morph[0] } : {}),
          ...(o._linked === null ? (({ position, rotation, scale }) => ({ position, rotation, scale }))(pose(o)) : {}),
        };
      });
      const light = placement.light(source);
      const at = placement.movement(source);
      return {
        source, visible: placement.localVisible(source), parts, ...(light ? { light: readLight(light) } : {}),
        ...(atRest.has(at) || !moved(at) ? {} : { at: numbers(at, 0, 8) }),
      };
    }),
  }));

  // A subtree keeps the cameras that are in it.
  const inTree = (camera: Camera): boolean => nodes.some(n => n.camera === cameraNames.get(camera));
  const cameras: SnapshotCamera[] = (root === undefined ? cameraList : cameraList.filter(([, camera]) => inTree(camera))).map(([name, camera]) => {
    let node: SceneNode | undefined;
    const find = (n: SceneNode): void => {
      if (n.object === camera) node = n;
      for (const child of n.children) find(child);
    };
    for (const top of roots) find(top);
    const area = camera.safeArea;
    return {
      name, projection: camera.projection, fovY: camera.fovY, near: camera.near, height: camera.height, far: camera.far,
      ...(area === undefined ? {} : { safeArea: { x: area.x, y: area.y, width: area.width, height: area.height } }),
      // Only a mask that leaves something out, so that a camera without one saves the bytes it did.
      ...((camera.mask | 0) === -1 ? {} : { mask: camera.mask >>> 0 }),
      ...(node === undefined
        ? { position: numbers(camera.position, 0, 3), target: numbers(camera.target, 0, 3), up: numbers(camera.up, 0, 3) }
        : { aim: numbers(node._aim!, 0, 6) }),
      ...tagsOf(camera),
    };
  });

  const set = core.materials;
  const materials = [...state.materialNames.keys()].slice(0, set.count).filter(i => root === undefined || usedMaterials.has(i)).map(index => {
    const live = scene.materials[index], lit = (set.featuresOf[index] & UNLIT) === 0;
    const shaped = lit && (set.featuresOf[index] & FEATURE_IMPOSTOR) === 0;
    const declared = set.hookParamsOf?.[index] ?? [];
    const values: Record<string, number | readonly number[]> = {};
    for (const p of declared) values[p.name] = live.params[p.name];
    return {
      material: material(index), ...(variantOnly.has(index) ? { variantOnly: true } : {}), color: [...live.color], alpha: live.alpha,
      ...(lit ? { emissive: [...live.emissive], metallic: live.metallic, roughness: live.roughness } : {}),
      ...(shaped ? { normalScale: live.normalScale, occlusionStrength: live.occlusionStrength } : {}),
      ...(declared.length > 0 ? { params: values } : {}),
    };
  });

  const head = { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, assets, nodes, lights, cameras, placements, materials };
  if (root !== undefined) {
    const top = nodes[0]?.id ?? fail('saveScene: root holds nothing that can be saved');
    report();
    return parseSnapshot({ ...head, root: top, blocks: [], screen: [] });
  }

  // What lives in the scene and has no record here. Streaming, atmospheres and joint ranges leave no trace to count.
  omit('particles', undefined, scene.particles?.emitters ?? 0);
  // Eight floats a force (fx/particle-forces.ts); one with no reach or strength does nothing.
  const forces = (scene.particles?.forces as { readonly data?: Float32Array } | null | undefined)?.data;
  for (let at = 0; at < (forces?.length ?? 0); at += 8) if (forces![at + 3] > 0 && forces![at + 7] !== 0) omit('particle forces');
  const features = core as Features;
  omit('decals', undefined, features.decalPool?.count ?? 0);
  omit('background', undefined, core.dynamic.sky === undefined ? 0 : 1);
  omit('reflection probes', undefined, features.probeSet?.count ?? 0);
  omit('first-person layer', undefined, features.firstPerson === undefined ? 0 : 1);
  omit('lines', undefined, core.lines?.sets.length ?? 0);
  omit('volumes', undefined, core.volumes?.fields.length ?? 0);
  omit('water', undefined, core.water ? 1 : 0);
  omit('irradiance grid', undefined, core.irradianceGrid ? 1 : 0);
  omit('labels', undefined, scene.labelHost.labels?.count ?? 0);

  const screen = screenPasses(state).filter(p => p.params.length > 0 || p.rests).map(({ name, params, rests }) => {
    const values: Record<string, number | readonly number[]> = {};
    for (const p of params) values[p] = scene.screen!.pass(name).params[p];
    return { name, params: values, ...(rests ? { enabled: false as const } : {}) };
  });

  const blocks = state.blocks.filter(b => b.alive).map(b => ({
    mesh: meshRef(dyn.mesh[b._first]), capacity: b.capacity, count: b.count, transforms: numbers(b.transforms, 0, b.capacity * 8),
  }));

  const { fog, ambient } = scene;
  report();
  return parseSnapshot({
    ...head, blocks, screen,
    settings: {
      exposure: scene.exposure, envIntensity: scene.envIntensity,
      clearColor: Array.from(scene.clearColor), layers: Array.from(core.layers), lightCulling: scene.lightCulling,
      ...(fog === null ? {} : { fog: { color: Array.from(fog.color), density: fog.density } }),
      ambient: {
        sky: Array.from(ambient.sky), ground: Array.from(ambient.ground), intensity: ambient.intensity,
        direction: Array.from(ambient.direction),
      },
    },
    ...(options.post === undefined ? {} : { post: { ...options.post } }),
  });

  function report(): void {
    for (const [what, { count, ids }] of omitted) options.onOmitted?.({ what, count, ids });
  }
}

/** The instance fields of slot `slot` by name. */
function fieldValues(dyn: DynamicSet, slot: number): SnapshotParams {
  const fl = dyn.fields!, out: Record<string, number | number[]> = {};
  for (const f of fl.layout.fields) {
    const at = slot * fl.layout.floats + f.offset;
    out[f.name] = f.width === 1 ? fl.values[at] : numbers(fl.values, at, f.width);
  }
  return out;
}

/** The scene's screen passes (Scene.screen), with their parameters' names and whether a pass of a list rests. */
export function screenPasses(state: Inspected): { name: string; params: string[]; rests: boolean }[] {
  const chain = state.core.chain, single = state.core.screen?.values;
  const passes = chain ? chain.plan.passes.map((p, i) => ({ name: p.name, values: p.values, rests: chain.rests.off[i] !== 0 }))
    : single ? [{ name: single.def.name, values: single, rests: false }] : [];
  return passes.map(p => ({ name: p.name, params: p.values.def.params.map(d => d.name), rests: p.rests }));
}

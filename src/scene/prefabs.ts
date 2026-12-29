// Prefabs (zorzajs/prefabs): createPrefab takes a snapshot of a group subtree (or of one linked object) and Prefab.spawn
// makes independent copies of it. A snapshot holds values only, so the source may change or go afterwards. A copy shares
// the scene's meshes, materials and textures; its nodes, instances, lights, cameras, skeletons and clip clocks are its
// own.
//
// An entry of its own, so a game with groups and no prefabs downloads none of it. Copying allocates: it is for building
// a level, not for a frame.

import { fail } from '../core/assert.ts';
import {
  DRAW_IN, INSTANCE_FLOATS, I_MATERIAL, spawnDynamic, writeDynamicUvTransform, type SpawnOptions,
} from '../render/dynamic-draws.ts';
import { I_JOINT_OFFSET, I_LIGHT_MASK } from '../render/instance-layout.ts';
import { createCamera, type Camera } from '../scene-contract/camera.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { attach } from './attachments.ts';
import type { AnimPlayer } from '../anim/player.ts';
import type { GraphDesc } from '../anim/graph.ts';
import { Instance, type AddOptions, type ObjectRoot } from './instance.ts';
import { LIGHT_FLOATS, L_INFO, markLight } from '../render/lights.ts';
import { addLight, type Light } from './light-object.ts';
import type { GroupOptions, GroupScene, Linkable, LinkOptions, SceneNode, Taggable, Tags } from './groups.ts';

/** Where and how Prefab.spawn puts a copy. What is left out is as the source was when the prefab was made. */
export interface PrefabSpawnOptions {
  /** The group the copy's root hangs from. @default null */
  parent?: SceneNode | null;
  position?: ArrayLike<number>;
  rotation?: GroupOptions['rotation'];
  scale?: GroupOptions['scale'];
  visible?: boolean;
  name?: string;
  /** The root's id. The other nodes get new ids of the scene's own ('node-7'). */
  id?: string;
  /** The root's data. */
  data?: unknown;
}

/** One copy of a prefab. Change it through its nodes and their objects; nothing it changes reaches another copy. */
export interface PrefabCopy {
  /** The copy's top group. */
  readonly root: SceneNode;
  /** False once remove() ran, or the root was removed. */
  readonly alive: boolean;
  /** The copy of the node that had the id `source` when the prefab was made, or null. */
  node(source: string): SceneNode | null;
  /** The copy of the first node of that name, or null. */
  find(name: string): SceneNode | null;
  /** Removes the whole copy: its nodes, instances, lights and everything attached to them. False when already gone. */
  remove(): boolean;
}

/** A reusable snapshot of a subtree (createPrefab). */
export interface Prefab {
  /** Adds one copy. A copy that cannot be made whole (instance or light slots full) leaves nothing and throws. */
  spawn(options?: PrefabSpawnOptions): PrefabCopy;
}

/** What the prefabs reach of the group table. */
interface PrefabHost {
  readonly scene: GroupScene;
  create(options: GroupOptions): SceneNode;
  add(parent: SceneNode, child: Linkable, options: LinkOptions): SceneNode;
  remove(node: SceneNode, release: boolean): void;
  tags(object: Taggable): Tags;
  /** The tags of each tagged object (a group's are its node's). */
  readonly tagged: Map<Taggable, ReadonlySet<string>>;
}

/** A model instance of scene.add (src/engine-models.ts). */
interface ModelObject extends Instance {
  readonly _modelParts: readonly Instance[];
  /** The first part that draws, when the model object itself does not: the state the whole model was given. */
  readonly _drawn?: Instance;
  readonly _player: AnimPlayer<unknown> | undefined;
  /** The material variant chosen with zorzajs/variants. */
  readonly _variant?: { copy(to: ModelObject): void };
  /** scene.add of the same model. */
  _again(options: AddOptions): ModelObject;
}

/** What a copy of an instance needs, read from its slot. Values only. */
interface InstanceState {
  /** The arena mesh; a model's is unused. */
  mesh: number;
  spawn: SpawnOptions;
  uv: readonly number[] | null;
  tags: readonly string[];
  model: ModelState | null;
  attached: readonly Attached[];
}

interface ModelState {
  again: ModelObject['_again'];
  options: AddOptions;
  /** play() of what played, or the graph and its parameters. */
  clip: { name: string; speed: number; loop: boolean } | null;
  graph: GraphDesc | null;
  params: readonly (readonly [string, number | boolean])[];
  /** The morph weights of each part, in _modelParts order. */
  weights: readonly (ArrayLike<number> | undefined)[];
  /** What casts, the visibility bits and the light mask of each part: a pack can give a node its own (PackInput.statics). */
  flags: readonly (readonly [castShadows: boolean, visibility: number, lightMask: number])[];
  variant: ModelObject['_variant'];
}

/** An instance attached (not grouped) to another. */
interface Attached {
  state: InstanceState;
  offset: readonly number[];
  policy: 'remove' | 'detach';
  joint: number;
}

interface NodeState {
  source: string;
  name: string | null;
  data: unknown;
  local: readonly number[];
  angles: boolean;
  order: number;
  visible: boolean;
  aim: readonly number[] | null;
  tags: readonly string[];
  object: InstanceState | LightState | CameraState | null;
  children: readonly NodeState[];
}

/** `shape`: where a light of zorzajs/lights has its shape in the scene's light data, else 0; a copy reads it there. */
interface LightState { light: LightDesc & { visible: boolean }; shape: number; tags: readonly string[] }
interface CameraState { camera: Camera; tags: readonly string[] }

const isModel = (o: Instance): o is ModelObject => '_modelParts' in o;

function cloneData(data: unknown, what: string): unknown {
  if (data === undefined) return undefined;
  try {
    return structuredClone(data);
  } catch {
    return fail(`createPrefab: ${what}'s data cannot be copied by structuredClone; keep plain values in data`);
  }
}

function tagsOf(host: PrefabHost, object: Taggable): readonly string[] {
  return [...(host.tagged.get(object) ?? [])];
}

/** The mesh, look and options of the instance on `o`'s slot. */
function readSlot(o: Instance): { mesh: number; spawn: SpawnOptions; uv: readonly number[] | null; jointOffset: number } {
  const root = o._root, set = root.dyn!, slot = o._slot(), arena = root.core.arena;
  const mesh = set.mesh[slot], item = set.firstItem[slot], at = item * INSTANCE_FLOATS;
  const materials: number[] = [];
  let overridden = false;
  for (let s = 0, it = item; s < set.itemCount[slot]; s++, it = set.itemNext[it]) {
    const m = set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL];
    materials.push(m);
    overridden ||= m !== arena.geometry.material[arena.firstGeometry[mesh] + s];
  }
  const spawn: SpawnOptions & Record<string, unknown> = {
    tint: Array.from(set.tint.subarray(slot * 4, slot * 4 + 4)),
    visible: set.visible[slot] !== 0,
    castShadows: set.castShadow[slot] !== 0,
    lightMask: set.recordsU32[at + I_LIGHT_MASK],
  };
  if (overridden) spawn.materials = materials;
  if (set.visibility !== null) spawn.visibility = set.visibility[slot];
  if (set.user !== null) spawn.user = Array.from(set.user.subarray(slot * 3, slot * 3 + 3));
  if (set.fields !== null) {
    const { layout, values } = set.fields, fields: Record<string, number | number[]> = {};
    for (const f of layout.fields) {
      const from = slot * layout.floats + f.offset;
      fields[f.name] = f.width === 1 ? values[from] : Array.from(values.subarray(from, from + f.width));
    }
    spawn.fields = fields;
  }
  const morph = set.morph;
  if (morph !== null && morph.meshes.targets[mesh] > 0 && morph.blockOf[slot] !== 0) {
    const from = ((morph.blockOf[slot] - 1) / morph.blockSize) * morph.meshes.maxTargets;
    spawn.morphWeights = Array.from(morph.weights.subarray(from, from + morph.meshes.targets[mesh]));
  }
  const uvx = set.uvx;
  const uv = uvx !== null && uvx.on[slot] !== 0 ? Array.from(uvx.values.subarray(slot * 4, slot * 4 + 4)) : null;
  return { mesh, spawn, uv, jointOffset: set.recordsU32[at + I_JOINT_OFFSET] };
}

/** The setters of one part's flags: a model object's own set every part. */
const PART_FLAGS = (['castShadows', 'visibility', 'lightMask'] as const).map((name) => Object.getOwnPropertyDescriptor(Instance.prototype, name)!);

function readModel(o: ModelObject): ModelState {
  const player = o._player, drawn = readSlot(o._drawn ?? o).spawn;
  const options: AddOptions = {
    visible: drawn.visible, tint: drawn.tint, castShadows: drawn.castShadows, visibility: drawn.visibility, lightMask: drawn.lightMask,
    user: drawn.user, params: drawn.fields,
  };
  let clip: ModelState['clip'] = null, graph: GraphDesc | null = null;
  const params: [string, number | boolean][] = [];
  if (player !== undefined) {
    graph = player._desc;
    if (graph !== null) {
      for (const name in player.params) params.push([name, player.params[name]]);
      if (player.playing !== null) clip = { name: player.playing, speed: player.instance.graph!.timeScale, loop: true };
    } else if (player.playing !== null) {
      const model = player.model, c = player._clip, gi = player.instance.graph!;
      clip = { name: player.playing, speed: gi.params[model._speedParam[c]], loop: gi.layers[0].state === model._loopState[c] };
    }
  }
  const spawns = o._modelParts.map((part) => readSlot(part).spawn), weights = spawns.map((s) => s.morphWeights);
  const flags = spawns.map((s) => [s.castShadows!, s.visibility ?? 1, s.lightMask!] as const);
  return { again: o._again, options, clip, graph, params, weights, flags, variant: o._variant };
}

function readInstance(host: PrefabHost, o: Instance): InstanceState {
  if (o._binding?.body.alive) fail('createPrefab: an instance follows a physics body; call follow(null) first, and follow() each copy');
  const slot = o._slot(), { att, dyn } = host.scene, root = o._root;
  const model = isModel(o) ? readModel(o) : null;
  const read = readSlot(o);
  if (model === null && read.jointOffset !== 0) {
    fail('createPrefab: an instance draws the joints at a jointOffset of its own, which a copy would share; load the model with scene.add');
  }
  const own = model === null ? null : new Set((o as ModelObject)._modelParts);
  const joints = model === null ? null : (o as ModelObject)._player?.instance;
  const attached: Attached[] = [];
  if (att.count !== 0 && slot < att.slotCapacity) {
    for (let row = att.firstChild[slot]; row >= 0; row = att.next[row]) {
      const childSlot = att.child[row], child = root.objects[childSlot];
      if (child !== undefined && !child.alive) continue;
      if (child === undefined) {
        // Spawned by handle (scene.spawn): there is no object to copy it from.
        fail('createPrefab: an instance attached to the subtree was not made by scene.add');
      }
      if (own?.has(child)) continue;
      const source = att.source[row];
      if (source !== null && source !== joints) fail('createPrefab: an instance is attached to a joint of a model outside what is copied');
      const b = row * 8, a = row * 4;
      attached.push({
        state: readInstance(host, child),
        offset: [...att.offset.subarray(b, b + 8), ...att.offsetAxes.subarray(a, a + 3)],
        policy: att.policy[row] === 1 ? 'detach' : 'remove',
        joint: source === null ? -1 : att.joint[row],
      });
    }
  }
  if (dyn !== o._root.dyn) fail('createPrefab: an instance of another scene');
  // The list links a new child first: oldest first, so copies attach in the source's order.
  attached.reverse();
  return { mesh: read.mesh, spawn: read.spawn, uv: read.uv, tags: tagsOf(host, o), model, attached };
}

function readLight(host: PrefabHost, light: Light): LightState {
  const list = light._list, i = light.index, kind = light.kind;
  if (list.wantsShadow[i] !== 0) {
    fail(`createPrefab: light ${light.name !== null ? `'${light.name}'` : i} casts shadows, and shadow views are made with the scene; set({ castShadows: false }) on it first`);
  }
  const desc: Record<string, unknown> = {
    kind, color: Array.from(light.color), intensity: light.intensity, visible: light.visible,
    layer: list.u32[i * LIGHT_FLOATS + L_INFO + 1], channels: list.u32[i * LIGHT_FLOATS + L_INFO + 3],
  };
  const { radius, shadow } = (list.descs[i] ?? {}) as { radius?: number; shadow?: object };
  if (shadow !== undefined) desc.shadow = { ...shadow };
  if (kind !== 'directional') { desc.position = Array.from(light.position); desc.range = light.range; if (radius !== undefined) desc.radius = radius; }
  if (kind !== 'point') desc.direction = Array.from(light.direction);
  if (kind === 'spot') { desc.innerAngle = light.innerAngle; desc.outerAngle = light.outerAngle; }
  const shape = list.u32[i * LIGHT_FLOATS + L_INFO] >>> 8;
  return { light: desc as unknown as LightState['light'], shape, tags: tagsOf(host, light) };
}

function copyCamera(from: Camera): Camera {
  const camera = createCamera({
    position: [from.position[0], from.position[1], from.position[2]], target: [from.target[0], from.target[1], from.target[2]],
    up: [from.up[0], from.up[1], from.up[2]], projection: from.projection, fovY: from.fovY, height: from.height,
    near: from.near, far: from.far, safeArea: from.safeArea && { ...from.safeArea }, mask: from.mask,
  });
  camera.aspect = from.aspect;
  return camera;
}

function readNode(host: PrefabHost, node: SceneNode): NodeState {
  const object = node.object;
  let state: NodeState['object'] = null;
  if (object !== null) {
    if ('viewProj' in object) state = { camera: copyCamera(object), tags: tagsOf(host, object) };
    else if ('_entries' in object) {
      fail(`createPrefab: '${node.name ?? node.id}' is a node of a packed scene's hierarchy, whose parts cannot be copied; load the model with scene.add`);
    } else if ('_handle' in object) state = readInstance(host, object as Instance);
    else state = readLight(host, object as Light);
  }
  return {
    source: node.id, name: node.name, data: cloneData(node.data, `'${node.name ?? node.id}'`),
    local: Array.from(node._l), angles: node._angles, order: node._order, visible: node.visible,
    aim: node._aim === null ? null : Array.from(node._aim),
    tags: object === null ? tagsOf(host, node) : [],
    object: state,
    children: node.children.map((child) => readNode(host, child)),
  };
}

/** What a spawn made outside its nodes, for remove. */
interface Made {
  instances: Instance[];
  objects: Taggable[];
}

function register(root: ObjectRoot, handle: number): Instance {
  const o = new Instance(root, handle), slot = handle & root.dyn!.slotMask;
  while (root.objects.length <= slot) root.objects.push(undefined);
  root.objects[slot] = o;
  return o;
}

function tag(host: PrefabHost, object: Taggable, tags: readonly string[]): void {
  if (tags.length > 0) host.tags(object).add(...tags);
}

/** A new instance of `state`, with what was attached to it. Every one made goes into `made` at once. */
function spawnInstance(host: PrefabHost, state: InstanceState, made: Made): Instance {
  const root = host.scene.objects() ?? fail('spawn: the scene was destroyed');
  let o: Instance;
  if (state.model !== null) {
    const m = state.model;
    const model = m.again(m.options);
    made.instances.push(model);
    o = model;
    m.variant?.copy(model);
    m.weights.forEach((weights, i) => {
      if (weights !== undefined) Instance.prototype.setMorphWeights.call(model._modelParts[i], weights);
    });
    // Part by part: the pack's own flags win over the options a model is added with.
    m.flags.forEach((flags, i) => PART_FLAGS.forEach(({ get, set }, k) => {
      if (get!.call(model._modelParts[i]) !== flags[k]) set!.call(model._modelParts[i], flags[k]);
    }));
    const player = model._player;
    if (player !== undefined) {
      if (m.graph !== null) {
        player.setGraph(m.graph);
        for (const [name, value] of m.params) player.params[name] = value;
      }
      if (m.clip !== null) {
        player.play(m.clip.name, m.graph !== null ? { fade: 0, speed: m.clip.speed } : { fade: 0, speed: m.clip.speed, loop: m.clip.loop });
      }
    }
  } else {
    const set = root.dyn!, core = root.core;
    const slot = spawnDynamic(set, core.arena, core.materials, state.mesh, state.spawn);
    o = register(root, set.handles[slot]);
    made.instances.push(o);
  }
  made.objects.push(o);
  if (state.uv !== null) {
    for (let k = 0; k < 4; k++) DRAW_IN[k] = state.uv[k];
    writeDynamicUvTransform(o._root.dyn!, o._root.core.arena, o._root.core.materials, o._slot());
  }
  tag(host, o, state.tags);
  for (const child of state.attached) {
    const c = spawnInstance(host, child.state, made);
    const joints = child.joint < 0 ? undefined : (o as ModelObject)._player!.instance;
    attach(host.scene.att, o._root.dyn!, c._handle, o._handle, {
      offset: child.offset, onParentRemoved: child.policy,
      joint: joints && { source: joints, index: child.joint },
    });
  }
  return o;
}

function spawnNode(host: PrefabHost, state: NodeState, parent: SceneNode | null, made: Made, ids: Map<string, SceneNode>, root: LinkOptions): SceneNode {
  const options: LinkOptions = { name: root.name ?? state.name ?? undefined, id: root.id, data: root.data ?? cloneData(state.data, 'a node') };
  const object = state.object;
  let node: SceneNode;
  if (object === null) {
    node = host.create({ ...options, parent });
  } else if ('camera' in object) {
    const camera = copyCamera(object.camera);
    node = host.add(parent!, camera, options);
    made.objects.push(camera);
    tag(host, camera, object.tags);
  } else if ('light' in object) {
    const lights = host.scene.lights() ?? fail('spawn: the scene was destroyed');
    const light = addLight(lights, object.light);
    if (object.shape !== 0) {
      lights.list.u32[light.index * LIGHT_FLOATS + L_INFO] |= object.shape << 8;
      markLight(lights.list, light.index);
    }
    made.objects.push(light);
    node = host.add(parent!, light, options);
    tag(host, light, object.tags);
  } else {
    const o = spawnInstance(host, object, made);
    node = host.add(parent!, o, options);
  }
  ids.set(state.source, node);
  node._l.set(state.local);
  node._angles = state.angles;
  node._order = state.order;
  if (state.aim !== null) node._aim!.set(state.aim);
  node._own = state.visible;
  node._refreshShown();
  node._mark();
  tag(host, node, state.tags);
  for (const child of state.children) spawnNode(host, child, node, made, ids, {});
  return node;
}

function removeCopy(host: PrefabHost, root: SceneNode | null, made: Made): void {
  // What was attached first: a 'detach' policy would otherwise leave it behind.
  for (let i = made.instances.length - 1; i >= 0; i--) {
    const o = made.instances[i];
    if (o.alive && o._linked === null) o.remove();
  }
  if (root?.alive) host.remove(root, false);
  for (const object of made.objects) host.tagged.delete(object);
}

/**
 * A snapshot of `node` and everything under it (instances and what is attached to them, lights, cameras, names, tags,
 * data, poses and visibility) that Prefab.spawn copies. Meshes, materials and textures are shared; everything a game can
 * change is the copy's own.
 * @throws {EngineError} On a removed node, a packed scene's node, a shadowed light, an instance that follows a body, and
 * data structuredClone cannot copy.
 * @example
 * const room = scene.createGroup({ name: 'room' });
 * room.add(scene.add('door'), { name: 'door' });
 * const prefab = createPrefab(room);
 * const copy = prefab.spawn({ position: [8, 0, 0] });
 * copy.remove();
 */
export function createPrefab(node: SceneNode): Prefab {
  node._live();
  const host: PrefabHost = node._g;
  const state = readNode(host, node);
  // An object cannot be a root: its copy hangs from a group of its own.
  const top: NodeState = state.object === null ? state : {
    source: '', name: state.name, data: undefined, local: [0, 0, 0, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0], angles: true, order: 0,
    visible: true, aim: null, tags: [], object: null, children: [state],
  };
  return {
    spawn(options = {}) {
      const made: Made = { instances: [], objects: [] }, ids = new Map<string, SceneNode>();
      const { parent = null, position, rotation, scale, visible, name, id, data } = options;
      // createGroup's checks of the parent and the pose, before anything is made.
      const root = host.create({ parent, position, rotation, scale, visible, name: name ?? top.name ?? undefined, id, data: data ?? cloneData(top.data, 'the root') });
      try {
        const l = root._l;
        if (position === undefined) for (let k = 0; k < 3; k++) l[k] = top.local[k];
        if (scale === undefined) for (let k = 3; k < 6; k++) l[k] = top.local[k];
        if (rotation === undefined) {
          for (let k = 6; k < 13; k++) l[k] = top.local[k];
          root._angles = top.angles;
          root._order = top.order;
        }
        if (visible === undefined) root._own = top.visible;
        root._refreshShown();
        root._mark();
        ids.set(top.source, root);
        tag(host, root, top.tags);
        for (const child of top.children) spawnNode(host, child, root, made, ids, {});
      } catch (error) {
        removeCopy(host, root, made);
        throw error;
      }
      return {
        root,
        get alive() { return root.alive; },
        node(source) {
          const n = ids.get(source);
          return n?.alive ? n : null;
        },
        find(wanted) {
          for (const n of ids.values()) if (n.alive && n.name === wanted) return n;
          return null;
        },
        remove() {
          if (!root.alive) return false;
          removeCopy(host, root, made);
          return true;
        },
      };
    },
  };
}

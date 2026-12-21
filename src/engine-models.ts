// Loaded only for scenes containing packed models. Static packs never import the animation world.
import type { AnimListener, AnimModel, AnimPlayer, AnimPlayers } from './anim/player.ts';
import type { AnimWorld } from './anim/world.ts';
import type { SceneModel } from './asset/merge-models.ts';
import { fail } from './core/assert.ts';
import type { Scene } from './engine.ts';
import {
  addObject, EVENT_TYPES, Instance, readWorldPose, type AddOptions, type InstanceEventType,
  type InstancePointerListener, type ObjectRoot,
} from './scene/instance.ts';
import { nodeWorldPose } from './scene/model-nodes.ts';
import { indexByName } from './scene/object-names.ts';

type Layer<K extends 'addTwoBoneIK' | 'addLookAt' | 'addSpringChain'> =
  (desc: Parameters<AnimWorld[K]>[1]) => ReturnType<AnimWorld[K]>;

export interface ModelJoint {
  readonly owner: Instance;
  readonly index: number;
  readonly source: import('./anim/world.ts').AnimInstance;
  readonly worldPosition: { readonly x: number; readonly y: number; readonly z: number };
  readonly worldQuaternion: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
}

export type ModelInstance = Instance & Pick<AnimPlayer, 'clips' | 'playing' | 'play' | 'stop' | 'setGraph' | 'trigger' | 'params'> & {
  joint(name: string): ModelJoint;
  addTwoBoneIK: Layer<'addTwoBoneIK'>;
  addLookAt: Layer<'addLookAt'>;
  addSpringChain: Layer<'addSpringChain'>;
  setMorphWeights(weights: ArrayLike<number>, offset?: number): void;
  on(name: string, fn: AnimListener<ModelInstance>): ModelInstance;
  off(name: string, fn?: AnimListener<ModelInstance>): ModelInstance;
};

function joint(scene: Scene, owner: Instance, player: AnimPlayer<ModelInstance>, name: string): ModelJoint {
  const source = player.instance, index = indexByName(source.skeleton.names, name, 'joint');
  const pose = new Float64Array(8);
  function axis(i: number): number {
    if (!nodeWorldPose(scene, owner, source, index, pose)) fail('joint: the model was removed');
    return pose[i];
  }
  return {
    owner, index, source,
    worldPosition: { get x() { return axis(0); }, get y() { return axis(1); }, get z() { return axis(2); } },
    worldQuaternion: { get x() { return axis(4); }, get y() { return axis(5); }, get z() { return axis(6); }, get w() { return axis(7); } },
  };
}

export async function prepareModels(models: SceneModel[]) {
  const byName = new Map(models.map(m => [m.key, m]));
  const animations = new Map<string, AnimModel>();
  let players: AnimPlayers | undefined;
  const animated = models.filter(m => m.owner === m.key && m.skeleton >= 0);
  if (animated.length) {
    const [{ loadAnimModel }, { createAnimPlayers }] = await Promise.all([import('./anim/model-anim.ts'), import('./anim/player.ts')]);
    players = createAnimPlayers();
    await Promise.all(animated.map(async m => {
      animations.set(m.key, await loadAnimModel(m.model.pack, m.model.name, m.key, m.model.events));
    }));
  }
  const live: AnimPlayer<ModelInstance>[] = [];
  const slots = new Map<Instance, number>();
  const pose = new Float64Array(11);
  function release(o: Instance): void {
    const slot = slots.get(o);
    if (slot === undefined) return;
    const player = live[slot], last = live.pop()!;
    slots.delete(o);
    if (slot < live.length) {
      live[slot] = last;
      slots.set(last.object, slot);
    }
    players!.remove(player);
  }
  function add(scene: Scene, root: ObjectRoot, key: string, options?: AddOptions): ModelInstance {
    const m = byName.get(key)!;
    if (!m.meshes.length) fail('scene.add: model ' + key + ' has no meshes');
    function material(): never { return fail("use scene.materials['" + m.owner + "/…'] for a model"); }
    if (options?.material !== undefined || options?.materials !== undefined) material();
    const animation = animations.get(m.owner);
    const parts: Instance[] = [];
    const toc = m.model.pack.toc;
    const entry = toc.models[m.model.pack.modelIndex(m.model.name)];
    const weights = options?.morphWeights;
    if (weights !== undefined) {
      let count = 0;
      for (const mesh of entry.meshes) {
        const morph = toc.meshes[mesh].morph;
        if (morph) count = Math.max(count, morph.firstWeight + morph.targets);
      }
      if (weights.length !== count) fail(`scene.add: model ${key} takes ${count} morph weights`);
    }
    const player = animation && players!.add<ModelInstance>(animation, scene);
    // A mesh the pack kept once (MeshDesc.placements) is one child per copy. The first part is the model's handle and
    // stands at the model's pose, so it is a mesh in model space; a model that has none gets an anchor, never drawn.
    // A stretch mesh takes stretch children only, so the handle is a plain mesh when the model has one.
    const order = [...m.meshes.keys()];
    let first = order.findIndex((i) => m.placements[i] === undefined && !m.stretched[i]);
    if (first < 0) first = order.findIndex((i) => m.placements[i] === undefined);
    const anchored = first < 0;
    if (anchored) first = Math.max(0, m.stretched.indexOf(false));
    else order.unshift(...order.splice(first, 1));
    const shared = {
      tint: options?.tint, visible: options?.visible, castShadows: options?.castShadows, visibility: options?.visibility,
      lightMask: options?.lightMask, user: options?.user, params: options?.params,
    };
    try {
      if (anchored) parts.push(addObject(root, m.meshes[first], { ...options, visible: false, castShadows: false }));
      for (const i of order) {
        const copies = m.placements[i];
        if (copies !== undefined) {
          for (const copy of copies) {
            const part = addObject(root, m.meshes[i], {
              ...shared, parent: parts[0], position: copy.position, quaternion: copy.rotation, scale: copy.scale,
            });
            part._source = copy;
            parts.push(part);
          }
          continue;
        }
        const morph = toc.meshes[entry.meshes[i]].morph;
        const part = addObject(root, m.meshes[i], {
          ...(parts.length === 0 ? options : { ...shared, parent: parts[0] }),
          jointOffset: player?.instance.jointOffset,
          morphWeights: weights && morph
            ? Array.from({ length: morph.targets }, (_, j) => weights[morph.firstWeight + j]) : undefined,
        });
        parts.push(part);
        if (player && morph && morph.skeleton === m.skeleton) {
          // The first part later gains a model-wide setter. Each animation binding writes only its own part.
          players!.world.bindMorph(player.instance, {
            get alive() { return part.alive; },
            setMorphWeights: part.setMorphWeights.bind(part),
          }, morph.firstWeight);
        }
      }
    } catch (error) {
      for (const part of parts) part.remove();
      if (player) players!.remove(player);
      throw error;
    }
    const o = parts[0] as ModelInstance;
    if (player) {
      player.object = o;
      slots.set(o, live.length);
      live.push(player);
      // A child removed by attachment policy never goes through its public remove().
      root.dyn!.releasePlayer ??= slot => {
        const removed = root.objects[slot];
        if (removed) release(removed);
      };
    }
    for (let i = 1; i < parts.length; i++) parts[i]._modelOwner = o;
    function active(): AnimPlayer<ModelInstance> {
      o._slot();
      return player ?? fail('model ' + key + ' has no skeleton or clips');
    }
    const proto = Instance.prototype;
    const props: PropertyDescriptorMap = {
      material: { get: material, set: material }, setMaterial: { value: material },
      remove: { value() {
        if (!o.alive) return false;
        release(o);
        for (let i = 1; i < parts.length; i++) parts[i].remove();
        return proto.remove.call(o);
      } },
      clips: { get() { o._slot(); return player?.clips ?? []; } },
      playing: { get() { o._slot(); return player?.playing ?? null; } },
      joint: { value: (name: string) => joint(scene, o, active(), name) },
      // What the guides read (src/scene/guides.ts): every part, and the animated instance. Not `_parts`, which marks a
      // packed node to the groups (src/scene/groups.ts link).
      _modelParts: { value: parts },
      _anim: { get: () => player?.instance ?? null },
      // What a prefab copies the model by (src/scene/prefabs.ts).
      _player: { value: player },
      _again: { value: (again: AddOptions) => add(scene, root, key, again) },
      setMorphWeights: { value(weights: ArrayLike<number>, offset = 0) {
        o._slot();
        // Meshes kept once have no targets; the others stand in `parts` in `order`, the unshared first.
        for (let k = 0, at = 0; k < order.length; k++) {
          const i = order[k], copies = m.placements[i];
          if (copies !== undefined) { at += copies.length; continue; }
          const morph = toc.meshes[entry.meshes[i]].morph;
          if (morph) proto.setMorphWeights.call(parts[at + (anchored ? 1 : 0)], weights, offset + morph.firstWeight);
          at++;
        }
      } },
    };
    // An anchor stays hidden whatever the model is told.
    const drawn = anchored ? parts.slice(1) : parts;
    props._drawn = { value: drawn[0] ?? parts[0] };
    for (const field of ['visible', 'tint'] as const) {
      const desc = Object.getOwnPropertyDescriptor(proto, field)!;
      const get = field === 'visible' && anchored && drawn.length > 0
        ? function (this: Instance) { return desc.get!.call(o._linked !== null ? o : drawn[0]); } : desc.get;
      props[field] = { get, set(value) {
        // In a group the flag is the node's, which shows every part through _applyVisible.
        if (field === 'visible' && o._linked !== null) desc.set!.call(o, value);
        else for (const p of field === 'visible' ? drawn : parts) desc.set!.call(p, value);
      } };
    }
    props._applyVisible = { value: (v: boolean) => { for (const p of drawn) proto._applyVisible.call(p, v); } };
    if (player) props.params = { get: () => active().params };
    for (const method of ['play', 'stop', 'trigger', 'setGraph'] as const) {
      props[method] = { value: player ? player[method].bind(player) : active };
    }
    props.addTwoBoneIK = { value: (desc: Parameters<AnimWorld['addTwoBoneIK']>[1]) => activeWorld().addTwoBoneIK(active().instance, desc) };
    props.addLookAt = { value: (desc: Parameters<AnimWorld['addLookAt']>[1]) => activeWorld().addLookAt(active().instance, desc) };
    props.addSpringChain = { value: (desc: Parameters<AnimWorld['addSpringChain']>[1]) => activeWorld().addSpringChain(active().instance, desc) };
    function activeWorld() { active(); return players!.world; }
    for (const method of ['on', 'off'] as const) {
      props[method] = { value(name: string, fn: AnimListener<ModelInstance> | InstancePointerListener) {
        if (EVENT_TYPES.includes(name as InstanceEventType)) proto[method].call(o, name as InstanceEventType, fn as InstancePointerListener);
        else if (method === 'off') player?.off(name, fn as AnimListener<ModelInstance>);
        else active().on(name, fn as AnimListener<ModelInstance>);
        return o;
      } };
    }
    return Object.defineProperties(o, props);
  }
  return {
    add, byName,
    many(key: string) {
      const model = byName.get(key);
      if (!model) return key;
      if (model.meshes.length !== 1 || model.skinned) fail('addMany: ' + key + ' must have one unskinned mesh');
      if (model.placements[0] !== undefined) fail('addMany: ' + key + ' was packed with sharedGeometry, which places copies of its mesh; use scene.add, or pack it without the option');
      return model.meshes[0];
    },
    update(dt: number) {
      if (!players) return;
      for (let i = live.length - 1; i >= 0; i--) {
        const p = live[i], o = p.object;
        if (!o.alive) { release(o); continue; }
        readWorldPose(o, pose);
        players.world.setWorldTransform(p.instance, pose[0], pose[1], pose[2], pose[4], pose[5], pose[6], pose[7], pose[3]);
        players.world.setVisible(p.instance, o.visible);
      }
      players.update(dt);
    },
    destroy() { while (live.length) release(live[live.length - 1].object); },
  };
}

export type SceneModels = Awaited<ReturnType<typeof prepareModels>>;

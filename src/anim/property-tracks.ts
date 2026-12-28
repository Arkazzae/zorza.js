// Property tracks (KHR_animation_pointer on a material factor, a light, a camera or a node's visibility; the rows of
// src/core/pointer-properties.ts). They play as morph weights do: each component is one more weight of the model's
// skeleton (Pose.w) whose rest value is the file's, so the players' fades, blends, layers, additive deltas, seeking and
// stop() apply to them with no code of their own, and a clip without a channel for a property leaves it at the file's
// value. A model without a skeleton gets one joint that nothing draws.
//
// bindProperties writes the blended values to live objects through their public setters, only when a value changed
// since its own last write: a property nothing animates keeps what the game set. The objects are reached through
// structural types, so this module imports nothing of the renderer (§3). Binding allocates; writing does not.

import { fail } from '../core/assert.ts';
import type { ClipData, ReducedClipData, SkeletonData } from '../asset/pack-reader.ts';
import type { TocAuthoredScene, TocClip, TocPropertyTarget } from '../asset/pack-format.ts';
import { pointerProperty, pointerSize, type PointerProperty } from '../core/pointer-properties.ts';
import type { AnimModel } from './player.ts';
import type { AnimInstance, AnimWorld } from './world.ts';
import type { SkeletonInput } from './skeleton.ts';

/** A property of a model's clips, and where its components lie in the pose's weights. */
export interface AnimProperty extends TocPropertyTarget {
  readonly offset: number;
}

/** pack-format CLIP_PATH_WEIGHTS and CLIP_PATH_PROPERTY. */
const WEIGHTS = 3, PROPERTY = 7;

/**
 * A property clip's table and channels, refused by name where the pack does not hold what they claim: the reader only
 * bounds them. `materials`: how many the model has.
 */
function checkClip(clip: ClipData, table: readonly TocPropertyTarget[], materials: number): void {
  const at = `bindProperties: clip '${clip.name}'`;
  const floats = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
  for (const t of table) {
    const row = pointerProperty(t.property);
    if (row === undefined) fail(`${at}: not a property this reader animates: ${String(t.property)}`);
    if (!Number.isInteger(t.index) || t.index < 0 || (row.object === 'material' && t.index >= materials)
      || !floats(t.rest, pointerSize(row.type))) fail(`${at}: property '${row.name}' has a bad index or rest value`);
    if (t.other !== undefined && !floats(t.other, row.name === 'emissiveStrength' ? 3 : 1)) fail(`${at}: property '${row.name}' has a bad partner value`);
  }
  for (let c = 0; c < clip.channelPath.length; c++) {
    if (clip.channelPath[c] === PROPERTY && clip.channelWeights![c] !== table[clip.channelJoint[c]]?.rest.length) fail(`${at}: channel ${c} moves no property of its size`);
  }
}

/**
 * The model's skeleton and clips with its property channels turned into weights channels after the morph weights, and
 * the table of those properties. `skeleton` null: a model without one. Load time.
 */
export function propertyWeights(
  skeleton: SkeletonData | null, clips: readonly (ClipData | ReducedClipData)[],
  entries: readonly TocClip[], materials: number,
): {
  skeleton: SkeletonInput; clips: (ClipData | ReducedClipData)[]; properties: AnimProperty[];
} {
  const base: SkeletonInput = skeleton ?? {
    name: 'properties', names: ['properties'], parents: [-1], restTranslation: [0, 0, 0], restRotation: [0, 0, 0, 1], restScale: [1, 1, 1],
  };
  const weights = Array.from(base.morphWeights ?? []);
  const properties: AnimProperty[] = [];
  const byKey = new Map<string, AnimProperty>();
  const out = clips.map((clip, i) => {
    const { properties: targets, encoding } = entries[i];
    if (targets === undefined) return clip;
    // A reduced clip has no property channel.
    if (encoding !== 'sampled-f32' || !Array.isArray(targets)) return fail(`bindProperties: clip '${clip.name}' with properties is not 'sampled-f32'`);
    const sampled = clip as ClipData;
    checkClip(sampled, targets, materials);
    const table = targets.map((target) => {
      const key = `${target.property} ${target.index}`;
      let entry = byKey.get(key);
      if (entry === undefined) {
        entry = { ...target, offset: weights.length };
        weights.push(...target.rest);
        byKey.set(key, entry);
        properties.push(entry);
      }
      return entry;
    });
    const channelJoint = Uint16Array.from(sampled.channelJoint), channelPath = Uint8Array.from(sampled.channelPath);
    const channelWeights = new Uint16Array(channelPath.length);
    channelWeights.set(sampled.channelWeights ?? []);
    for (let c = 0; c < channelPath.length; c++) {
      if (channelPath[c] !== PROPERTY) continue;
      const entry = table[channelJoint[c]];
      channelJoint[c] = entry.offset;
      channelPath[c] = WEIGHTS;
      channelWeights[c] = entry.rest.length;
    }
    return { ...sampled, channelJoint, channelPath, channelWeights };
  });
  return { skeleton: { ...base, morphWeights: weights }, clips: out, properties };
}

/** The members of a Material a property writes (scene.materials). */
export interface PropertyMaterial {
  color: readonly number[];
  alpha: number;
  emissive: readonly number[];
  metallic: number;
  roughness: number;
  normalScale: number;
  occlusionStrength: number;
}

/** The members of a Light a property writes. */
export interface PropertyLight {
  readonly alive: boolean;
  color: ArrayLike<number>;
  intensity: number;
  range: number;
  innerAngle: number;
  outerAngle: number;
}

/** The members of a Camera a property writes. */
export interface PropertyCamera {
  fovY: number;
  height: number;
}

/** What bindProperties writes to. Give what the game has: a property without its object is listed in `unbound`. */
export interface PropertyTargets {
  /** `scene.materials`, for material properties. */
  readonly materials?: object;
  /** Where the model's materials lie in it: PackContent's model entry `materials`. Default: index for index. */
  readonly materialMap?: ArrayLike<number>;
  /** PackContent's model entry `authored`, with `placement`: its lights. */
  readonly authored?: TocAuthoredScene;
  /** The placement addAuthoredModel returned: lights and node visibility. */
  readonly placement?: {
    light(node: number): object | undefined;
    setVisible(node: number, visible: boolean): void;
    /** Empty once the placement was removed: a binding then leaves its visibility alone. */
    sources?(): readonly number[];
  };
  /** The game's cameras by glTF camera index (authored camera `source`). */
  readonly cameras?: Readonly<Record<number, PropertyCamera>>;
}

/** A model's properties bound to live objects, written by the world with each pose it evaluates. */
export interface PropertyBinding {
  /** False once removed. */
  readonly alive: boolean;
  /** Properties nothing was given for, as `property index`. */
  readonly unbound: readonly string[];
  /** Writes the file's value back to every property this binding changed. The next evaluated pose writes again. */
  restore(): void;
  /** restore(), and stop writing. Call it when the player goes (AnimPlayers.remove). Safe to repeat. */
  remove(): void;
  /** What the world calls (AnimWorld.bindMorph). */
  setMorphWeights(weights: ArrayLike<number>, offset: number): void;
}

type Write = (value: Float32Array) => void;
interface Bound {
  readonly entry: AnimProperty;
  readonly row: PointerProperty;
  /** The values of the last write; the file's until then. */
  readonly last: Float32Array;
  readonly value: Float32Array;
  /** The file's value as `value` holds it. */
  readonly rest: Float32Array;
  readonly write: Write;
  /** The bound property that writes the same member (the other half of an emission), or null. */
  half: Bound | null;
}

/** Whether what this property writes is the file's value: the binding then lets the object go. */
function atRest(b: Bound): boolean {
  for (let k = 0; k < b.last.length; k++) if (b.last[k] !== b.rest[k]) return false;
  const half = b.half;
  if (half !== null) for (let k = 0; k < half.last.length; k++) if (half.last[k] !== half.rest[k]) return false;
  return true;
}

/** One binding's hold on a member of a live object. */
interface Holder {
  readonly instance: AnimInstance;
  readonly bound: Bound;
}

/**
 * Who writes each member of each live object, so that a material or a camera that several copies of a model share is
 * given back to one that still animates it: writers only write on a change of their own, and would not by themselves.
 */
const holders = new WeakMap<object, Map<string, Holder[]>>();

function holdersOf(object: object, member: string): Holder[] {
  let members = holders.get(object);
  if (members === undefined) holders.set(object, members = new Map());
  let list = members.get(member);
  if (list === undefined) members.set(member, list = []);
  return list;
}

/** After `own` wrote the file's value: the others that hold another one write theirs again. */
function handOver(list: readonly Holder[], own: Holder): void {
  for (let i = 0; i < list.length; i++) {
    const other = list[i];
    if (other !== own && other.instance.alive && !atRest(other.bound)) other.bound.write(other.bound.last);
  }
}

const clamp = (v: number, row: PointerProperty): number => (v < row.min ? row.min : v > row.max ? row.max : v);

/** What writes one property of one material. */
function materialWrite(entry: AnimProperty, material: PropertyMaterial, partner: () => ArrayLike<number>): Write {
  const rgb = [0, 0, 0];
  switch (entry.property) {
    case 'baseColor': {
      const seeThrough = entry.other?.[0] !== 0;
      return (v) => { rgb[0] = v[0]; rgb[1] = v[1]; rgb[2] = v[2]; material.color = rgb; if (seeThrough) material.alpha = v[3]; };
    }
    // glTF's emission is the factor times the strength, and the engine holds the product.
    case 'emissive':
      return (v) => { const s = partner()[0]; rgb[0] = v[0] * s; rgb[1] = v[1] * s; rgb[2] = v[2] * s; material.emissive = rgb; };
    case 'emissiveStrength':
      return (v) => { const f = partner(); rgb[0] = v[0] * f[0]; rgb[1] = v[0] * f[1]; rgb[2] = v[0] * f[2]; material.emissive = rgb; };
    case 'metallic': return (v) => { material.metallic = v[0]; };
    case 'roughness': return (v) => { material.roughness = v[0]; };
    case 'normalScale': return (v) => { material.normalScale = v[0]; };
    case 'occlusionStrength': return (v) => { material.occlusionStrength = v[0]; };
    default: return fail(`bindProperties: no material property '${entry.property}'`);
  }
}

function lightWrite(name: string, lights: readonly PropertyLight[]): Write {
  const set: (light: PropertyLight, v: Float32Array) => void = name === 'lightColor' ? (l, v) => { l.color = v; }
    : name === 'intensity' ? (l, v) => { l.intensity = v[0]; } : name === 'range' ? (l, v) => { l.range = v[0]; }
      : name === 'innerAngle' ? (l, v) => { l.innerAngle = v[0]; } : (l, v) => { l.outerAngle = v[0]; };
  return (v) => { for (let i = 0; i < lights.length; i++) if (lights[i].alive) set(lights[i], v); };
}

/**
 * The range of lights the file gives none: placing chose theirs (addAuthoredModel's defaultRange), while the clips rest
 * at the packer's stand-in `rest`. That value therefore gives each light back the range it was placed with.
 */
function unrangedWrite(lights: readonly PropertyLight[], rest: number): Write {
  const placed = lights.map((l) => l.range), stand = Math.fround(rest);
  return (v) => { for (let i = 0; i < lights.length; i++) if (lights[i].alive) lights[i].range = v[0] === stand ? placed[i] : v[0]; };
}

/** What writes a property, and the object and member it writes. */
interface Target {
  readonly write: Write;
  readonly object: object;
  readonly member: string;
}

/** A node's visibility. A removed placement refuses the call, and never comes back. */
function visibleWrite(placement: NonNullable<PropertyTargets['placement']>, node: number): Write {
  let gone = false;
  return (v) => {
    if (gone) return;
    try {
      placement.setVisible(node, v[0] >= 0.5);
    } catch (error) {
      if (placement.sources?.().length !== 0) throw error;
      gone = true;
    }
  };
}

function writerOf(entry: AnimProperty, row: PointerProperty, targets: PropertyTargets, partner: () => ArrayLike<number>): Target | null {
  const { authored, placement } = targets;
  if (row.object === 'material') {
    const at = targets.materialMap ? targets.materialMap[entry.index] : entry.index;
    if (targets.materials === undefined || !(at >= 0)) return null;
    const material = (targets.materials as Record<number, PropertyMaterial>)[at];
    const member = entry.property === 'emissiveStrength' ? 'emissive' : entry.property;
    return { write: materialWrite(entry, material, partner), object: material, member };
  }
  if (row.object === 'camera') {
    const camera = targets.cameras?.[entry.index];
    if (camera === undefined) return null;
    const write: Write = row.name === 'fovY' ? (v) => { camera.fovY = v[0]; } : (v) => { camera.height = 2 * Math.abs(v[0]); };
    return { write, object: camera, member: row.name };
  }
  if (placement === undefined) return null;
  if (row.object === 'node') return { write: visibleWrite(placement, entry.index), object: placement, member: `visible ${entry.index}` };
  if (authored === undefined) return null;
  // One glTF light can stand on several nodes; each node's light follows.
  const definition = authored.lights.findIndex((l) => l.source === entry.index);
  const lights: PropertyLight[] = [];
  for (const node of authored.nodes) {
    const light = node.light === definition ? placement.light(node.source) : undefined;
    if (light) lights.push(light as PropertyLight);
  }
  // The lights of one glTF light in one placement are written together, so the first stands for them.
  if (!lights.length) return null;
  const write = row.name === 'range' && authored.lights[definition].range === undefined ? unrangedWrite(lights, entry.rest[0]) : lightWrite(row.name, lights);
  return { write, object: lights[0], member: row.name };
}

/**
 * Writes the properties `model`'s clips animate to live objects, with every pose the world evaluates for `instance`
 * (a player's `instance`): a blend of two clips writes the blended value, stop() the file's. Two bindings of one
 * material share it: the last to change its value wins, and one that goes back to the file's value (stop(), remove())
 * leaves the material to another that still holds a value of its own. A switch is on from 0.5. Load time.
 * @example
 * const placement = addAuthoredModel(scene, content, 'lamp');
 * const player = players.add(await loadAnimModel(pack, 'lamp', 'lamp', []), null);
 * const entry = content.models.get('lamp')!;
 * const binding = bindProperties(players.world, player.instance, player.model,
 *   { materials: scene.materials, materialMap: entry.materials, authored: entry.authored, placement });
 * player.play('flicker');
 */
export function bindProperties(world: AnimWorld, instance: AnimInstance, model: AnimModel, targets: PropertyTargets): PropertyBinding {
  const properties = model.properties;
  if (!properties?.length) fail(`bindProperties: model '${model.name}' animates no property`);
  if (!instance.alive) fail(`bindProperties: the instance of model '${model.name}' was removed`);
  const bound: Bound[] = [];
  const holds: { list: Holder[]; holder: Holder }[] = [];
  const unbound: string[] = [];
  const first = properties[0].offset;
  // The weights the world last wrote, for the two halves of an emission.
  let weights: ArrayLike<number> = instance.pose.w;
  const scratch = [new Float32Array(1), new Float32Array(3)];
  for (const entry of properties) {
    const row = pointerProperty(entry.property)!;
    const size = pointerSize(row.type);
    const pair = entry.property === 'emissive' ? 'emissiveStrength' : entry.property === 'emissiveStrength' ? 'emissive' : null;
    const other = pair === null ? undefined : properties.find((p) => p.property === pair && p.index === entry.index);
    const held = scratch[entry.property === 'emissive' ? 0 : 1];
    const partner = (): ArrayLike<number> => {
      if (other === undefined) return entry.other!;
      for (let i = 0; i < held.length; i++) held[i] = Math.max(0, weights[other.offset + i]);
      return held;
    };
    const target = writerOf(entry, row, targets, partner);
    if (target === null) { unbound.push(`${entry.property} ${entry.index}`); continue; }
    const value = Float32Array.from({ length: size }, (_, i) => entry.rest[i]);
    const b: Bound = { entry, row, last: value.slice(), value, rest: Float32Array.from(value, (v) => clamp(v, row)), write: target.write, half: null };
    bound.push(b);
    const list = holdersOf(target.object, target.member), holder = { instance, bound: b };
    list.push(holder);
    holds.push({ list, holder });
  }
  // A change of either half of an emission writes it again: per entry, the other half's place in `bound` (−1 none).
  const halves = bound.map((b) => b.entry.property !== 'emissive' && b.entry.property !== 'emissiveStrength' ? -1
    : bound.findIndex((o) => o !== b && o.entry.index === b.entry.index && (o.entry.property === 'emissive' || o.entry.property === 'emissiveStrength')));
  for (let i = 0; i < bound.length; i++) if (halves[i] >= 0) bound[i].half = bound[halves[i]];
  const changed = new Uint8Array(bound.length);
  let alive = true;
  const apply = (): void => {
    changed.fill(0);
    for (let i = 0; i < bound.length; i++) {
      const b = bound[i];
      for (let k = 0; k < b.value.length; k++) {
        b.value[k] = clamp(weights[b.entry.offset + k], b.row);
        if (b.value[k] !== b.last[k]) changed[i] = 1;
      }
    }
    for (let i = 0; i < bound.length; i++) {
      const half = halves[i];
      if (changed[i] === 0 && (half < 0 || changed[half] === 0)) continue;
      const b = bound[i];
      b.last.set(b.value);
      b.write(b.value);
    }
    // After every write, so that both halves of an emission are settled.
    for (let i = 0; i < bound.length; i++) {
      const half = halves[i];
      if (changed[i] === 0 && (half < 0 || changed[half] === 0)) continue;
      if (atRest(bound[i])) handOver(holds[i].list, holds[i].holder);
    }
  };
  const rest = Float32Array.from(instance.skeleton.restW);
  const binding: PropertyBinding = {
    get alive() { return alive; },
    unbound,
    restore() {
      if (!alive) return;
      const now = weights;
      weights = rest;
      apply();
      weights = now;
    },
    remove() {
      if (!alive) return;
      try {
        binding.restore();
      } finally {
        alive = false;
        for (const { list, holder } of holds) list.splice(list.indexOf(holder), 1);
      }
    },
    setMorphWeights(next) {
      weights = next;
      apply();
    },
  };
  world.bindMorph(instance, binding, first);
  return binding;
}

/** The bindings of a scene's model instances to the scene's materials (src/engine-models.ts), kept here so that the
 * engine carries none of it. */
export function modelBindings() {
  const held = new Map<object, PropertyBinding>();
  return {
    /** Binds the instance when its model animates properties. */
    add(world: AnimWorld, player: { readonly instance: AnimInstance }, model: AnimModel, materials: object, materialMap: ArrayLike<number>): void {
      if (model.properties) held.set(player, bindProperties(world, player.instance, model, { materials, materialMap }));
    },
    /** The instance goes: the file's values come back to the materials it shares. */
    remove(player: object): void {
      held.get(player)?.remove();
      held.delete(player);
    },
    /** The scene goes, and its materials with it: nothing is restored. */
    clear(): void { held.clear(); },
  };
}

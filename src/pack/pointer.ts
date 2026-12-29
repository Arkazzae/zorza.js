// KHR_animation_pointer channels (ARCHITECTURE §8, Material animation; owner decision 23). A channel whose pointer is
// a property of pointer-properties.ts (a material factor, a light, a camera, a node's visibility) becomes a property
// channel (CLIP_PATH_PROPERTY). A channel whose pointer is the offset, rotation or scale of the KHR_texture_transform of a texture slot the pack
// keeps (base colour, normal, metallic-roughness as the ORM slot, emissive, the two KHR_materials_specular textures,
// transmission and thickness) becomes a material channel of its animation's clip (pack-format CLIP_PATH_TEXTURE_*). Any
// other pointer is left out with a warning naming the animation and the pointer; a malformed one is refused. The KHR_materials_clearcoat textures
// are among those left out: a clip target names a slot the renderer draws (TocTargetSlot), and the coat is not one yet.
// The slots such channels move are never baked into the UVs (texture-transform.ts bakeFor), so the packer reads them
// before it builds the materials.

import { CLIP_PATH_PROPERTY, CLIP_PATH_TEXTURE_OFFSET, CLIP_PATH_TEXTURE_ROTATION, CLIP_PATH_TEXTURE_SCALE } from '../asset/pack-format.ts';
import type { TocTargetSlot } from '../asset/pack-format.ts';
import { POINTER_PROPERTIES, type PointerObject, type PointerProperty } from '../core/pointer-properties.ts';
import { GlbError } from './glb.ts';
import type { Glb } from './glb.ts';

export const ANIMATION_POINTER_EXTENSION = 'KHR_animation_pointer';

interface ChannelSampler {
  /** 0 step, 1 linear, 2 cubicspline. */
  interpolation: number;
  /** Sampler input and output accessors. */
  input: number;
  output: number;
}

/** One texture transform channel as the file gives it, before its material is mapped to the model's list. */
export interface TextureChannel extends ChannelSampler {
  /** glTF material index. */
  material: number;
  slot: TocTargetSlot;
  /** CLIP_PATH_TEXTURE_OFFSET, _ROTATION or _SCALE. */
  path: number;
}

/** One property channel as the file gives it. */
export interface PropertyChannel extends ChannelSampler {
  property: PointerProperty;
  /** glTF index of the material, light, camera or node. */
  index: number;
  path: typeof CLIP_PATH_PROPERTY;
}

export type PointerChannel = TextureChannel | PropertyChannel;

/** JSON pointer of a texture slot inside a material, as KHR_animation_pointer writes it, and the renderer's slot. */
const SLOT_POINTERS: readonly [string, TocTargetSlot][] = [
  ['pbrMetallicRoughness/baseColorTexture', 'baseColor'],
  ['normalTexture', 'normal'],
  ['pbrMetallicRoughness/metallicRoughnessTexture', 'orm'],
  ['emissiveTexture', 'emissive'],
  ['extensions/KHR_materials_specular/specularTexture', 'specular'],
  ['extensions/KHR_materials_specular/specularColorTexture', 'specularColor'],
  ['extensions/KHR_materials_transmission/transmissionTexture', 'transmission'],
  ['extensions/KHR_materials_volume/thicknessTexture', 'thickness'],
];
const PROPERTIES: Record<string, number> = {
  offset: CLIP_PATH_TEXTURE_OFFSET, rotation: CLIP_PATH_TEXTURE_ROTATION, scale: CLIP_PATH_TEXTURE_SCALE,
};
const INTERPOLATIONS: Record<string, number> = { STEP: 0, LINEAR: 1, CUBICSPLINE: 2 };

/** The material, slot and path code a pointer names, or null when it is not a texture transform the pack keeps. */
export function parseTexturePointer(pointer: string): { material: number; slot: TocTargetSlot; path: number } | null {
  const m = /^\/materials\/(\d+)\/(.+)\/extensions\/KHR_texture_transform\/(offset|rotation|scale)$/.exec(pointer);
  if (m === null) return null;
  const slot = SLOT_POINTERS.find(([p]) => p === m[2]);
  return slot === undefined ? null : { material: Number(m[1]), slot: slot[1], path: PROPERTIES[m[3]] };
}

const ROOTS: readonly [PointerObject, RegExp][] = [
  ['material', /^\/materials\/([^/]*)\/(.+)$/],
  ['light', /^\/extensions\/KHR_lights_punctual\/lights\/([^/]*)\/(.+)$/],
  ['camera', /^\/cameras\/([^/]*)\/(.+)$/],
  ['node', /^\/nodes\/([^/]*)\/(.+)$/],
];

/** The property and index a pointer names, or null when it is none of pointer-properties.ts. */
export function parsePropertyPointer(pointer: string): { property: PointerProperty; index: number } | null {
  for (const [object, root] of ROOTS) {
    const m = root.exec(pointer);
    if (m === null) continue;
    const property = POINTER_PROPERTIES.find((p) => p.object === object && p.path === m[2]);
    return property === undefined || !/^(0|[1-9]\d*)$/.test(m[1]) ? null : { property, index: Number(m[1]) };
  }
  return null;
}

/** Refuses a pointer that cannot be read at all: not a JSON pointer, or an array index that is not one. */
function checkPointer(pointer: unknown, file: string, where: string, ci: number): asserts pointer is string {
  // Each message is written out whole: the production packer replaces a literal message with its code.
  if (typeof pointer !== 'string') throw new GlbError(`${file}: ${where} channel ${ci}: its KHR_animation_pointer pointer is not a string: ${String(pointer)}`);
  if (!pointer.startsWith('/') || pointer.slice(1).split('/').some((s) => s === '') || /~(?![01])/.test(pointer)) {
    throw new GlbError(`${file}: ${where} channel ${ci}: its KHR_animation_pointer pointer is not a JSON pointer: ${pointer}`);
  }
  for (const [, root] of ROOTS) {
    const m = root.exec(pointer);
    if (m !== null && !/^(0|[1-9]\d*)$/.test(m[1])) throw new GlbError(`${file}: ${where} channel ${ci}: its KHR_animation_pointer pointer has an array index that is not a whole number: ${pointer}`);
  }
}

/** Refuses a property pointer that names a missing object or one of another kind. */
function checkTarget(glb: Glb, property: PointerProperty, index: number, where: string, ci: number, pointer: string): void {
  const { json } = glb;
  const list: any[] = property.object === 'material' ? json.materials : property.object === 'camera' ? json.cameras
    : property.object === 'node' ? json.nodes : json.extensions?.KHR_lights_punctual?.lights;
  const object = list?.[index];
  if (typeof object !== 'object' || object === null) throw new GlbError(`${glb.file}: ${where} channel ${ci}: ${pointer} names missing ${property.object} ${index}`);
  const kind = property.name === 'fovY' ? object.type === 'perspective'
    : property.name === 'ymag' ? object.type === 'orthographic'
      : property.name === 'innerAngle' || property.name === 'outerAngle' ? object.type === 'spot'
        : property.name === 'range' ? object.type !== 'directional' : true;
  if (!kind) throw new GlbError(`${glb.file}: ${where} channel ${ci}: ${pointer}: ${property.object} ${index} is ${String(object.type)}, which has no such property`);
}

/**
 * Per animation (glTF index), the material channels of its pointer channels; every other pointer channel is named in a
 * warning and left out. Fails, naming the animation, on a malformed pointer, a pointer channel without a sampler, a
 * missing object or one of another kind, an unknown interpolation and a switch that is not stepped. Values are read and
 * checked when the clip is built (skin.ts buildClips).
 */
export function readPointerChannels(glb: Glb, warn: (m: string) => void): PointerChannel[][] {
  const animations: any[] = glb.json.animations ?? [];
  const materialCount = (glb.json.materials ?? []).length;
  return animations.map((anim, a): PointerChannel[] => {
    const name = typeof anim?.name === 'string' && anim.name ? anim.name : `animation${a}`;
    const where = `animations[${a}] ('${name}')`;
    const out: PointerChannel[] = [];
    // Pointers kept so far, in a set: an animation can hold one per material of the file.
    const kept = new Set<string>();
    if (!Array.isArray(anim?.channels) || !Array.isArray(anim.samplers)) return out;
    anim.channels.forEach((ch: any, ci: number) => {
      if (ch?.target?.path !== 'pointer') return;
      const pointer = ch.target.extensions?.[ANIMATION_POINTER_EXTENSION]?.pointer;
      checkPointer(pointer, glb.file, where, ci);
      const texture = parseTexturePointer(pointer);
      const found = texture === null ? parsePropertyPointer(pointer) : null;
      if (texture === null && found === null) {
        warn(`${glb.file}: ${where} animates ${pointer}, which the pack does not animate (texture transforms, material factors, lights, cameras and node visibility); left out`);
        return;
      }
      if (texture !== null && texture.material >= materialCount) throw new GlbError(`${glb.file}: ${where} channel ${ci}: ${pointer} names missing material ${texture.material}`);
      if (found !== null) checkTarget(glb, found.property, found.index, where, ci, pointer);
      const sampler = anim.samplers[ch.sampler];
      if (!Number.isInteger(ch.sampler) || typeof sampler !== 'object' || sampler === null) throw new GlbError(`${glb.file}: ${where} channel ${ci} refers to missing sampler ${ch.sampler}`);
      // Own keys only: an interpolation named after an inherited property ('valueOf') is unknown.
      const interpolation = Object.hasOwn(INTERPOLATIONS, sampler.interpolation ?? 'LINEAR') ? INTERPOLATIONS[sampler.interpolation ?? 'LINEAR'] : undefined;
      if (interpolation === undefined) throw new GlbError(`${glb.file}: ${where} sampler ${ch.sampler} has unknown interpolation ${sampler.interpolation}`);
      if (found?.property.type === 'boolean' && interpolation !== INTERPOLATIONS.STEP) {
        throw new GlbError(`${glb.file}: ${where} channel ${ci}: ${pointer} is a switch, whose sampler must be STEP`);
      }
      if (kept.has(pointer)) {
        warn(`${glb.file}: ${where} animates ${pointer} twice; kept the first`);
        return;
      }
      kept.add(pointer);
      const at = { interpolation, input: sampler.input, output: sampler.output };
      out.push(texture !== null ? { ...texture, ...at } : { ...found!, path: CLIP_PATH_PROPERTY, ...at });
    });
    return out;
  });
}

/** The slots each glTF material's transforms are animated on, over every animation of the file. */
export function animatedSlotsOf(channels: readonly PointerChannel[][]): Map<number, Set<TocTargetSlot>> {
  const out = new Map<number, Set<TocTargetSlot>>();
  for (const list of channels) {
    for (const c of list) {
      if (!('slot' in c)) continue;
      let slots = out.get(c.material);
      if (slots === undefined) out.set(c.material, slots = new Set());
      slots.add(c.slot);
    }
  }
  return out;
}

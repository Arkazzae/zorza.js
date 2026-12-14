// KHR_animation_pointer channels that move a texture transform (ARCHITECTURE §8, Material animation; owner decision
// 23). A channel whose pointer is the offset, rotation or scale of the KHR_texture_transform of a texture slot the pack
// keeps (base colour, normal, metallic-roughness as the ORM slot, emissive, the two KHR_materials_specular textures,
// transmission and thickness) becomes a material channel of its animation's clip (pack-format CLIP_PATH_TEXTURE_*); any
// other pointer is left out with a warning naming the animation and the pointer. The KHR_materials_clearcoat textures
// are among those left out: a clip target names a slot the renderer draws (TocTargetSlot), and the coat is not one yet. The slots such channels move are never baked into the UVs
// (texture-transform.ts bakeFor), so the packer reads them before it builds the materials.

import { CLIP_PATH_TEXTURE_OFFSET, CLIP_PATH_TEXTURE_ROTATION, CLIP_PATH_TEXTURE_SCALE } from '../asset/pack-format.ts';
import type { TocTargetSlot } from '../asset/pack-format.ts';
import { GlbError } from './glb.ts';
import type { Glb } from './glb.ts';

export const ANIMATION_POINTER_EXTENSION = 'KHR_animation_pointer';

/** One material channel as the file gives it, before its material is mapped to the model's list. */
export interface PointerChannel {
  /** glTF material index. */
  material: number;
  slot: TocTargetSlot;
  /** CLIP_PATH_TEXTURE_OFFSET, _ROTATION or _SCALE. */
  path: number;
  /** 0 step, 1 linear, 2 cubicspline. */
  interpolation: number;
  /** Sampler input and output accessors. */
  input: number;
  output: number;
}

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

/**
 * Per animation (glTF index), the material channels of its pointer channels; every other pointer channel is named in a
 * warning and left out. Fails, naming the animation, on a pointer channel without a sampler, a material out of range or
 * an unknown interpolation. Values are read and checked when the clip is built (skin.ts buildClips).
 */
export function readPointerChannels(glb: Glb, warn: (m: string) => void): PointerChannel[][] {
  const animations: any[] = glb.json.animations ?? [];
  const materialCount = (glb.json.materials ?? []).length;
  return animations.map((anim, a): PointerChannel[] => {
    const name = typeof anim?.name === 'string' && anim.name ? anim.name : `animation${a}`;
    const where = `animations[${a}] ('${name}')`;
    const out: PointerChannel[] = [];
    // Channels kept so far, by material, slot and path, in a set: an animation can hold one per material of the file.
    const kept = new Set<string>();
    if (!Array.isArray(anim?.channels) || !Array.isArray(anim.samplers)) return out;
    anim.channels.forEach((ch: any, ci: number) => {
      if (ch?.target?.path !== 'pointer') return;
      const pointer = ch.target.extensions?.[ANIMATION_POINTER_EXTENSION]?.pointer;
      if (typeof pointer !== 'string') {
        warn(`${glb.file}: ${where} channel ${ci} has path 'pointer' without a ${ANIMATION_POINTER_EXTENSION} pointer; left out`);
        return;
      }
      const target = parseTexturePointer(pointer);
      if (target === null) {
        warn(`${glb.file}: ${where} animates ${pointer}, which the pack does not animate (only the texture transforms of its texture slots); left out`);
        return;
      }
      if (target.material >= materialCount) throw new GlbError(`${glb.file}: ${where} channel ${ci}: ${pointer} names missing material ${target.material}`);
      const sampler = anim.samplers[ch.sampler];
      if (!Number.isInteger(ch.sampler) || typeof sampler !== 'object' || sampler === null) throw new GlbError(`${glb.file}: ${where} channel ${ci} refers to missing sampler ${ch.sampler}`);
      // Own keys only: an interpolation named after an inherited property ('valueOf') is unknown.
      const interpolation = Object.hasOwn(INTERPOLATIONS, sampler.interpolation ?? 'LINEAR') ? INTERPOLATIONS[sampler.interpolation ?? 'LINEAR'] : undefined;
      if (interpolation === undefined) throw new GlbError(`${glb.file}: ${where} sampler ${ch.sampler} has unknown interpolation ${sampler.interpolation}`);
      if (kept.has(`${target.material} ${target.slot} ${target.path}`)) {
        warn(`${glb.file}: ${where} animates ${pointer} twice; kept the first`);
        return;
      }
      kept.add(`${target.material} ${target.slot} ${target.path}`);
      out.push({ ...target, interpolation, input: sampler.input, output: sampler.output });
    });
    return out;
  });
}

/** The slots each glTF material's transforms are animated on, over every animation of the file. */
export function animatedSlotsOf(channels: readonly PointerChannel[][]): Map<number, Set<TocTargetSlot>> {
  const out = new Map<number, Set<TocTargetSlot>>();
  for (const list of channels) {
    for (const c of list) {
      let slots = out.get(c.material);
      if (slots === undefined) out.set(c.material, slots = new Set());
      slots.add(c.slot);
    }
  }
  return out;
}

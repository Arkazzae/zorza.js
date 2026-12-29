// Scene content as createScene reads it: the defaults of its descriptions, and the checks of view targets (the end of
// this file), which are part of that reading and load with it.

import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import type {
  ColorSpace, MaterialDesc, MaterialGlass, MaterialSpecular, SceneContent, StaticInstanceDesc, TextureDesc,
} from '../scene-contract/content-types.ts';
import { checkVisibilityBits, DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import type { DynamicSet } from './dynamic-draws.ts';

type MaterialDefaults = 'name' | 'roughness' | 'metallic' | 'alpha'
  | 'normalScale' | 'occlusionStrength' | 'alphaMode' | 'alphaCutoff' | 'doubleSided';

/** A colour as the renderer reads it: three linear numbers, into which resolveMaterial turns a string. */
type Linear = ArrayLike<number>;

/** A material with its defaults filled in and its colours as numbers. */
export type ResolvedMaterial = Omit<MaterialDesc, 'color' | 'emissive' | 'specular' | 'glass'> & Required<Pick<MaterialDesc, MaterialDefaults>> & {
  readonly color: Linear;
  readonly emissive: Linear;
  readonly specular?: Omit<MaterialSpecular, 'color'> & { readonly color?: Linear };
  readonly glass?: Omit<MaterialGlass, 'attenuationColor'> & { readonly attenuationColor?: Linear };
};
export type ResolvedStatic = StaticInstanceDesc & Required<Pick<StaticInstanceDesc, 'position' | 'rotation' | 'scale'>>;
export type ResolvedTexture = TextureDesc & { readonly name: string; readonly colorSpace: ColorSpace };

export interface ResolvedContent extends SceneContent {
  readonly materials: readonly ResolvedMaterial[];
  readonly statics: readonly ResolvedStatic[];
  readonly textures: readonly ResolvedTexture[];
  readonly lights: NonNullable<SceneContent['lights']>;
}

const WHITE = [1, 1, 1] as const;
const ZERO = [0, 0, 0] as const;
const NO_ROTATION = [0, 0, 0, 1] as const;
export const DEFAULT_MATERIALS: readonly MaterialDesc[] = [{}];

/** Default background of the scene target (linear, scene-referred; Scene.clearColor), and the default fog colour. */
export const DEFAULT_CLEAR_COLOR: readonly number[] = [0.012, 0.010, 0.009];

/**
 * A material colour as numbers: a string is sRGB '#rrggbb' or '#rgb' and becomes three linear numbers; anything else
 * fails, naming the material and the field. Numbers pass as they are, for validateMaterial to check.
 */
function colourOf(value: string | Linear | undefined, field: string, name: string, index: number): Linear | undefined {
  if (typeof value !== 'string') return value;
  const out = [0, 0, 0];
  if (!hexToLinear(out, value)) fail(`material ${index} (${name}): ${field} is '${value}', not a colour: '#rrggbb' or '#rgb', or three linear numbers`);
  return out;
}

export function resolveMaterial(material: MaterialDesc, index: number): ResolvedMaterial {
  const {
    name = `material${index}`, color, emissive, roughness = 1, alpha = 1,
    metallic = 0, normalScale = 1, occlusionStrength = 1, alphaMode = 'opaque',
    alphaCutoff = 0.5, doubleSided = false, specular, glass,
  } = material;
  return {
    ...material, name, roughness, alpha, metallic, normalScale, occlusionStrength, alphaMode, alphaCutoff, doubleSided,
    color: colourOf(color, 'color', name, index) ?? WHITE,
    emissive: colourOf(emissive, 'emissive', name, index) ?? ZERO,
    // An object is copied with its colour as numbers; anything else stays for validateMaterial to refuse.
    specular: specular != null && typeof specular === 'object'
      ? { ...specular, color: colourOf(specular.color, 'specular.color', name, index) } : specular,
    glass: glass != null && typeof glass === 'object'
      ? { ...glass, attenuationColor: colourOf(glass.attenuationColor, 'glass.attenuationColor', name, index) } : glass,
  };
}

export function resolveTexture(texture: TextureDesc, index: number): ResolvedTexture {
  const { usage } = texture;
  const linear = usage === 'normal' || usage === 'orm' || usage === 'transmission' || usage === 'thickness';
  const { name = `texture${index}`, colorSpace = linear ? 'linear' : 'srgb' } = texture;
  return { ...texture, name, colorSpace };
}

function resolveStatic(placement: StaticInstanceDesc): ResolvedStatic {
  if (placement.position !== undefined && placement.rotation !== undefined && placement.scale !== undefined) {
    return placement as ResolvedStatic;
  }
  const { position = ZERO, rotation = NO_ROTATION, scale = 1 } = placement;
  return { ...placement, position, rotation, scale };
}

/**
 * The checks of each static both renderers make before planning or uploading anything: its mesh exists, a lightmap
 * placement does not meet vertex colours (they share uv.zw, ARCHITECTURE §5), and morph weights go to a mesh with
 * morph targets. Fails naming the static.
 */
export function checkStatics(content: ResolvedContent): void {
  for (const [i, s] of content.statics.entries()) {
    if (!(s.mesh >= 0 && s.mesh < content.meshes.length)) fail(`static ${i}: mesh ${s.mesh} out of range`);
    const mesh = content.meshes[s.mesh];
    if (s.lightmap && mesh.vertexColors === true) {
      fail(`static ${i}: mesh ${s.mesh} (${mesh.name}) has vertex colours in uv.zw, where a lightmap UV would be, so it cannot take a lightmap`);
    }
    if (s.morphWeights !== undefined && mesh.morph === undefined) fail(`static ${i}: morph weights given for mesh ${s.mesh}, which has no morph targets`);
  }
}

/** Resolves the build-time defaults without modifying descriptions supplied by the caller. */
export function resolveContent(content: SceneContent): ResolvedContent {
  const { materials = DEFAULT_MATERIALS, statics = [], textures = [], lights = [] } = content;
  return {
    meshes: content.meshes, lightmaps: content.lightmaps, lights,
    materials: materials.map(resolveMaterial), statics: statics.map(resolveStatic), textures: textures.map(resolveTexture),
  };
}

// What a scene build records for camera views (src/scene/views.ts) on either backend: the statics' visibility bits
// checked, its view targets (TextureDesc.target) found, and which materials sample each target, with the union of the
// visibility bits of the statics that draw with them, which a view list is planned against (views-webgpu.ts,
// gl/views-gl.ts). In an editable scene an edit keeps what it records here true (view-edits.ts).

/** A scene takes at most this many view targets: a material's targets are one bit each of a 32-bit word. */
export const MAX_VIEW_TARGETS = 32;

/** The content indices of the view targets (TextureDesc.target) of `content`, in order. */
export function viewTargetIndices(content: ResolvedContent): number[] {
  return content.textures.flatMap((t, i) => (t.target !== undefined ? [i] : []));
}

/** Checks the statics' visibility bits and the view targets of `content`; returns the targets' content indices in order. */
export function checkViewContent(content: ResolvedContent): number[] {
  const indices = viewTargetIndices(content);
  for (const [i, s] of content.statics.entries()) {
    if (s.visibility === undefined) continue;
    checkVisibilityBits(s.visibility, `static ${i}`);
  }
  if (indices.length > 0) {
    if (indices.length > MAX_VIEW_TARGETS) fail(`textures: a scene takes at most ${MAX_VIEW_TARGETS} view targets, not ${indices.length}`);
  }
  return indices;
}

/**
 * The textures of `m` that can be a view target: its colour slots (base, emissive, the sheen colour map) and its hook's
 * textures. A data slot refuses a target when the scene is built, as the sampled formats differ.
 */
export function targetSlots(m: MaterialDesc): (number | undefined)[] {
  return [m.colorTexture, m.emissiveTexture, m.sheen?.colorTexture, ...Object.values(m.hookTextures ?? {})];
}

/**
 * Which materials sample each view target (bit t of a material's word: target t in content order, read in one of
 * targetSlots), set on the dynamic set so instances drawing with them note their bits; returns, per target,
 * the union of the visibility bits of the statics with a submesh drawn by a material sampling it. Call after the
 * statics are spawned (their bits come from here, not from the set). Empty for a scene without view targets.
 */
export function noteViewTargets(content: ResolvedContent, targetIndices: readonly number[], dynamic: DynamicSet): Uint32Array {
  const targets = targetIndices.length;
  const staticBits = new Uint32Array(targets);
  if (targets === 0) return staticBits;
  const ordinal = new Map(targetIndices.map((index, t) => [index, t]));
  const targetMaterials = Uint32Array.from(content.materials, (m) => {
    let bits = 0;
    for (const index of targetSlots(m)) {
      const t = index === undefined ? undefined : ordinal.get(index);
      if (t !== undefined) bits |= 1 << t;
    }
    return bits >>> 0;
  });
  dynamic.targetMaterials = targetMaterials;
  dynamic.targetBits = new Uint32Array(targets);
  for (const s of content.statics) {
    const subs = content.meshes[s.mesh].submeshes;
    let sampled = 0;
    for (let k = 0; k < subs.length; k++) sampled |= targetMaterials[s.materials?.[k] ?? subs[k].material] ?? 0;
    const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
    for (let t = 0; t < targets; t++) if ((sampled & (1 << t)) !== 0) staticBits[t] = (staticBits[t] | bits) >>> 0;
  }
  return staticBits;
}

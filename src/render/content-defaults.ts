import { fail } from '../core/assert.ts';
import type { ColorSpace, MaterialDesc, SceneContent, StaticInstanceDesc, TextureDesc } from '../scene-contract/content-types.ts';

type MaterialDefaults = 'name' | 'baseColorFactor' | 'emissiveFactor' | 'roughnessFactor' | 'metallicFactor'
  | 'normalScale' | 'occlusionStrength' | 'alphaMode' | 'alphaCutoff' | 'doubleSided';

export type ResolvedMaterial = MaterialDesc & Required<Pick<MaterialDesc, MaterialDefaults>>;
export type ResolvedStatic = StaticInstanceDesc & Required<Pick<StaticInstanceDesc, 'position' | 'rotation' | 'scale'>>;
export type ResolvedTexture = TextureDesc & { readonly name: string; readonly colorSpace: ColorSpace };

export interface ResolvedContent extends SceneContent {
  readonly materials: readonly ResolvedMaterial[];
  readonly statics: readonly ResolvedStatic[];
  readonly textures: readonly ResolvedTexture[];
  readonly lights: NonNullable<SceneContent['lights']>;
}

const WHITE = [1, 1, 1, 1] as const;
const ZERO = [0, 0, 0] as const;
const NO_ROTATION = [0, 0, 0, 1] as const;
export const DEFAULT_MATERIALS: readonly MaterialDesc[] = [{}];

/** Default background of the scene target (linear, scene-referred; Scene.clearColor), and the default fog colour. */
export const DEFAULT_CLEAR_COLOR: readonly number[] = [0.012, 0.010, 0.009];

export function resolveMaterial(material: MaterialDesc, index: number): ResolvedMaterial {
  const {
    name = `material${index}`, baseColorFactor = WHITE, emissiveFactor = ZERO, roughnessFactor = 1,
    metallicFactor = 0, normalScale = 1, occlusionStrength = 1, alphaMode = 'opaque',
    alphaCutoff = 0.5, doubleSided = false,
  } = material;
  return { ...material, name, baseColorFactor, emissiveFactor, roughnessFactor, metallicFactor, normalScale, occlusionStrength, alphaMode, alphaCutoff, doubleSided };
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

// Quality tiers select a plain record of knobs. Code reads knobs, never tier
// names. Shadow, bloom, depth-of-field and resolution knobs are consumed by
// later passes; they are fixed here so tiers stay one table.

import { fail } from '../core/assert.ts';

export type Tier = 'low' | 'medium' | 'high' | 'ultra';

export interface QualityKnobs {
  /** Main pass MSAA sample count (1 or 4). */
  readonly msaa: 1 | 4;
  /**
   * Side in texels of one shadow atlas page, the size of a shadow view at
   * ShadowDesc.resolution 1 (0 = no shadow maps). Spot lights and cascades
   * default to 1, point-light cube faces to 1/2.
   */
  readonly shadowMapSize: number;
  /** Shadowed spot and point lights per scene (views are assigned at scene build, in light order). */
  readonly shadowCasters: number;
  /** Most cascades of the shadowed directional light (0 = no directional shadows). */
  readonly shadowCascades: number;
  /** Bloom down/up-sample chain length (0 = off). */
  readonly bloomMips: number;
  /** Bloom chain start: canvas / bloomDivisor (2 = half, 4 = quarter resolution). */
  readonly bloomDivisor: number;
  readonly depthOfField: boolean;
  /** Largest depth-of-field gather sample count per half-resolution pixel (the gather uses fewer for small blur). */
  readonly dofSamples: number;
  /** Dynamic internal resolution bounds as fractions of the canvas. */
  readonly minRenderScale: number;
  readonly maxRenderScale: number;
  /** Largest texture side uploaded; bigger textures drop top mips. */
  readonly textureMaxSize: number;
  /** Default base face size of a custom environment's specular mip chain. */
  readonly environmentSize: number;
  /** Sampler anisotropy for material textures. */
  readonly anisotropy: number;
  /** Cap on devicePixelRatio for the backing store. */
  readonly maxDpr: number;
  /**
   * How what is behind a refracting item is read (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass; owner decision 14):
   * 'exact' splits the main pass on the frames that need it and reads part A's colour (opaqueColor);
   * 'previous' keeps one main pass and draws glass as a blended stand-in.
   * 'exact' on every tier until the measurement in §20, Open, says otherwise.
   */
  readonly opaqueColor: 'exact' | 'previous';
}

export const TIERS: Readonly<Record<Tier, QualityKnobs>> = {
  low: { msaa: 1, shadowMapSize: 0, shadowCasters: 0, shadowCascades: 0, bloomMips: 4, bloomDivisor: 4, depthOfField: false, dofSamples: 0, minRenderScale: 0.6, maxRenderScale: 0.85, textureMaxSize: 1024, environmentSize: 64, anisotropy: 1, maxDpr: 1, opaqueColor: 'exact' },
  medium: { msaa: 4, shadowMapSize: 512, shadowCasters: 2, shadowCascades: 2, bloomMips: 5, bloomDivisor: 2, depthOfField: false, dofSamples: 0, minRenderScale: 0.7, maxRenderScale: 1, textureMaxSize: 2048, environmentSize: 128, anisotropy: 4, maxDpr: 1.5, opaqueColor: 'exact' },
  high: { msaa: 4, shadowMapSize: 1024, shadowCasters: 4, shadowCascades: 4, bloomMips: 6, bloomDivisor: 2, depthOfField: true, dofSamples: 32, minRenderScale: 0.75, maxRenderScale: 1, textureMaxSize: 2048, environmentSize: 256, anisotropy: 8, maxDpr: 2, opaqueColor: 'exact' },
  ultra: { msaa: 4, shadowMapSize: 2048, shadowCasters: 4, shadowCascades: 4, bloomMips: 6, bloomDivisor: 2, depthOfField: true, dofSamples: 64, minRenderScale: 0.85, maxRenderScale: 1, textureMaxSize: 4096, environmentSize: 256, anisotropy: 16, maxDpr: 2, opaqueColor: 'exact' },
};

export function knobsFor(tier: string | undefined): QualityKnobs {
  if (tier === undefined) return TIERS.high;
  if (typeof tier !== 'string' || !Object.hasOwn(TIERS, tier)) fail('createEngine: expected tier low, medium, high or ultra');
  return TIERS[tier as Tier];
}

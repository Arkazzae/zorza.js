import { fail } from '../core/assert.ts';
import type { ScreenHookDesc } from './screen-hooks.ts';

/** @experimental World units, Y up. Supply the bed and banks as opaque scene geometry, leaving the surface open. */
export interface WaterScreenOptions {
  /** Minimum x, minimum z, maximum x and maximum z of the water surface. */
  readonly bounds: readonly [number, number, number, number];
  readonly height?: number;
  /**
   * Farthest a reflected ray looks for a surface, in world units, default 24. It sets neither the steps nor the hit
   * test, so surfaces within it reflect the same at any value.
   */
  readonly reach?: number;
  /**
   * Absorption coefficients per world unit, in RGB order. A path through the water longer than ln 1024 over the
   * smallest of them lets less than 1/1024 of the bed's light through and counts as that long.
   */
  readonly absorption?: readonly [number, number, number];
  /** Linear reflected radiance for rays leaving the screen. */
  readonly sky?: readonly [number, number, number];
  /** Vertical water depth over which the contact band fades. Set to zero to disable. */
  readonly foam?: number;
  /** Amplitude of wave slopes. Zero gives a flat surface. */
  readonly slope?: number;
  /** Screen-space refraction strength in [0, 1]. */
  readonly refraction?: number;
  /** Normal-incidence reflectance in [0, 1]. Defaults to the air/water interface. */
  readonly reflectance?: number;
}

/** @experimental Spread into createScene's options. The hook occupies the scene's single HDR grade slot. */
export async function createWaterScreen(options: WaterScreenOptions): Promise<{
  screen: ScreenHookDesc;
  screenParams: Readonly<Record<string, readonly number[]>>;
}> {
  const { bounds, height = 0, reach = 24, absorption = [0.58, 0.16, 0.09], sky = [0.32, 0.51, 0.74],
    foam = 0.12, slope = 0.035, refraction = 0.65, reflectance = 0.0204 } = options;
  const finite = (n: number) => Number.isFinite(n) && Number.isFinite(Math.fround(n));
  if (bounds?.length !== 4 || !bounds.every(finite) || !(bounds[0] < bounds[2] && bounds[1] < bounds[3])) {
    fail('water: expected ordered finite bounds [minX, minZ, maxX, maxZ]');
  }
  const rgb = (values: readonly number[]) => values?.length === 3 && values.every(v => finite(v) && v >= 0);
  if (!rgb(absorption) || !rgb(sky) || ![height, reach, foam, slope, refraction, reflectance].every(finite)
    || !(Math.fround(reach) > 0) || foam < 0 || slope < 0 || refraction < 0 || refraction > 1 || reflectance < 0 || reflectance > 1) {
    fail('water: expected finite height, positive reach, nonnegative optical values and unit refraction and reflectance');
  }
  const { default: water } = await import('../../shaders/water.wgsl.ts');
  return {
    screen: { name: 'zorzaWater', depth: true, wgsl: water,
      params: { shore: 'vec4f', waterPlane: 'vec4f', extinction: 'vec4f', environment: 'vec4f' } },
    screenParams: { shore: [...bounds], waterPlane: [height, reach, refraction, reflectance],
      extinction: [...absorption, foam], environment: [...sky, slope] },
  };
}

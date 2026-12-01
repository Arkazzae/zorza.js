// `scene=daylight`: the city of `scene=sun` on a bright day, lit by its sun and a hemisphere ambient light
// (ARCHITECTURE §23, decision 1: Scene.ambient, three.js's HemisphereLight): a blue sky above, a warm brown ground
// below, no fill lights and no environment (envIntensity 0). The case a ported game raised: with the dark studio
// environment as the only ambient light, it lit its outdoor scene with two extra directional lights.

import type { Scene } from '../../src/engine.ts';
import { srgb, type DemoScene } from './content.ts';
import { buildSunScene } from './scene-sun.ts';

/** Linear RGB of the sky and the ground (sRGB picks converted, as a port from three.js's hex colours would be). */
export const DAYLIGHT_SKY = srgb(175, 200, 235).slice(0, 3);
export const DAYLIGHT_GROUND = srgb(130, 115, 95).slice(0, 3);
/** Irradiance at the pole, in a directional light's units (the sun is 3.2). */
export const DAYLIGHT_INTENSITY = 2;

export async function buildDaylightScene(): Promise<DemoScene> {
  const sun = await buildSunScene();
  return {
    ...sun,
    options: { ...sun.options, ambient: { sky: DAYLIGHT_SKY, ground: DAYLIGHT_GROUND, intensity: DAYLIGHT_INTENSITY } },
    envIntensity: 0,
    exposure: 0.8,
    setup(scene: Scene) {
      sun.setup(scene);
      scene.envIntensity = 0;
      scene.exposure = 0.8;
      // A sky-blue background where no building covers it (linear, exposed and tone-mapped like the scene).
      scene.clearColor.set(srgb(140, 185, 240).slice(0, 3).map((c) => c * 1.6));
    },
  };
}

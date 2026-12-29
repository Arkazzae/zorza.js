// The names createEngine and createScene take. createApp3D copies these keys from each options object, and the
// development copy refuses any other name. `satisfies` keeps every list equal to its type's keys, so an option that is
// added cannot be left behind: the type check fails here.

import type { EngineOptions, SceneOptions } from './engine.ts';

export const ENGINE_KEYS = {
  backend: 1, tier: 1, knobs: 1, msaa: 1, fixedDt: 1, timestamps: 1, transparent: 1, onError: 1, gpu: 1,
} satisfies Record<keyof EngineOptions, 1>;
export const GPU_KEYS = { powerPreference: 1, disableFeatures: 1 } satisfies Record<keyof NonNullable<EngineOptions['gpu']>, 1>;
export const SCENE_KEYS = {
  volumes: 1, reserveVolumes: 1, particles: 1, irradianceGrid: 1, hooks: 1, hookShared: 1, shaders: 1, screen: 1, screenParams: 1,
  instanceFields: 1, editable: 1, dynamicCapacity: 1, maxInstances: 1, jointCapacity: 1, maxLights: 1, shadowCasters: 1, mergeStatics: 1,
  cutoff: 1, clusterVisibility: 1, chunkSize: 1, keepMergedSources: 1, lightCulling: 1, fog: 1, ambient: 1, environment: 1, stretch: 1,
  lines: 1, lineHooks: 1, pickUv: 1, groups: 1, materialPairs: 1,
} satisfies Record<keyof SceneOptions, 1>;

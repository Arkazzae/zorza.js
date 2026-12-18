// zorzajs/materials (experimental in 0.7.2): ready-made looks as portable shader hooks, matcap, toon and rim, for
// both renderers. A scene registers what a preset returns (SceneOptions.hooks) and its materials name it
// (MaterialDesc.hook). Nothing the engine loads at start imports this entry.

export { matcap, rim, toon } from './presets.ts';
export type { MatcapOptions, RimOptions, ToonOptions } from './presets.ts';
export { localReflection, planarReflection, reflectCamera, reflectionProjection } from './reflection.ts';
export type { ReflectionPose } from './reflection.ts';
export { contactLighting, wetSurface } from './interior.ts';

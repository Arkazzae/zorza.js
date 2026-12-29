// The names a portable hook may not declare at module scope (hooks.ts checkHookDesc): those the engine's WGSL declares
// (hooks.ts engineModuleNames of forwardModuleWgsl(0) and shadowDepthWgsl). Written out here for both backends, so the
// WebGL 2 renderer, which loads no WGSL, accepts the same hooks WebGPU accepts; test/render/gl-hooks.test.ts holds the
// list equal to what the WGSL declares.

export const HOOK_ENGINE_NAMES: readonly string[] = [
  'DIELECTRIC_F0', 'D_GGXFiltered', 'DepthOut', 'EnvironmentScatter', 'FOOTPRINT_KERNEL', 'FOOTPRINT_MAX',
  'FOOTPRINT_REACH', 'Fetched', 'Frame', 'INSTANCE_FLAG_ATLAS_SHIFT', 'INSTANCE_FLAG_LIGHTMAP', 'Instance',
  'LIGHT_DIRECTIONAL', 'LIGHT_LAYERS', 'LIGHT_POINT', 'LIGHT_SPOT', 'Light', 'MAP_BASE', 'MAP_EMISSIVE',
  'MAP_NORMAL', 'MAP_ORM', 'MIN_ROUGHNESS', 'MaterialParams', 'PI', 'ShadowView', 'SkinRows', 'SkinnedIn',
  'StaticIn', 'Surface', 'TONEMAP_NONE', 'TONEMAP_PBR_NEUTRAL', 'V_SmithGGXCorrelated', 'VsOut', 'ambientCube', 'b',
  'baseColorTex', 'baseTex', 'brdf', 'brdfTerms', 'cascadeShadow', 'clusterGrid', 'clusterLights', 'cubeFaceOf',
  'customEnvironment', 'den', 'depthVertex', 'direct', 'drawOrder', 'emissiveTex', 'emissiveTexel',
  'energyCompensation', 'envBRDFApprox', 'envBrdf', 'envCube', 'envSampler', 'environmentScatter', 'eyeDepth', 'f',
  'fetchInstance', 'finishVertex', 'footprintKernel', 'footprintRoughness', 'fragDepth', 'frame', 'fs_blend', 'fs_depth_mask',
  'fs_mask', 'fs_opaque', 'halfVector', 'i', 'indirect', 'indirectDiffuse', 'instances', 'jointRow', 'joints',
  'layerIntensity', 'lightIndex', 'lightRange', 'lightmaps', 'lights', 'lm', 'localShadow', 'materialSampler',
  'materials', 'n', 'next', 'ng', 'normalTex', 'num', 'o', 'octDecode', 'offsetLookup', 'orm', 'ormTex',
  'prefiltered', 'probes', 'quatRotate', 'radiance', 'result', 's', 'sampleSurface', 'schlickWeight',
  'shadeSurface', 'shadowAtlas', 'shadowPair', 'shadowPcf', 'shadowSampler', 'shadowTap', 'shadowView', 'skinRows',
  'specularAlbedo', 'specularFootprint', 'spot', 'start', 't', 'tn', 'transforms', 'view', 'viewDirection',
  'vs_depth_skinned', 'vs_depth_static', 'vs_skinned', 'vs_static',
];

/**
 * The names the engine's optional parts declare beside a hook's own text, which a portable hook may not declare either
 * (hooks.ts checkHookDesc): fog, sRGB output, a cutoff's fade, fog volumes, irradiance grids, area lights, temporal
 * antialiasing, decals, reflection probes, the upscaler and the screen-space effects. Refused whether the scene has the
 * part or not, so a hook that loads keeps loading when one is added.
 */
export const HOOK_PART_NAMES: readonly string[] = [
  'DECALS', 'LampPoly', 'PANEL', 'ScreenOut', 'TM_ACES', 'TM_AGX', 'TM_LINEAR', 'VOLUME_DIVISOR', 'VelocityOut',
  'VelocityView', 'acesFitted', 'agx', 'applyFog', 'bindPosition', 'cutGone', 'decalApply', 'decalBytes', 'decalData',
  'decalMaps', 'displaySurface', 'fogFactor', 'fs_mask_color', 'fs_opaque_color', 'fs_velocity', 'gridOffset',
  'lampArea', 'lampCandela', 'lampClip', 'lampCoatLight', 'lampCoatN', 'lampCoatR', 'lampData', 'lampDielectric',
  'lampEdge', 'lampF90', 'lampForm', 'lampFrame', 'lampIsArea', 'lampLocal', 'lampPicture', 'lampProfile',
  'lampSpecular', 'linearToSrgb', 'materialSample', 'morphBlocks', 'morphChanged', 'morphDeltas', 'morphPosition',
  'orderedDither', 'pbrNeutral', 'pixelOf', 'prev', 'prevJointRow', 'prevSlot', 'ratioAt', 'ratiosNow', 'ratiosWas',
  'roomData', 'roomPoint', 'roomProbes', 'roomRadiance', 'roomSample', 'roomTexels', 'sceneToDisplay',
  'screenAmbientOut', 'screenNormalCode', 'screenPack2', 'screenSpecularOut', 'screenSurfaceOut', 'shadowHook',
  'skinnedPair', 'toneMap', 'v_hookUser', 'velView', 'velocityVertex', 'volumeCoverage', 'volumeFade', 'volumeFront',
  'volumeInterval', 'volumeSegment', 'vs_velocity_skinned', 'vs_velocity_skinned_hook', 'vs_velocity_skinned_morph',
  'vs_velocity_skinned_morph_stretch', 'vs_velocity_skinned_stretch', 'vs_velocity_static', 'vs_velocity_static_hook',
  'vs_velocity_static_morph', 'vs_velocity_static_morph_stretch', 'vs_velocity_static_stretch',
];

/**
 * The names a line hook may not declare at module scope (line-hooks.ts checkLineHook): those the WGSL line module
 * (shaders/lines.wgsl.ts) declares, engineModuleNames of it, written out for the same reason; test/render/line-hooks.test.ts
 * holds the list equal to it.
 */
export const LINE_HOOK_ENGINE_NAMES: readonly string[] = [
  'DISPLAY_COLOR', 'FOG', 'Frame', 'LineSet', 'NOWHERE', 'ROUND', 'TM_ACES', 'TM_AGX', 'TM_LINEAR', 'VsOut', 'acesFitted',
  'agx', 'applyFog', 'band', 'c', 'c0', 'c1', 'clip', 'cover', 'displaySurface', 'eyeDepth', 'fogFactor', 'fragDepth', 'frame',
  'fs_line', 'halfSize', 'lineSet', 'linearToSrgb', 'out', 'p', 'p0', 'p1', 'pbrNeutral', 'pixelsToClip', 'quadCorner',
  'rgb', 'sceneToDisplay', 'toneMap', 'viewDirection', 'visible', 'vs_point', 'vs_segment',
];

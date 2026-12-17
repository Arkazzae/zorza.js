// The reference models of the quality suite: Khronos glTF Sample Assets at one
// pinned commit, each chosen because it isolates a feature. Pure data, read by
// bench/fetch-models.sh (what to download) and by suite.ts (what to run).
//
// Only the binary variant (glTF-Binary/<name>.glb) is used: tools/pack.ts reads
// GLB and nothing else, and all three engines must get the same file. A model
// that exists only as .gltf would be rejected for its container, which says
// nothing about the feature it tests, so such a model is in the list only with
// `container: 'gltf'`: fetch-models.sh then downloads the .gltf and its files
// and assembles a GLB from them byte for byte (glb-from-gltf.ts), and all three
// engines get that GLB.

import type { CopiesSpec, FogSpec } from './fit.ts';
import type { LightingCase } from './lighting.ts';

export const ASSETS_REPO = 'https://github.com/KhronosGroup/glTF-Sample-Assets';
/** The commit every file is fetched at; change it here and run bench/fetch-models.sh again. */
export const ASSETS_COMMIT = 'e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea';

export type Feature =
  | 'metallic-roughness' | 'normal maps' | 'texture coordinates and samplers' | 'alpha modes' | 'emissive strength'
  | 'unlit' | 'texture transform' | 'vertex colours' | 'clearcoat' | 'transmission' | 'volume' | 'ior' | 'specular' | 'dispersion'
  | 'scale and orientation' | 'node animation' | 'skinning' | 'morph targets' | 'multiple UV sets' | 'instancing'
  | 'required extensions' | 'fog' | 'ambient and IBL';

export interface ModelSpec {
  /**
   * The case's name in the report, the shots and the pack. Without `model` also the folder and file
   * name in the repository: Models/<name>/glTF-Binary/<name>.glb.
   */
  readonly name: string;
  /**
   * A case that draws another listed model's file under other conditions (copies, fog): that model's
   * name. fetch-models.sh fetches it once, for the model's own entry.
   */
  readonly model?: string;
  /** The model drawn several times at depth (fit.ts copyOffsets); only a model without animation. */
  readonly copies?: CopiesSpec;
  /** Fog over the scene (fit.ts FogSpec): the colour is linear, scene-referred. Never on a calibration model. */
  readonly fog?: FogSpec;
  /** Procedural lighting control for the shared sphere grid. */
  readonly lighting?: LightingCase;
  /** The feature it tests; the report's summary groups by it. */
  readonly feature: Feature;
  /** Why it is in the set. */
  readonly reason: string;
  /**
   * Part of the noise-floor sample (verdict.ts): a static model that uses only core glTF 2.0
   * features which both reference loaders implement, so a difference between the two references
   * on it is what two correct renderers show between themselves. Marked by feature, before any
   * picture existed; a model is taken out again only with the reason written next to it.
   */
  readonly calibration?: boolean;
  /** Camera direction from the model's centre, degrees: yaw around +Y from +Z, pitch above the horizon. Default 25, 12. */
  readonly view?: readonly [number, number];
  /**
   * Animated models: the glTF animation that plays (default 0; 'all' for files that give every
   * object an animation of its own) and the moment photographed, as a fraction of its length
   * (default fit.ts DEFAULT_TIME).
   */
  readonly animation?: number | 'all';
  readonly time?: number;
  /** 'gltf': the repository has no glTF-Binary variant; the GLB is assembled from Models/<name>/glTF/ when fetching. */
  readonly container?: 'gltf';
  /**
   * Reference engines whose picture of this model changed from one run to another (a run given
   * `--previous` names them), with what was seen. The suite launches such an engine UNSTEADY_LAUNCHES
   * times (suite.ts) and makes every choice its pictures leave open against Zorza (verdict.ts judge).
   * Marked by whoever reads the report; taken out when three runs in a row give one picture.
   */
  readonly unsteady?: readonly { readonly engine: string; readonly seen: string }[];
  /**
   * A fixture of our own, made by the suite instead of fetched (FIXTURES): the file every engine loads is written next
   * to the packs, so it has no licence or metadata.
   */
  readonly generated?: 'coat-glass';
}

/** Launches of an engine marked unsteady for a model: ARCHITECTURE owner decision 19. */
export const UNSTEADY_LAUNCHES = 3;

/**
 * Extensions that cannot change the picture the suite takes, so a reference loader that lacks one
 * can still judge a group of disputed tiles (verdict.ts judge): metadata (KHR_xmp, KHR_xmp_json_ld),
 * lights, which the suite leaves out of every engine (KHR_lights_punctual), and material variants,
 * whose default every engine draws (KHR_materials_variants). Every other extension the file uses
 * can, and a reference judges a group only when its loader registered all of them.
 */
export const NEUTRAL_EXTENSIONS: readonly string[] = ['KHR_xmp', 'KHR_xmp_json_ld', 'KHR_lights_punctual', 'KHR_materials_variants'];

/** The extensions of a file's `extensionsUsed` that can change the picture. */
export const pictureExtensions = (used: readonly string[] | undefined): string[] => (used ?? []).filter((e) => !NEUTRAL_EXTENSIONS.includes(e));

/** The file a case draws: its `model`, or the model named like the case. */
export const fileOf = (m: ModelSpec): string => m.model ?? m.name;

/** Flat test cards face +Z: seen head-on, every label reads. */
const FRONT: readonly [number, number] = [0, 0];
/**
 * The fog cases' scene: three copies of the model receding from the camera, each the next 1.5
 * bounding diameters further, seen from above the horizon so each shows above the one in front.
 */
const ROW: CopiesSpec = { count: 3, spacing: 1.5 };
/** A blue-grey fog, linear: fully fogged, Khronos PBR Neutral at exposure 1 shows it as sRGB (126, 139, 158). */
const FOG_COLOR: [number, number, number] = [0.25, 0.3, 0.38];

export const MODELS: readonly ModelSpec[] = [
  // Plain metallic-roughness PBR.
  { name: 'MetalRoughSpheresNoTextures', feature: 'metallic-roughness', calibration: true, view: FRONT, reason: 'metallic and roughness factors over their whole range, no textures: the BRDF alone' },
  { name: 'MetalRoughSpheres', feature: 'metallic-roughness', calibration: true, view: FRONT, reason: 'the same grid driven by a metallic-roughness texture' },
  { name: 'DamagedHelmet', feature: 'metallic-roughness', calibration: true, reason: 'one mesh with all five core maps (base colour, normal, metallic-roughness, occlusion, emissive)' },
  { name: 'BoomBox', feature: 'metallic-roughness', calibration: true, reason: 'core maps with an emissive texture, at a scale of centimetres' },

  // Normal maps and tangent handedness.
  { name: 'NormalTangentTest', feature: 'normal maps', calibration: true, view: FRONT, reason: 'normal map without supplied tangents: the engine must generate them (MikkTSpace)' },
  { name: 'NormalTangentMirrorTest', feature: 'normal maps', calibration: true, view: FRONT, reason: 'supplied tangents with mirrored UVs: the bitangent sign' },
  { name: 'CompareNormal', feature: 'normal maps', calibration: true, reason: 'the same surface with and without a normal map, side by side' },

  // Texture coordinates and sampler settings.
  { name: 'TextureCoordinateTest', feature: 'texture coordinates and samplers', calibration: true, view: FRONT, reason: 'UV origin and direction: a flipped V shows as wrong labels' },
  { name: 'TextureSettingsTest', feature: 'texture coordinates and samplers', calibration: true, view: FRONT, reason: 'wrap modes (repeat, mirror, clamp), filters and double-sided per sampler' },
  { name: 'TextureLinearInterpolationTest', feature: 'texture coordinates and samplers', calibration: true, view: FRONT, reason: 'sRGB textures must be filtered in linear light' },
  { name: 'TextureEncodingTest', feature: 'texture coordinates and samplers', calibration: true, view: FRONT, reason: 'which textures are decoded as sRGB and which as linear data' },

  // Alpha modes.
  { name: 'AlphaBlendModeTest', feature: 'alpha modes', calibration: true, view: FRONT, reason: 'opaque, blend and mask with several cutoffs on one card' },
  { name: 'CompareAlphaCoverage', feature: 'alpha modes', reason: 'mask against blend on a fine pattern (coverage at edges); not in the noise floor because blended layers depend on each engine\'s sort' },

  // Material extensions the packer keeps.
  { name: 'EmissiveStrengthTest', feature: 'emissive strength', view: FRONT, reason: 'KHR_materials_emissive_strength from 1 to 16 through the tone mapper' },
  { name: 'UnlitTest', feature: 'unlit', view: FRONT, reason: 'KHR_materials_unlit: colour that ignores the lights' },
  { name: 'TextureTransformMultiTest', feature: 'texture transform', view: FRONT, reason: 'KHR_texture_transform on every texture slot, on TEXCOORD_0 and through its texCoord on TEXCOORD_1, next to the untransformed sample' },
  { name: 'TextureTransformTest', feature: 'texture transform', view: FRONT, container: 'gltf', reason: 'KHR_texture_transform alone on base colour: offset, rotation by angles other than a quarter turn, scale and all three, under a clamping sampler, with markers where the arrows must point' },

  // What the packer drops today.
  { name: 'VertexColorTest', feature: 'vertex colours', view: FRONT, reason: 'COLOR_0 multiplied into the base colour, next to a version without it' },
  { name: 'BoxVertexColors', feature: 'vertex colours', reason: 'COLOR_0 on a plain box, no texture involved' },
  { name: 'ClearCoatTest', feature: 'clearcoat', view: FRONT, reason: 'KHR_materials_clearcoat: factor, roughness and normal of the coat' },
  { name: 'CompareClearcoat', feature: 'clearcoat', reason: 'the same sphere with and without a coat' },
  { name: 'TransmissionTest', feature: 'transmission', view: FRONT, reason: 'KHR_materials_transmission against an opaque backdrop' },
  { name: 'CompareTransmission', feature: 'transmission', reason: 'the same sphere opaque and transmissive' },
  { name: 'CompareVolume', feature: 'volume', reason: 'KHR_materials_volume: thickness and attenuation next to thin transmission' },
  { name: 'AttenuationTest', feature: 'volume', view: FRONT, reason: 'attenuation colour and distance over a range of thicknesses' },
  // Was unsteady in Babylon.js until its adapter waited for the transmission helper's deferred sorting (bench/README.md).
  { name: 'CompareIor', feature: 'ior', reason: 'KHR_materials_ior: the same sphere at two indices of refraction' },
  { name: 'DispersionTest', feature: 'dispersion', view: FRONT, reason: 'KHR_materials_dispersion in transmissive volumes from weak to exaggerated' },
  { name: 'CompareSpecular', feature: 'specular', reason: 'KHR_materials_specular, which Blender writes for every Principled material' },

  // Transforms.
  { name: 'NegativeScaleTest', feature: 'scale and orientation', view: FRONT, reason: 'mirrored nodes: winding and normals must flip together' },
  { name: 'OrientationTest', feature: 'scale and orientation', reason: 'node rotations, matrices and scales that must land arrows on their targets' },

  // Animation: each is photographed at a fixed time away from the rest pose.
  { name: 'BoxAnimated', feature: 'node animation', reason: 'rigid translation and rotation of a node' },
  { name: 'InterpolationTest', feature: 'node animation', view: FRONT, animation: 'all', reason: 'step, linear and cubic-spline interpolation of node transforms, one animation per cube' },
  { name: 'CesiumMilkTruck', feature: 'node animation', view: [80, 5], reason: 'a textured model whose wheels turn by node animation; seen from the side, where a wheel\'s turn shows' },
  { name: 'RiggedSimple', feature: 'skinning', reason: 'two joints bending a cylinder: the smallest skin' },
  { name: 'CesiumMan', feature: 'skinning', reason: 'a textured walking figure whose skeleton sits under a rotated node' },
  { name: 'Fox', feature: 'skinning', reason: 'three clips, a model 100 units tall, joint scales' },
  { name: 'AnimatedMorphCube', feature: 'morph targets', reason: 'two morph targets driven by a weights animation' },
  { name: 'MorphPrimitivesTest', feature: 'morph targets', reason: 'a morph target on a mesh of several primitives, with default weights' },
  { name: 'MorphStressTest', feature: 'morph targets', view: FRONT, reason: 'eight targets at once, with morphed normals' },

  // Geometry features.
  { name: 'MultiUVTest', feature: 'multiple UV sets', reason: 'a second UV set used by one of the textures' },
  { name: 'SimpleInstancing', feature: 'instancing', reason: 'EXT_mesh_gpu_instancing: 125 instances of one box' },

  // A file may demand what the packer only tolerates when it is optional.
  { name: 'PotOfCoalsAnimationPointer', feature: 'required extensions', reason: 'requires transmission, volume and specular, and animates the thickness map through KHR_animation_pointer' },

  // Fog: listed models drawn three times at depth, so one picture holds the same materials under light,
  // middle and heavy fog (bench/README.md, Fog). Densities give a fog factor of about 0.3, 0.6 and 0.8 at
  // the copies' centres (test/bench/quality-fog.test.ts). The row without fog is the control: where it
  // agrees, a fog case's difference is the fog's.
  { name: 'AlphaBlendModeTestRow', model: 'AlphaBlendModeTest', feature: 'alpha modes', view: [0, 15], copies: ROW, reason: 'the fog cases\' scene without fog: the alpha-mode card three times at depth, so a fog case\'s difference is the fog\'s where this one agrees' },
  {
    name: 'AlphaBlendModeTestFog', model: 'AlphaBlendModeTest', feature: 'fog', view: [0, 15], copies: ROW,
    fog: { color: FOG_COLOR, density: 0.027, exempt: ['MatCutoff75'] },
    reason: 'exponential-squared fog on opaque, blended and masked materials at three distances, with one masked material (cutoff 0.75) opted out of fog',
  },
  {
    name: 'UnlitTestFog', model: 'UnlitTest', feature: 'fog', view: [0, 24], copies: ROW,
    fog: { color: FOG_COLOR, density: 0.032 },
    reason: 'exponential-squared fog on KHR_materials_unlit surfaces, which are fogged like lit ones, at three distances',
  },

  // The untextured sphere grid keeps geometry fixed across the four lighting contributions and the yaw control.
  { name: 'HemisphereOnly', model: 'MetalRoughSpheresNoTextures', view: FRONT, feature: 'ambient and IBL',
    lighting: 'hemisphere', reason: 'tilted sky/ground hemisphere on dielectrics with specular weight zero' },
  { name: 'EnvironmentDiffuse', model: 'MetalRoughSpheresNoTextures', view: FRONT, feature: 'ambient and IBL',
    lighting: 'diffuse', reason: 'diffuse irradiance alone from the shared Radiance panorama' },
  { name: 'EnvironmentSpecular', model: 'MetalRoughSpheresNoTextures', view: FRONT, feature: 'ambient and IBL',
    lighting: 'specular', reason: 'the shared HDR panorama reflected on metal across the roughness ramp' },
  { name: 'EnvironmentAndLights', model: 'MetalRoughSpheresNoTextures', view: FRONT, feature: 'ambient and IBL',
    lighting: 'mixed', reason: 'custom HDR and hemisphere indirect light alongside the three fitted point lights' },
  { name: 'EnvironmentOrientation', model: 'MetalRoughSpheresNoTextures', view: FRONT, feature: 'ambient and IBL',
    lighting: 'rotated', reason: 'the same reflecting grid as EnvironmentSpecular, with the HDR source yawed 90 degrees' },

  // Per-axis scale and mirrors: a listed model drawn four times side by side, each copy scaled per axis about the
  // file's origin (bench/README.md, Per-axis scale). Smooth and normal-mapped glossy spheres, so a normal or tangent
  // frame carried wrongly through the scale shows in the highlights, and a mirror's winding in which faces are drawn.
  {
    name: 'CompareNormalStretch', model: 'CompareNormal', feature: 'scale and orientation', view: [30, 20],
    copies: {
      count: 4, spacing: 1, layout: 'across', columns: 2,
      scales: [[1.5, 0.7, 1], [0.8, 1.3, 2.2], [-1, 1.4, 0.8], [-1.2, -0.8, -1.5]],
    },
    reason: 'per-axis scale on a smooth and a normal-mapped sphere: stretched along each axis, mirrored on one axis and on all three, the mirrors unequal too',
  },
];

/**
 * Fixtures of our own (ModelSpec.generated): run only when named with --models, never part of the default set above
 * or of the calibration sample. Take the tolerance of a full run with --tolerance-from.
 */
export const FIXTURES: readonly ModelSpec[] = [
  // bench/gen/coat-glass-glb.ts: coat strength and roughness across, glass roughness and volume down, in front of a
  // checkered wall, under the fitted point lights alone and again with the shared panorama and hemisphere.
  {
    name: 'CoatOverGlass', feature: 'clearcoat', view: FRONT, generated: 'coat-glass',
    reason: 'KHR_materials_clearcoat over KHR_materials_transmission, with and without KHR_materials_volume: the coat dims the refracted wall, the volume\'s colour and the glass\'s own highlight by its Fresnel term',
  },
  {
    name: 'CoatOverGlassEnvironment', feature: 'clearcoat', view: FRONT, generated: 'coat-glass', lighting: 'mixed',
    reason: 'the same grid with the shared HDR panorama and hemisphere added to the point lights: the coat\'s reflection of the environment over glass',
  },
];

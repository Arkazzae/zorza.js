// A scene's frame set: what its forward pass can never take, known when the scene is built. The forward fragment
// shader branches on frame-uniform values (frame.clusterDims.w, light.info.z, the lightmap flag, frame.post.w) so one
// text serves every scene. Branches retained by the GPU compiler increase register pressure. If a scene cannot
// take a branch, a constant condition lets its pipeline compiler drop it. The text keeps its
// names, anchors and composition (hooks.ts, rung-2 definitions, clear coat edits): only the conditions change, after
// every other edit. Frame set 0 uses the standard shader text.

import { editText } from '../../shaders/edit-text.ts';

/** The scene has no cluster grid (cluster-lights.ts: lightCulling 'flat', or 'auto' under CLUSTER_THRESHOLD lights). */
export const FRAME_NO_CLUSTERS = 1;
/** No light of the scene has a shadow view (none cast when it was built, or the tier has no shadow maps). */
export const FRAME_NO_SHADOWS = 2;
/** The scene has no lightmaps (SceneContent.lightmaps). */
export const FRAME_NO_LIGHTMAPS = 4;
/** The scene's environment takes the GGX-prefiltered path (environments.ts ggx); its legacy cube path is gone. */
export const FRAME_ENV_GGX = 8;
/** The scene's environment takes the legacy cube path; the GGX path is gone. */
export const FRAME_ENV_LEGACY = 16;

/**
 * The scene's solids draw straight into the canvas (direct-pass.ts): the fragment tone-maps and dithers its own colour,
 * as the output pass does, and the pipeline targets the canvas format. Only opaque and mask entry points are wrapped:
 * a scene that can draw this way has no blended item (direct-pass.ts directScene).
 */
export const FRAME_DIRECT = 32;
/** Glass in this scene samples the volume transport targets between the two main passes. */
export const FRAME_VOLUME_GLASS = 64;
/** Opt-in blended items sample transport for the part of the ray in front of them. */
export const FRAME_VOLUME_FADE = 128;
/** Lit opaque and masked materials can sample an indirect irradiance grid. */
export const FRAME_IRRADIANCE_GRID = 256;
/** An additional bit for the shared directory of weighted grids. */
export const FRAME_IRRADIANCE_SET = 512;
/** An additional bit for probe boxes, found through a cell table (probe-boxes.ts). */
export const FRAME_IRRADIANCE_BOXES = 1024;
/** Opaque and masked surfaces write the ambient light for ambient occlusion (screen-inputs.ts). 2048: reflection probes. */
export const FRAME_INPUT_AMBIENT = 1 << 21;
/** As FRAME_INPUT_AMBIENT, the specular ambient light and reflectance for screen-space reflections. */
export const FRAME_INPUT_SPECULAR = 1 << 22;

/**
 * The frame set of a typical scene: up to 64 lights (a cluster grid), a light that casts, no lightmaps and the default
 * environment. The engine compiles its common variants in this set while it starts (forward-pipelines.ts).
 */
export const FRAME_TYPICAL = FRAME_NO_LIGHTMAPS | FRAME_ENV_LEGACY;

/** Whether a scene can take each path at all, as its build knows it. */
export interface SceneFrameFacts {
  readonly clusters: boolean;
  readonly shadows: boolean;
  readonly lightmaps: boolean;
  readonly ggx: boolean;
}

/** The frame set of a scene with these facts. */
export function sceneFrameSet(f: SceneFrameFacts): number {
  return (f.clusters ? 0 : FRAME_NO_CLUSTERS) | (f.shadows ? 0 : FRAME_NO_SHADOWS) | (f.lightmaps ? 0 : FRAME_NO_LIGHTMAPS)
    | (f.ggx ? FRAME_ENV_GGX : FRAME_ENV_LEGACY);
}

/** The suffix a frame set adds to a forward module's and pipeline's cache name ('' for set 0). */
export function frameSetName(frame: number): string {
  return frame === 0 ? '' : `.f${frame}`;
}

// [frame bit, condition as written, as that bit states it, occurrences allowed in a forward text]. The shaped lights of
// zorzajs/lights add theirs (src/lights/shapes.ts), with bits above the ones here.
export const CONDITIONS: (readonly [number, string, string, number, number])[] = [
  // The flat walk is the one taken: the clustered walk after `else` is dead.
  [FRAME_NO_CLUSTERS, '  if (frame.clusterDims.w == 0u) {\n  for (var li', '  if (true) {\n  for (var li', 1, 1],
  // The shadow lookups of both local walks and of the directional loop, as written or as a light hook composes them.
  [FRAME_NO_SHADOWS, 'if (light.info.z != 0u) {', 'if (false) {', 3, 3],
  [FRAME_NO_LIGHTMAPS, '  let lightmapped = (in.ids.y & INSTANCE_FLAG_LIGHTMAP) != 0u;\n', '  let lightmapped = false;\n', 1, 1],
  // The environment's lookups (and the clear coat's own, which shares the test).
  [FRAME_ENV_GGX, '  if (frame.post.w > 0.0) {\n', '  if (true) {\n', 1, 2],
  [FRAME_ENV_LEGACY, '  if (frame.post.w > 0.0) {\n', '  if (false) {\n', 1, 2],
];

/**
 * A forward module text (any module features, with a hook or definition composed) as frame set `frame` draws it: each
 * frame-uniform condition the set decides becomes a constant. Throws when the text does not have a condition as
 * often as expected, so a change to the forward text cannot leave a pipeline unspecialised silently.
 */
export function frameSpecializedWgsl(text: string, frame: number, name: string): string {
  if (frame === 0) return text;
  for (const [bit, written, constant, min, max] of CONDITIONS) {
    if ((frame & bit) === 0) continue;
    // Nothing written: `constant` is a declaration the set calls (ordered-dither.wgsl.ts), added unless the text has it.
    if (written === '') text = text.includes(constant) ? text : text + constant;
    else text = editText(text, [[written, constant, [min, max]]], `${name}: frame set ${frame}`);
  }
  return text;
}

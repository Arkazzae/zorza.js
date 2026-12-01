// The lines piece A1 of ARCHITECTURE §23 (the ambient cube, 2026-12-01) changed in every forward module text, as
// [now, before]: the declaration of group 0 binding 10, and in shadeSurface the gate of the indirect term and the
// diffuse lookup. Undoing them gives each text of before byte for byte, which test/render/shader-hashes.test.ts and
// additive.test.ts check against the hashes of before; nothing else in any text changed.

export const AMBIENT_LINES: readonly (readonly [string, string])[] = [
  ['\n@group(0) @binding(10) var ambientCube: texture_cube<f32>;', ''],
  [
    `  // Indirect: baked per-layer lightmaps when present, else the scene's ambient cube (the environment's
  // irradiance × envIntensity and the hemisphere, E/π; ARCHITECTURE §23). A black cube (frame.time.w 0)
  // and an environment at intensity 0 contribute exactly nothing, so they are not sampled (uniform branches).
  let lightmapped = (in.ids.y & INSTANCE_FLAG_LIGHTMAP) != 0u;
  let envOn = frame.exposure.y > 0.0;
  if (!lightmapped && frame.time.w == 0.0) { return direct + s.emissive; }`,
    `  // Indirect: baked per-layer lightmaps when present, else the environment cube. An environment
  // at intensity 0 contributes exactly nothing, so it is not sampled (a uniform branch).
  let lightmapped = (in.ids.y & INSTANCE_FLAG_LIGHTMAP) != 0u;
  let envOn = frame.exposure.y > 0.0;
  if (!lightmapped && !envOn) { return direct + s.emissive; }`,
  ],
  [
    '    indirectDiffuse = textureSampleLevel(ambientCube, envSampler, N, 0.0).rgb;',
    '    indirectDiffuse = textureSampleLevel(envCube, envSampler, N, maxMip).rgb * frame.exposure.y;',
  ],
];

/** The text before piece A1; throws unless each changed line occurs exactly once (`name` in the message). */
export function undoAmbient(text: string, name: string): string {
  let t = text;
  for (const [now, before] of AMBIENT_LINES) {
    const parts = t.split(now);
    if (parts.length !== 2) throw new Error(`${name}: ${parts.length - 1} occurrences of an ambient line`);
    t = parts.join(before);
  }
  return t;
}

// Instance fields with per-axis scale (0.9.0): the shaders read how many vec4 a slot takes behind the transform slots
// from the record, so the stretch texts changed in the lines that find the ratios (and the GLSL comment of the uniform
// that says where the region starts). This puts the lines of before back.

import { strict as assert } from 'node:assert';

/** [now, before] */
const LINES: readonly (readonly [string, string])[] = [
  [`// The per-axis ratios of the instance's slot: in the region behind the 2·N vec4 of the N slots, V vec4 a slot with the
// ratios last (V is 1 without instance fields, and then the record says 0).
fn stretchRatios(f: Fetched) -> vec3f {
  let v = max(u32(f.inst.posOffset.w), 1u);
  return transforms[arrayLength(&transforms) / (2u + v) * 2u + f.inst.transform * v + v - 1u].xyz;
}`, `// The per-axis ratios of the instance's slot: in the region behind the 2·N vec4 of the N slots (3·N in all).
fn stretchRatios(f: Fetched) -> vec3f {
  return transforms[arrayLength(&transforms) / 3u * 2u + f.inst.transform].xyz;
}`],
  [`  uint sv = max(uint(f.inst.posOffset.w), 1u);
  vec3 r = texelFetch(transforms, tableCoord(stretchBase + f.inst.transform * sv + sv - 1u), 0).xyz;`,
    `  vec3 r = texelFetch(transforms, tableCoord(stretchBase + f.inst.transform), 0).xyz;`],
  [`// First texel behind the transform slots: 2·N for N slots. Stretch ratios, instance fields or both are there.`,
    `// Texel of slot 0's ratios in a set with a stretch region: 2·N for N slots (arrayLength / 3 · 2 in stretch.wgsl.ts).`],
];

/** `text` as it was: a WGSL or GLSL text holds each changed piece at most once, any other is returned as it is. */
export function undoRatioStride(text: string, name: string): string {
  for (const [now, before] of LINES) {
    const found = text.split(now).length - 1;
    assert.ok(found <= 1, `${name}: ${now.slice(0, 40)}`);
    if (found === 1) text = text.replace(now, before);
  }
  return text;
}

// What a shadow's own strength (shaders/shadow-sample.wgsl.ts and shaders/gl/shadow-sample.glsl.ts localShadow,
// 2026-12-28) changed in the shader texts: the light's shadow word holds the first view in its low bits and how far the
// shadow is faded in bits 8 to 15, so two lines of localShadow mask the view and mix the shadow towards lit. Undoing it
// gives each text of before byte for byte, which test/render/shader-hashes.test.ts, additive.test.ts, coat-text.test.ts
// and shader-composition.test.ts check against their fixtures; nothing else in any text changed.

const LINES: readonly (readonly [now: string, before: string])[] = [
  ['  var view = (info.z & 63u) - 1u;\n', '  var view = info.z - 1u;\n'],
  [
    '  return mix(offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist), 1.0, f32(info.z >> 8u) / 255.0);\n',
    '  return offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist);\n',
  ],
  ['  uint view = (info.z & 63u) - 1u;\n', '  uint view = info.z - 1u;\n'],
  [
    '  return mix(offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist), 1.0, float(info.z >> 8u) / 255.0);\n',
    '  return offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist);\n',
  ],
];

/** The text before a shadow's strength; a text with localShadow must hold both lines once (`name` in the message). */
export function undoShadowStrength(text: string, name: string): string {
  let out = text, found = 0;
  for (const [now, before] of LINES) {
    const parts = out.split(now);
    if (parts.length > 2) throw new Error(`${name}: a line of the shadow's strength occurs ${parts.length - 1} times`);
    found += parts.length - 1;
    out = parts.join(before);
  }
  const wanted = /(fn|float) localShadow\(/.test(text) ? 2 : 0;
  if (found !== wanted) throw new Error(`${name}: ${found} of the ${wanted} lines of the shadow's strength`);
  return out;
}

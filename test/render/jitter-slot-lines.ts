// What the frame block's jitter slot (src/render/material-layout.ts, 2026-12-14) changed in the shader texts: the vec4
// the shared WGSL/GLSL layout reserved as probeGrid holds the temporal resolve's jitter and is named for it, one line in
// every text that declares the frame block. Undoing it gives each text of before byte for byte, which
// test/render/shader-hashes.test.ts, additive.test.ts and shader-composition.test.ts check against their fixtures;
// nothing else in any text changed.

const LINES: readonly (readonly [now: string, before: string])[] = [
  ['\n  jitter: vec4f,\n', '\n  probeGrid: vec4f,\n'],
  ['\n  vec4 jitter;\n', '\n  vec4 probeGrid;\n'],
];

/** The text before the jitter slot's name; throws when a text declares the slot more than once (`name` in the message). */
export function undoJitterSlot(text: string, name: string): string {
  let out = text;
  for (const [now, before] of LINES) {
    const parts = out.split(now);
    if (parts.length > 2) throw new Error(`${name}: the frame block's jitter slot occurs ${parts.length - 1} times`);
    out = parts.join(before);
  }
  return out;
}

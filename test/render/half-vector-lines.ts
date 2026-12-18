// What the guarded half vector (shaders/pbr.wgsl.ts and shaders/gl/pbr.glsl.ts halfVector, 2026-12-16) changed in the
// shader texts: one function added to the PBR text of each language, and each normalize(L + V) of brdf, brdfSpecular and
// coatSpecular replaced by a call to it, which stays finite where L = −V. Undoing it gives each text of before byte for
// byte, which test/render/shader-hashes.test.ts, additive.test.ts and shader-composition.test.ts check against their
// fixtures; nothing else in any text changed.

const DEFINITIONS: readonly string[] = [
  `// The unit half vector of L and V. Where L = −V, normalize would divide 0 by 0: the max keeps the
// result finite (0 there), and below the threshold its length stays under 1.
fn halfVector(L: vec3f, V: vec3f) -> vec3f {
  let hv = L + V;
  return hv * inverseSqrt(max(dot(hv, hv), 1e-10));
}

`,
  `// pbr.wgsl.ts halfVector: the unit half vector, finite (0) where L = −V.
vec3 halfVector(vec3 L, vec3 V) {
  vec3 hv = L + V;
  return hv * inversesqrt(max(dot(hv, hv), 1e-10));
}

`,
];

/**
 * The text before the guarded half vector. A text without the function is returned as it is; one with it must hold
 * one definition and at least one call (`name` in the message otherwise), and no other use of the name.
 */
export function undoHalfVector(text: string, name: string): string {
  if (!text.includes('halfVector')) return text;
  let out = text;
  let definitions = 0;
  for (const d of DEFINITIONS) {
    const parts = out.split(d);
    definitions += parts.length - 1;
    out = parts.join('');
  }
  if (definitions !== 1) throw new Error(`${name}: ${definitions} definitions of halfVector`);
  const calls = out.split('halfVector(L, V)');
  if (calls.length < 2) throw new Error(`${name}: halfVector is defined and never called`);
  out = calls.join('normalize(L + V)');
  if (out.includes('halfVector')) throw new Error(`${name}: halfVector is used other than as halfVector(L, V)`);
  return out;
}

// What the receiver shadow changes (2026-12-07, shaders/shadow-sample.wgsl.ts) changed in the forward module texts, as
// [now, before]: the three-texel tent (shadowPair and shadowPcf, with the comment above them) and the offset towards the
// light scaled by the receiver's depth slope (offsetLookup), two blocks in every forward text. A five-texel tent spread
// a thin caster's shadow under half its darkness, and the casters' slope bias (none on WebGPU now) pushed a caster
// nearly edge-on to the light out of reach of what stood next to it. Undoing the blocks gives each text of before byte
// for byte, which test/render/shader-hashes.test.ts and additive.test.ts check against their fixtures; nothing else in
// any text changed.

const BLOCKS: readonly (readonly [string, string])[] = [
  [
    "// A separable three-texel tent [1, 2, 1], as wide as the other engines' filters: a wider kernel spreads a\n// thin caster's shadow (a foliage card's on its neighbour) under half its darkness. Subtexel translation splits\n// each coefficient over neighbouring texels; two adjacent weights pack into the position and weight of one\n// linear tap, so the kernel is 2 \u00d7 2 compare taps.\nfn shadowPair(pair: u32, fraction: vec2f) -> vec4f {\n  let kernel = array<f32, 5>(0.0, 1.0, 2.0, 1.0, 0.0);\n  let i = pair * 2u;\n  let left = mix(vec2f(kernel[i + 1u]), vec2f(kernel[i]), fraction);\n  let right = mix(vec2f(kernel[i + 2u]), vec2f(kernel[i + 1u]), fraction);\n  let weight = left + right;\n  return vec4f(vec2f(f32(i) - 1.0) + right / weight, weight);\n}\n\nfn shadowPcf(view: u32, P: vec3f) -> f32 {\n  let clip = frame.shadowMatrices[view] * vec4f(P, 1.0);\n  let coord = clip.xyz / clip.w;\n  let grid = coord.xy * frame.shadowAtlas.x + 0.5;\n  let origin = floor(grid) - 0.5;\n  let phase = fract(grid);\n  let taps = array<vec4f, 2>(shadowPair(0u, phase), shadowPair(1u, phase));\n  var result = 0.0;\n  for (var y = 0u; y < 2u; y++) {\n    for (var x = 0u; x < 2u; x++) {\n      let uv = (origin + vec2f(taps[x].x, taps[y].y)) * frame.shadowAtlas.y;\n      result += taps[x].z * taps[y].w * shadowTap(uv, frame.shadowRects[view], i32(frame.shadowParams[view].x), coord.z);\n    }\n  }\n  return result / 16.0;\n}\n\n",
    "// A separable five-texel footprint with weights [1, 3, 4, 3, 1].\n// Subtexel translation splits each coefficient over neighbouring texels.\n// Pack two adjacent weights into the position and weight of a linear tap.\nfn shadowPair(pair: u32, fraction: vec2f) -> vec4f {\n  let kernel = array<f32, 7>(0.0, 1.0, 3.0, 4.0, 3.0, 1.0, 0.0);\n  let i = pair * 2u;\n  let left = mix(vec2f(kernel[i + 1u]), vec2f(kernel[i]), fraction);\n  let right = mix(vec2f(kernel[i + 2u]), vec2f(kernel[i + 1u]), fraction);\n  let weight = left + right;\n  return vec4f(vec2f(f32(i) - 2.0) + right / weight, weight);\n}\n\nfn shadowPcf(view: u32, P: vec3f) -> f32 {\n  let clip = frame.shadowMatrices[view] * vec4f(P, 1.0);\n  let coord = clip.xyz / clip.w;\n  let grid = coord.xy * frame.shadowAtlas.x + 0.5;\n  let origin = floor(grid) - 0.5;\n  let phase = fract(grid);\n  let taps = array<vec4f, 3>(shadowPair(0u, phase), shadowPair(1u, phase), shadowPair(2u, phase));\n  var result = 0.0;\n  for (var y = 0u; y < 3u; y++) {\n    for (var x = 0u; x < 3u; x++) {\n      let uv = (origin + vec2f(taps[x].x, taps[y].y)) * frame.shadowAtlas.y;\n      result += taps[x].z * taps[y].w * shadowTap(uv, frame.shadowRects[view], i32(frame.shadowParams[view].x), coord.z);\n    }\n  }\n  return result / 144.0;\n}\n\n"
  ],
  [
    "fn offsetLookup(view: u32, P: vec3f, ng: vec3f, L: vec3f, texel: f32) -> f32 {\n  let par = frame.shadowParams[view];\n  let nol = clamp(dot(ng, L), 0.05, 1.0);\n  let slope = clamp(sqrt(1.0 - nol * nol) / nol, 1.0, 4.0);\n  return shadowPcf(view, P + ng * (par.z * texel) + L * (par.w * texel * slope));\n}\n\n",
    "fn offsetLookup(view: u32, P: vec3f, ng: vec3f, L: vec3f, texel: f32) -> f32 {\n  let par = frame.shadowParams[view];\n  return shadowPcf(view, P + ng * (par.z * texel) + L * (par.w * texel));\n}\n\n"
  ]
];

/** The text before the receiver changes; throws unless each block occurs once (`name` in the message). */
export function undoShadowKernel(text: string, name: string): string {
  let t = text;
  for (const [now, before] of BLOCKS) {
    const parts = t.split(now);
    if (parts.length !== 2) throw new Error(`${name}: ${parts.length - 1} occurrences of a shadow receiver block`);
    t = parts.join(before);
  }
  return t;
}

// Lookup words are written by createColorMapRecord: mode, row, minimum and reciprocal span.
// Keep this code symmetric with the GLSL implementation. Colour and emission palettes are
// independent, and only their texels may interpolate. Data samples always use texel fetch.
export function colorMapWgsl(integer: boolean): string {
  return /* wgsl */ `
@group(1) @binding(0) var source: texture_2d<${integer ? 'u32' : 'f32'}>;
@group(1) @binding(1) var palette: texture_2d<f32>;
@group(1) @binding(2) var emissionPalette: texture_2d<f32>;
@group(1) @binding(3) var<uniform> lookup: vec4f;

struct PaletteSample {
  color: vec4f,
  emission: f32,
}

fn samplePalette(uv: vec2f) -> PaletteSample {
  let dataSize = vec2i(textureDimensions(source));
  let p = clamp(vec2i(uv * vec2f(dataSize)), vec2i(0), dataSize - vec2i(1));
  let data = textureLoad(source, p, 0).rg;
  let size = vec2i(textureDimensions(palette));
  var coord = vec2i(0);
  var fraction = 0.0;
  if (lookup.x < 2.0) {
    ${integer ? /* wgsl */ `
    let last = u32(size.x) * u32(size.y) - 1u;
    let index = min(data.x, last);
    coord = vec2i(i32(index % u32(size.x)), i32(index / u32(size.x)));` : /* wgsl */ `
    let col = i32(floor(data.x * 255.0 + 0.5));
    let row = select(0, i32(floor(data.y * 255.0 + 0.5)), lookup.x == 1.0);
    coord = min(vec2i(col, row), size - vec2i(1));`}
  } else {
    let v = f32(data.x);
    var n = 0.0;
    if ((bitcast<u32>(v) & 0x7fffffffu) <= 0x7f800000u && v > lookup.z) {
      n = clamp((v - lookup.z) * lookup.w, 0.0, 1.0);
    }
    let texel = n * f32(size.x - 1);
    coord.y = i32(lookup.y);
    if (lookup.x == 2.0) {
      coord.x = i32(floor(texel + 0.5));
    } else {
      coord.x = i32(floor(texel));
      fraction = fract(texel);
    }
  }
  let emissionSize = vec2i(textureDimensions(emissionPalette));
  var color = textureLoad(palette, coord, 0);
  var emission = textureLoad(emissionPalette, min(coord, emissionSize - vec2i(1)), 0).r;
  if (fraction > 0.0) {
    let next = coord + vec2i(1, 0);
    color = mix(color, textureLoad(palette, next, 0), fraction);
    emission = mix(emission, textureLoad(emissionPalette, min(next, emissionSize - vec2i(1)), 0).r, fraction);
  }
  return PaletteSample(color, emission);
}
`;
}

export function colorMapGlsl(integer: boolean): string {
  return /* glsl */ `
uniform highp ${integer ? 'usampler2D' : 'sampler2D'} source;
uniform highp sampler2D palette;
uniform highp sampler2D emissionPalette;
uniform vec4 lookup;

struct PaletteSample {
  vec4 color;
  float emission;
};

PaletteSample samplePalette(vec2 uv) {
  ivec2 dataSize = textureSize(source, 0);
  ivec2 p = clamp(ivec2(uv * vec2(dataSize)), ivec2(0), dataSize - 1);
  ${integer ? 'uvec2' : 'vec2'} data = texelFetch(source, p, 0).rg;
  ivec2 size = textureSize(palette, 0);
  ivec2 coord = ivec2(0);
  float fraction = 0.0;
  if (lookup.x < 2.0) {
    ${integer ? /* glsl */ `
    uint last = uint(size.x) * uint(size.y) - 1u;
    uint index = min(data.x, last);
    coord = ivec2(int(index % uint(size.x)), int(index / uint(size.x)));` : /* glsl */ `
    int col = int(floor(data.x * 255.0 + 0.5));
    int row = lookup.x == 1.0 ? int(floor(data.y * 255.0 + 0.5)) : 0;
    coord = min(ivec2(col, row), size - 1);`}
  } else {
    float v = float(data.x);
    float n = 0.0;
    if ((floatBitsToUint(v) & 0x7fffffffu) <= 0x7f800000u && v > lookup.z) {
      n = clamp((v - lookup.z) * lookup.w, 0.0, 1.0);
    }
    float texel = n * float(size.x - 1);
    coord.y = int(lookup.y);
    if (lookup.x == 2.0) {
      coord.x = int(floor(texel + 0.5));
    } else {
      coord.x = int(floor(texel));
      fraction = fract(texel);
    }
  }
  ivec2 emissionSize = textureSize(emissionPalette, 0);
  vec4 color = texelFetch(palette, coord, 0);
  float emission = texelFetch(emissionPalette, min(coord, emissionSize - 1), 0).r;
  if (fraction > 0.0) {
    ivec2 nextCoord = coord + ivec2(1, 0);
    color = mix(color, texelFetch(palette, nextCoord, 0), fraction);
    emission = mix(emission, texelFetch(emissionPalette, min(nextCoord, emissionSize - 1), 0).r, fraction);
  }
  return PaletteSample(color, emission);
}
`;
}

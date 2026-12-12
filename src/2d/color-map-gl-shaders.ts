// The GLSL twin of color-map-webgpu-shaders.ts, for the WebGL 2 renderer: keep the two symmetric.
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

// Lookup words are written by createColorMapRecord: mode, row, minimum and reciprocal span.
// Keep this code symmetric with the GLSL implementation (color-map-gl-shaders.ts). Colour and emission
// palettes are independent, and only their texels may interpolate. Data samples always use texel fetch.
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

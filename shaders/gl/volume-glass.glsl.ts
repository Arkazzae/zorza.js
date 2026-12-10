import { UNIT_VOLUME_COLOR, UNIT_VOLUME_INTERVAL } from './forward.glsl.ts';

const TRANSPORT = /* glsl */ `
uniform highp sampler2D volumeCoverage;
uniform highp sampler2D volumeInterval;
uniform float volumeDivisor;
vec3 volumeSegment(vec3 color, vec2 pixel, float depth, bool behind) {
  vec2 size = ceil(frame.viewport.xy / volumeDivisor);
  ivec2 p = ivec2(clamp(pixel * size * frame.viewport.zw, vec2(0.0), size - 1.0));
  vec2 bounds = texelFetch(volumeInterval, p, 0).xy;
  float front = -bounds.x, back = bounds.y;
  if (back <= front) return color;
  vec4 whole = texelFetch(volumeCoverage, p, 0);
  float frontFraction = clamp((depth - front) / (back - front), 0.0, 1.0);
  float fraction = behind ? 1.0 - frontFraction : frontFraction;
  float transmit = pow(max(1.0 - whole.a, 1e-6), fraction);
  float scatter = whole.a > 1e-5 ? (1.0 - transmit) / whole.a : fraction;
  return color * transmit + whole.rgb * scatter;
}
`;

export function volumeGlassGlsl(fragment: string): string {
  return fragment
    .replace('vec3 transmissionTap(', `${TRANSPORT}\nvec3 transmissionTap(`)
    .replace('vec3 background = textureLod(opaqueColor, uv, lod).rgb;', `vec3 background = textureLod(opaqueColor, uv, lod).rgb;
  background = volumeSegment(background, pixel, eyeDepth(gl_FragCoord.z), true);`)
    .replace('#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)', `  color = volumeSegment(color, gl_FragCoord.xy, eyeDepth(gl_FragCoord.z), false);
#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)`);
}

export function bindGlVolumeGlass(gl: WebGL2RenderingContext, program: WebGLProgram, divisor: number): void {
  const scale = gl.getUniformLocation(program, 'volumeDivisor');
  if (scale === null) return;
  gl.uniform1f(scale, divisor);
  gl.uniform1i(gl.getUniformLocation(program, 'volumeCoverage'), UNIT_VOLUME_COLOR);
  gl.uniform1i(gl.getUniformLocation(program, 'volumeInterval'), UNIT_VOLUME_INTERVAL);
}

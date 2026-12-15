import { editText } from '../edit-text.ts';
import { UNIT_OPAQUE_COLOR, UNIT_VOLUME_COLOR, UNIT_VOLUME_INTERVAL } from './forward.glsl.ts';

export const VOLUME_TRANSPORT_GLSL: string = /* glsl */ `
uniform highp sampler2D volumeCoverage;
uniform highp sampler2D volumeInterval;
uniform float volumeDivisor;
vec4 volumeFront(vec2 pixel, float depth, bool behind) {
  vec2 size = ceil(frame.viewport.xy / volumeDivisor);
  ivec2 p = ivec2(clamp(pixel * size * frame.viewport.zw, vec2(0.0), size - 1.0));
  vec2 bounds = texelFetch(volumeInterval, p, 0).xy;
  float front = -bounds.x, back = bounds.y;
  if (back <= front) return vec4(0.0, 0.0, 0.0, 1.0);
  vec4 whole = texelFetch(volumeCoverage, p, 0);
  float frontFraction = clamp((depth - front) / (back - front), 0.0, 1.0);
  float fraction = behind ? 1.0 - frontFraction : frontFraction;
  float transmit = pow(max(1.0 - whole.a, 1e-6), fraction);
  float scatter = whole.a > 1e-5 ? (1.0 - transmit) / whole.a : fraction;
  return vec4(whole.rgb * scatter, transmit);
}
vec3 volumeSegment(vec3 color, vec2 pixel, float depth, bool behind) {
  vec4 segment = volumeFront(pixel, depth, behind);
  return color * segment.a + segment.rgb;
}
`;

// The surface's transport goes after its fog and before the additive alpha and the 8-bit range compression. The
// condition that opens the additive alpha opens the output block after the compression too, so the anchor takes in
// the two #endif that close the fog.
const FOG_END = '#endif\n#endif\n';
const ADDITIVE_ALPHA = '#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)';
const BACKGROUND = '#ifdef DISPLAY_COLOR\n  background = linearizeGlassColor(background);';

export function volumeForwardGlsl(fragment: string, glass: boolean, additive: boolean): string {
  const foreground = additive ? 'color *= volumeFront(gl_FragCoord.xy, eyeDepth(gl_FragCoord.z), false).a;'
    : 'color = volumeSegment(color, gl_FragCoord.xy, eyeDepth(gl_FragCoord.z), false);';
  const edits: (readonly [string, string, number])[] = [[FOG_END + ADDITIVE_ALPHA, `${FOG_END}  ${foreground}\n${ADDITIVE_ALPHA}`, 1]];
  if (glass) {
    edits.push(
      ['vec3 transmissionTap(', `${VOLUME_TRANSPORT_GLSL}\nvec3 transmissionTap(`, 1],
      [BACKGROUND, `background = volumeSegment(background, pixel, eyeDepth(gl_FragCoord.z), true);\n${BACKGROUND}`, 1],
    );
  } else {
    edits.push(
      ['#if !defined(UNLIT) || defined(FOG)', '#if 1', 1],
      ['void main() {', `${VOLUME_TRANSPORT_GLSL}\nvoid main() {`, 1],
    );
  }
  return editText(fragment, edits, `volume-glass.glsl.ts ${glass ? 'glass' : 'fade'}`);
}

export function volumeParticleGlsl(fragment: string): string {
  return editText(fragment, [
    ['#if defined(FOG) || defined(SOFT)', '#if 1', 1],
    ['void main() {', `${VOLUME_TRANSPORT_GLSL}\nvoid main() {`, 1],
    ['  fragColor = c;', `  vec4 transport = volumeFront(gl_FragCoord.xy, eyeDepth(gl_FragCoord.z), false);
  fragColor = vec4(c.rgb * transport.a + transport.rgb * c.a, c.a);`, 1],
  ], 'volume-glass.glsl.ts particle');
}

export function bindGlVolumeGlass(gl: WebGL2RenderingContext, program: WebGLProgram, divisor: number): void {
  const scale = gl.getUniformLocation(program, 'volumeDivisor');
  if (scale === null) return;
  gl.uniform1f(scale, divisor);
  const glass = gl.getUniformLocation(program, 'opaqueColor') !== null;
  gl.uniform1i(gl.getUniformLocation(program, 'volumeCoverage'), glass ? UNIT_VOLUME_COLOR : UNIT_OPAQUE_COLOR);
  gl.uniform1i(gl.getUniformLocation(program, 'volumeInterval'), UNIT_VOLUME_INTERVAL);
}

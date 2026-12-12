import { VOLUME_FADE_GROUP, bindingsWgsl } from '../src/render/bindings.ts';
import { editText } from './edit-text.ts';

export const VOLUME_TRANSPORT_WGSL: string = /* wgsl */ `
override VOLUME_DIVISOR: f32 = 2.0;
fn volumeFront(pixel: vec2f, depth: f32, behind: bool) -> vec4f {
  let size = ceil(frame.viewport.xy / VOLUME_DIVISOR);
  let p = vec2i(clamp(pixel * size * frame.viewport.zw, vec2f(0.0), size - 1.0));
  let bounds = textureLoad(volumeInterval, p, 0).xy;
  let front = -bounds.x;
  let back = bounds.y;
  if (back <= front) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let whole = textureLoad(volumeCoverage, p, 0);
  let frontFraction = clamp((depth - front) / (back - front), 0.0, 1.0);
  let fraction = select(frontFraction, 1.0 - frontFraction, behind);
  let transmit = pow(max(1.0 - whole.a, 1e-6), fraction);
  let scatter = select(fraction, (1.0 - transmit) / max(whole.a, 1e-6), whole.a > 1e-5);
  return vec4f(whole.rgb * scatter, transmit);
}
fn volumeSegment(color: vec3f, pixel: vec2f, depth: f32, behind: bool) -> vec3f {
  let segment = volumeFront(pixel, depth, behind);
  return color * segment.a + segment.rgb;
}
`;

/** Wrap the completed glass fragment colour, after the fog variant has applied surface fog. */
export function volumeGlassWgsl(text: string, fog: boolean): string {
  const opaque = 'vec4f(shadeSurface(in, s), 1.0)';
  const blended = 'vec4f(shadeSurface(in, s) * s.alpha, s.alpha)';
  const background = 'if (display) { background = linearizeGlassColor(background); }';
  const edits: (readonly [string, string, number])[] = [
    [background, `${background}\n  background = volumeSegment(background, pixel, eyeDepth(in.clip.z), true);`, 1],
    ['fn refractedColor(', `${bindingsWgsl(3, VOLUME_FADE_GROUP)}\n${VOLUME_TRANSPORT_WGSL}
fn volumeForeground(color: vec4f, clip: vec4f) -> vec4f {
  if (color.a <= 0.0) { return color; }
  return vec4f(volumeSegment(color.rgb / color.a, clip.xy, eyeDepth(clip.z), false) * color.a, color.a);
}

fn refractedColor(`, 1],
  ];
  for (const [c, count] of [[opaque, 2], [blended, 1]] as const) {
    const color = fog ? `applyFog(${c}, in.clip)` : c;
    edits.push([`return ${color};`, `return volumeForeground(${color}, in.clip);`, count]);
  }
  return editText(text, edits, 'volume glass');
}

/** Surface blending uses front-scattered light; additive blending only attenuates. */
export function volumeFadeWgsl(text: string, fog: boolean, additive: boolean): string {
  const color = additive ? 'vec4f(shadeSurface(in, s) * s.alpha, 0.0)' : 'vec4f(shadeSurface(in, s) * s.alpha, s.alpha)';
  const result = fog ? `applyFog(${color}, in.clip)` : color;
  return editText(text, [
    [`return ${result};`, `return volumeFade(${result}, in.clip);`, 1],
  ], 'volume fade') + particleVolumeTransport();
}

export function volumeParticleWgsl(text: string): string {
  const end = 'if (FOG && !DISPLAY_COLOR) { c = applyFog(c, in.clip); }\n  return c;';
  return editText(text, [[end, `${editText(end, [['return c;', 'return volumeFade(c, in.clip);', 1]], 'particle volume return')}`, 2]], 'particle volume fade')
    + particleVolumeTransport();
}

function particleVolumeTransport(): string {
  return `
${bindingsWgsl(3, VOLUME_FADE_GROUP)}
${VOLUME_TRANSPORT_WGSL}
fn volumeFade(color: vec4f, clip: vec4f) -> vec4f {
  let segment = volumeFront(clip.xy, eyeDepth(clip.z), false);
  return vec4f(color.rgb * segment.a + segment.rgb * color.a, color.a);
}
`;
}

import { editText } from '../../shaders/edit-text.ts';
import { GL_READ, QUAD_FRAGMENT, QUAD_VERTEX } from './quad-gl-shaders.ts';

export interface GlQuadRead2D {
  readonly head: string;
  readonly sample: string;
  readonly glow: string;
}

export function quadVertex(emission: boolean): string {
  return emission ? editText(QUAD_VERTEX, [
    ['layout(location = 3) in vec4 tint;', 'layout(location = 3) in vec4 tint;\nlayout(location = 4) in float emission;\nflat out float glow;', 1],
    ['color = tint;', 'color = tint;\n  glow = emission;', 1],
  ], 'WebGL 2 emissive quad vertex') : QUAD_VERTEX;
}

export function quadFragment(emission: boolean, read?: GlQuadRead2D, sdrBloom = false): string {
  let text = QUAD_FRAGMENT;
  if (emission) text = editText(text, [['flat in vec4 color;', 'flat in vec4 color;\nflat in float glow;', 1]], 'WebGL 2 quad emission input');
  if (sdrBloom) text = editText(text, [
    ['out vec4 fragColor;', 'layout(location = 0) out vec4 fragColor;\nlayout(location = 1) out vec4 bloomEmission;', 1],
  ], 'WebGL 2 SDR quad outputs');
  if (read) text = editText(text, [
    ['vec4 c=readQuad();', read.sample, 1],
    [GL_READ, read.head, 1],
  ], 'WebGL 2 quad colour read');
  if (!read && !emission && !sdrBloom) return text;
  const strength = emission ? `glow${read?.glow ?? ''}` : '0.0';
  // A custom read supplies straight alpha. The stock sampler already multiplied by coverage.
  const rgb = read ? 'c.rgb * c.a' : 'c.rgb';
  const color = `fragColor = vec4(${rgb}${emission ? ` * (1.0 + ${strength})` : ''}, c.a);`;
  const output = sdrBloom ? `${color}\n  bloomEmission = vec4(${rgb} * ${strength}, c.a);` : color;
  return editText(text, [['fragColor=c;', output, 1]], 'WebGL 2 quad emission output');
}

// The 2D quad program's GLSL on WebGL 2: the stock texture read here, a colour map's or a sprite hook's read from
// variants-gl.ts, which loads with the engine or scene that declares one.

export function quadVertex(emission: boolean): string {
  return /* glsl */ `#version 300 es
layout(location = 0) in vec4 originAndX;
layout(location = 1) in vec4 yAndUv;
layout(location = 2) in vec2 uvSize;
layout(location = 3) in vec4 tint;${emission ? '\nlayout(location = 4) in float emission;\nflat out float glow;' : ''}
uniform vec4 camera;
out vec2 uv;
flat out vec4 color;

const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));

void main() {
  vec2 corner = corners[gl_VertexID];
  vec2 world = originAndX.xy + originAndX.zw * corner.x + yAndUv.xy * corner.y;
  gl_Position = vec4(world * camera.xy + camera.zw, 0.0, 1.0);
  uv = yAndUv.zw + uvSize * corner;
  color = tint;${emission ? '\n  glow = emission;' : ''}
}
`;
}

/** What a quad's fragment reads: its declarations, the statement that sets `c`, and the factor on its emission. */
export interface GlQuadRead2D {
  readonly head: string;
  readonly sample: string;
  readonly glow: string;
}

const TEXTURE_READ: GlQuadRead2D = { head: 'uniform highp sampler2D source;', sample: 'vec4 c = texture(source, uv) * color;', glow: '' };

export function quadFragment(emission: boolean, read = TEXTURE_READ, sdrBloom = false): string {
  const strength = emission ? `glow${read.glow}` : '0.0';
  return /* glsl */ `#version 300 es
precision highp float;
${read.head}
in vec2 uv;
flat in vec4 color;${emission ? '\nflat in float glow;' : ''}
${sdrBloom ? 'layout(location = 0) out vec4 fragColor;\nlayout(location = 1) out vec4 bloomEmission;' : 'out vec4 fragColor;'}

void main() {
  ${read.sample}
  fragColor = vec4(c.rgb * c.a${emission ? ` * (1.0 + ${strength})` : ''}, c.a);${sdrBloom ? `\n  bloomEmission = vec4(c.rgb * c.a * ${strength}, c.a);` : ''}
}
`;
}

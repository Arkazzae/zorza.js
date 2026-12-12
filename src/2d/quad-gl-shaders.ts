// Stock WebGL 2 sprite shaders. Optional shader composition loads with the variant renderer.
export const QUAD_VERTEX: string = /* glsl */ `#version 300 es
layout(location = 0) in vec4 originAndX;
layout(location = 1) in vec4 yAndUv;
layout(location = 2) in vec2 uvSize;
layout(location = 3) in vec4 tint;
uniform vec4 camera;
out vec2 uv;
flat out vec4 color;

const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));

void main() {
  vec2 corner = corners[gl_VertexID];
  vec2 world = originAndX.xy + originAndX.zw * corner.x + yAndUv.xy * corner.y;
  gl_Position = vec4(world * camera.xy + camera.zw, 0.0, 1.0);
  uv = yAndUv.zw + uvSize * corner;
  color = tint;
}
`;

export const QUAD_FRAGMENT: string = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source;
in vec2 uv;
flat in vec4 color;
out vec4 fragColor;

void main() {
  vec4 c = texture(source, uv) * color;
  fragColor = vec4(c.rgb * c.a, c.a);
}
`;

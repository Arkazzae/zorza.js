// The GLSL ES 3.00 twins of shaders/outline.wgsl.ts (src/render/gl/outline-pass.ts). The mask is drawn with the shadow
// depth programs, whose clip y is negated, so its first row is the view's top; the scene depth's first row is the
// view's bottom, and the canvas counts rows upwards too.

import { GLSL_HEADER } from './common.glsl.ts';

export const OUTLINE_VERTEX_GLSL: string = `${GLSL_HEADER}
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const OUTLINE_ID_GLSL: string = `${GLSL_HEADER}
uniform float setId;
out vec4 color;
void main() {
  color = vec4(setId);
}
`;

export const OUTLINE_ROW_GLSL: string = `${GLSL_HEADER}
// Radius, the view's width and height, 1 when the scene depth is read.
uniform vec4 info;
// The scene depth's rectangle in use, then the relative and absolute margins of the hidden test.
uniform vec4 margin;
// Width and hidden opacity of each set.
uniform vec4 line[8];
uniform sampler2D ids;
uniform sampler2D maskDepth;
uniform sampler2D sceneDepth;
out vec4 color;

float hidden(ivec2 q) {
  if (info.w == 0.0) { return 0.0; }
  float m = texelFetch(maskDepth, q, 0).r;
  vec2 size = margin.xy;
  vec2 at = (vec2(q) + 0.5) / info.yz * size;
  ivec2 last = ivec2(size) - ivec2(1);
  ivec2 c = ivec2(int(at.x), int(size.y - at.y));
  float far = texelFetch(sceneDepth, clamp(c, ivec2(0), last), 0).r;
  for (int i = 0; i < 4; i++) {
    ivec2 d = (i < 2 ? ivec2(1, 0) : ivec2(0, 1)) * ((i & 1) == 1 ? -1 : 1);
    far = min(far, texelFetch(sceneDepth, clamp(c + d, ivec2(0), last), 0).r);
  }
  return far > m + m * margin.z + margin.w ? 1.0 : 0.0;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int radius = int(info.x);
  int width = int(info.y);
  float best = 0.0;
  vec3 found = vec3(0.0);
  ivec2 seed = ivec2(0);
  for (int dx = -radius; dx <= radius; dx++) {
    ivec2 q = ivec2(p.x + dx, p.y);
    if (q.x < 0 || q.x >= width) { continue; }
    int id = int(texelFetch(ids, q, 0).r * 255.0 + 0.5);
    if (id == 0) { continue; }
    float reach = line[id - 1].x + 0.5;
    float cost = float(dx * dx) - reach * reach;
    if (cost < best) {
      best = cost;
      found = vec3(float(abs(dx)) / 255.0, float(id) / 255.0, 0.0);
      seed = q;
    }
  }
  if (found.y != 0.0) { found.z = hidden(seed); }
  color = vec4(found, 1.0);
}
`;

export const OUTLINE_GLSL: string = `${GLSL_HEADER}
// Radius, the view's width and height.
uniform vec4 info;
// The view's left edge and its top edge counted from the canvas's bottom.
uniform vec2 origin;
uniform vec4 tint[8];
uniform vec4 line[8];
uniform sampler2D ids;
uniform sampler2D rows;
out vec4 color;
void main() {
  ivec2 p = ivec2(int(floor(gl_FragCoord.x - origin.x)), int(floor(origin.y - gl_FragCoord.y)));
  ivec2 size = ivec2(info.yz);
  if (p.x < 0 || p.y < 0 || p.x >= size.x || p.y >= size.y || texelFetch(ids, p, 0).r != 0.0) { discard; }
  int radius = int(info.x);
  float best = 0.0;
  int id = 0;
  float hidden = 0.0;
  for (int dy = -radius; dy <= radius; dy++) {
    ivec2 q = ivec2(p.x, p.y + dy);
    if (q.y < 0 || q.y >= size.y) { continue; }
    vec4 r = texelFetch(rows, q, 0);
    int set = int(r.g * 255.0 + 0.5);
    if (set == 0) { continue; }
    float dx = floor(r.r * 255.0 + 0.5);
    float reach = line[set - 1].x + 0.5;
    float cost = dx * dx + float(dy * dy) - reach * reach;
    if (cost < best) { best = cost; id = set; hidden = r.b; }
  }
  if (id == 0) { discard; }
  vec4 c = tint[id - 1];
  float a = c.a * (hidden > 0.5 ? line[id - 1].y : 1.0);
  color = vec4(c.rgb * a, a);
}
`;

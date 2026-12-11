// The GLSL twin of shape-webgpu-shaders.ts, drawn by the WebGL 2 renderer: the same inputs, geometry and coverage.
export const SHAPE_GL_VERTEX: string = /* glsl */ `#version 300 es
precision highp float;
uniform vec4 uCamera;
uniform float uPixelWorld;
layout(location = 0) in vec4 geometry;
layout(location = 1) in vec4 style;
layout(location = 2) in vec4 tint;
out vec2 vLocal;
flat out vec2 vExtent;
flat out vec4 vStyle;
flat out vec4 vTint;

const vec2 corners[6] = vec2[6](
  vec2(-1, -1), vec2(1, -1), vec2(-1, 1),
  vec2(-1, 1), vec2(1, -1), vec2(1, 1)
);

void main() {
  int kind = int(style.y) & 7;
  float width = style.x > 0.0 ? style.x : uPixelWorld;
  float stroke = width * 0.5;
  vec2 center = geometry.xy;
  vec2 axis = vec2(1.0, 0.0);
  vec2 extent = vec2(geometry.z);
  vec2 bounds = extent;
  float head = 0.0;
  if (kind < 4) {
    vec2 edge = geometry.zw - geometry.xy;
    float segmentLength = length(edge);
    if (segmentLength > 0.0) axis = edge / segmentLength;
    center += edge * 0.5;
    extent = vec2(segmentLength * 0.5, stroke);
    bounds = vec2(extent.x + stroke, stroke);
    if (kind == 3 && segmentLength > 0.0) {
      head = min(segmentLength, style.z > 0.0 ? style.z : width * 3.0);
      bounds.y = max(stroke, head * 0.5);
    }
  } else if (kind == 5) {
    bounds += stroke;
  } else if (kind == 6) {
    extent = geometry.zw * 0.5;
    center += extent;
    bounds = extent + stroke;
  }
  vLocal = (bounds + uPixelWorld) * corners[gl_VertexID];
  vec2 world = center + axis * vLocal.x + vec2(-axis.y, axis.x) * vLocal.y;
  gl_Position = vec4(world * uCamera.xy + uCamera.zw, 0.0, 1.0);
  vExtent = extent;
  vStyle = vec4(stroke, style.y, head, style.w);
  vTint = tint;
}
`;

export const SHAPE_GL_FRAGMENT: string = /* glsl */ `#version 300 es
precision highp float;
uniform float uPixelWorld;
in vec2 vLocal;
flat in vec2 vExtent;
flat in vec4 vStyle;
flat in vec4 vTint;
out vec4 outColor;

float boxDistance(vec2 p, vec2 halfSize) {
  vec2 d = abs(p) - halfSize;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

float arrowDistance(vec2 p, float halfLength, float stroke, float head) {
  float base = halfLength - head;
  float headHalfWidth = max(stroke, head * 0.5);
  float side = dot(vec2(p.x - halfLength, abs(p.y)), normalize(vec2(headHalfWidth, head)));
  float triangle = max(side, base - p.x);
  float shaftLength = 2.0 * halfLength - head + min(head * 0.5, stroke);
  float shaft = boxDistance(p + vec2(halfLength - shaftLength * 0.5, 0.0), vec2(shaftLength * 0.5, stroke));
  return min(shaft, triangle);
}

void main() {
  int kind = int(vStyle.y) & 7;
  float stroke = vStyle.x;
  float halfLength = vExtent.x;
  vec2 p = vLocal;
  float dist;
  switch (kind) {
    case 2: dist = length(vec2(max(abs(p.x) - halfLength, 0.0), p.y)) - stroke; break;
    case 3:
      dist = vStyle.z > 0.0 ? arrowDistance(p, halfLength, stroke, vStyle.z) : boxDistance(p, vec2(stroke));
      break;
    case 4: dist = length(p) - halfLength; break;
    case 5: dist = abs(length(p) - halfLength) - stroke; break;
    case 6: dist = abs(boxDistance(p, vExtent)) - stroke; break;
    default:
      float cap = kind == 1 || halfLength == 0.0 ? stroke : 0.0;
      dist = boxDistance(p, vec2(halfLength + cap, stroke));
      break;
  }
  float coverage = vStyle.y >= 8.0
    ? (dist <= 0.0 ? 1.0 : 0.0)
    : clamp(0.5 - dist / uPixelWorld, 0.0, 1.0);
  float alpha = vTint.a * coverage;
  outColor = vec4(vTint.rgb * (1.0 + vStyle.w) * alpha, alpha);
}
`;

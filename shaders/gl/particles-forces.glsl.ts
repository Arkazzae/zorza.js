// The forces on particles on WebGL 2: the GLSL ES 3.00 text of shaders/particles-forces.wgsl.ts, over a particle
// vertex stage (particles.glsl.ts).

import { editText } from '../edit-text.ts';

const FORCES = `
uniform vec4 forces[8];

// particles-forces.wgsl.ts applyForce.
vec3 applyForce(vec3 p, vec4 a, vec4 b, float age) {
  vec3 d = p - a.xyz;
  float d2 = dot(d, d);
  float r2 = a.w * a.w;
  if (d2 >= r2) { return p; }
  float q = 1.0 - d2 / r2;
  float amount = q * q * b.w;
  if (dot(b.xyz, b.xyz) > 0.5) {
    float c = cos(amount * age);
    float s = sin(amount * age);
    return a.xyz + d * c + cross(b.xyz, d) * s + b.xyz * (dot(b.xyz, d) * (1.0 - c));
  }
  vec3 n = vec3(0.0, 1.0, 0.0);
  float gap = sqrt(d2);
  if (d2 > 1e-12) { n = d / gap; }
  return p + n * max(amount, -gap);
}

vec3 forced(vec3 p, float age) {
  vec3 at = p;
  for (int i = 0; i < 4; i++) { at = applyForce(at, forces[2 * i], forces[2 * i + 1], age); }
  return at;
}
`;

export function particleForceVertexGlsl(vertex: string): string {
  const step = '  if (!m.alive) { dead(); return; }\n';
  return editText(vertex, [
    ['\nvoid dead() {', `\n${FORCES}\nvoid dead() {`, 1],
    [step, `${step}  m.pos = forced(m.pos, age);\n`, 1],
  ], 'particle forces vertex');
}

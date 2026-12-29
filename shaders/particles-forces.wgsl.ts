// The forces on particles (src/fx/particle-forces.ts): the particle module (particles.wgsl.ts, or the lit one over
// it) with the position of a particle's age moved by up to four pushes and swirls, before anything reads it: the
// billboard, the lamps and the sun, the soft fade and the volume in front all take the moved position.

// Its one run-time import is edit-text.ts: the binding is written out, since importing bindings.ts here makes a bundler
// split a file off the start of pages without particles.
import { editText } from './edit-text.ts';
import type { BindingDef } from '../src/render/bindings.ts';

/** Group 1, binding 7, of kinds with forces: the scene's four. */
export const PARTICLE_FORCE_BINDING: BindingDef = {
  binding: 7, wgsl: 'var<uniform> forces: array<vec4f, 8>', visibility: 1, entry: { buffer: { type: 'uniform' } },
};

/** One force on a particle at p of this age (the CPU twin: examples/particle-lights-check/twin.ts). */
export const PARTICLE_FORCE_WGSL: string = /* wgsl */ `
// a: the centre and the reach. b: the swirl's unit axis, zero for a push, and the strength.
fn applyForce(p: vec3f, a: vec4f, b: vec4f, age: f32) -> vec3f {
  let d = p - a.xyz;
  let d2 = dot(d, d);
  let r2 = a.w * a.w;
  if (d2 >= r2) { return p; }
  let q = 1.0 - d2 / r2;
  let amount = q * q * b.w;
  if (dot(b.xyz, b.xyz) > 0.5) {
    // Rodrigues' rotation of d round the axis.
    let c = cos(amount * age);
    let s = sin(amount * age);
    return a.xyz + d * c + cross(b.xyz, d) * s + b.xyz * (dot(b.xyz, d) * (1.0 - c));
  }
  var n = vec3f(0.0, 1.0, 0.0);
  let gap = sqrt(d2);
  if (d2 > 1e-12) { n = d / gap; }
  // A pull ends at the centre, not beyond it.
  return p + n * max(amount, -gap);
}
`;

const FORCED = /* wgsl */ `
fn forced(p: vec3f, age: f32) -> vec3f {
  var at = p;
  for (var i = 0u; i < 4u; i++) { at = applyForce(at, forces[2u * i], forces[2u * i + 1u], age); }
  return at;
}
`;

/** `text`, a particle module, with the forces. */
export function particlesForcesWgsl(text: string): string {
  const step = '  let m = particleMotion(a.xyz, b.xyz, age, h5);\n  if (!m.alive) { return dead(); }\n';
  return editText(text, [
    ['@vertex\n', `@group(1) @binding(${PARTICLE_FORCE_BINDING.binding}) ${PARTICLE_FORCE_BINDING.wgsl};\n${PARTICLE_FORCE_WGSL}${FORCED}\n@vertex\n`, 1],
    [step, '  var m = particleMotion(a.xyz, b.xyz, age, h5);\n  if (!m.alive) { return dead(); }\n  m.pos = forced(m.pos, age);\n', 1],
  ], 'particle forces');
}

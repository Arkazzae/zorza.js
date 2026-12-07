// Particles (ARCHITECTURE §18): camera-facing or velocity-aligned billboards whose motion is computed in closed
// form in the vertex shader from a spawn record, so a live particle costs no JavaScript. One module for every kind
// of emitter; a kind's features are pipeline-overridable constants (src/fx/particle-gpu.ts names the pipeline after
// them), so a kind pays for nothing it does not use.
//
// A particle is two vec4 of its kind's record buffer: (start position, spawn time) and (start velocity, seed bits),
// written once by the CPU when it is spawned (src/fx/particles.ts). Everything else comes from the kind's parameter
// block and from randoms the seed hashes to, the same chain src/fx/particle-motion.ts runs on the CPU: lifetime,
// size, rotation, spin, the first sprite frame and the turbulence phases. The records of an emitter are a ring of
// `capacity` particles at slot × capacity; its draw names instances slot × 2·capacity + (tail mod capacity) onward,
// so instance_index alone finds the slot and the ring position across the wrap, and a draw needs no per-emitter
// binding. A sorted kind reads the ring position from `order`, which the CPU sorts far to near.
//
// Output is premultiplied for the engine's one blend state (one, one-minus-src-alpha; ARCHITECTURE §20): a
// premultiplied particle hides alpha of what lies behind it, an additive one returns alpha 0 and only adds light,
// and fog (shaders/fog.wgsl.ts) then gives §17's algebra for both. The soft entry point fades a particle where it
// nears the scene depth of part A of a split main pass (§20, Frame slots), which only tiers with scene depth have.

import { FrameFogStruct } from '../src/render/frame-uniforms.ts';
import { LIGHTS_WGSL } from '../src/render/lights.ts';
import { FRAME_GROUP, bindingsWgsl, type BindingDef } from '../src/render/bindings.ts';
import { defineStruct } from '../src/render/struct-layout.ts';
import { FOG_WGSL } from './fog.wgsl.ts';
import { VIEW_WGSL } from './view.wgsl.ts';
import { DISPLAY_SURFACE_WGSL } from './post-tonemap.wgsl.ts';

// GPUShaderStage values (literals so this module loads in Node).
const VERTEX = 1;
const FRAGMENT = 2;

/** Floats per particle record: (start position, spawn time), (start velocity, seed bits). */
export const PARTICLE_RECORD_FLOATS = 8;
/** Samples of the colour and size curves over a particle's life (linear between samples). */
export const CURVE_SAMPLES = 32;

/** A kind's parameter block (group 1, binding 1), written once when the scene is built. */
export const ParticleKindStruct = defineStruct('ParticleKind', [
  // xyz acceleration (m/s²), w linear drag (1/s)
  ['gravity', 'vec4f'],
  // x shortest lifetime, y longest − shortest (s), z additive share (1: adds light only, 0: premultiplied), w soft fade distance (m)
  ['life', 'vec4f'],
  // x smallest size, y largest − smallest (m), z stretch along the velocity (s), w unused
  ['size', 'vec4f'],
  // x first rotation, y its range (rad), z spin, w its range (rad/s)
  ['spin', 'vec4f'],
  // x ground height (m), y restitution, z friction (share of the horizontal speed kept per bounce), w unused
  ['ground', 'vec4f'],
  // x columns, y rows, z frames, w frames per second (0: the frames once over the life)
  ['sheet', 'vec4f'],
  // x turbulence amplitude (m), y its angular frequency (rad/s), zw unused
  ['turbulence', 'vec4f'],
  // x capacity per emitter, y 2 · capacity, z 1 when the first sprite frame is random, w unused
  ['ring', 'vec4u'],
  // colour over life (linear RGB, may exceed 1; straight alpha), CURVE_SAMPLES samples
  ['colors', 'vec4f', CURVE_SAMPLES],
  // size factor over life, CURVE_SAMPLES samples, four per vec4
  ['sizes', 'vec4f', CURVE_SAMPLES / 4],
]);

/** The scene's particle clock (group 1, binding 2), written every frame. */
export const ParticleFrameStruct = defineStruct('ParticleFrame', [
  // x the clock modulo the period (s), y the period, zw unused
  ['now', 'vec4f'],
]);

/** Group 1 of every particle pipeline: one bind group per kind. */
export const PARTICLE_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var<storage, read> records: array<vec4f>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
  { binding: 1, wgsl: 'var<uniform> kind: ParticleKind', visibility: VERTEX | FRAGMENT, entry: { buffer: { type: 'uniform' } } },
  { binding: 2, wgsl: 'var<uniform> pframe: ParticleFrame', visibility: VERTEX, entry: { buffer: { type: 'uniform' } } },
  { binding: 3, wgsl: 'var spriteTex: texture_2d<f32>', visibility: FRAGMENT, entry: { texture: { sampleType: 'float', viewDimension: '2d' } } },
  { binding: 4, wgsl: 'var spriteSampler: sampler', visibility: FRAGMENT, entry: { sampler: { type: 'filtering' } } },
  // Sorted kinds: the ring positions of each emitter's live particles far to near; a 16-byte stand-in for the others.
  { binding: 5, wgsl: 'var<storage, read> order: array<u32>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } } },
];

/** Group 2 of the soft pipelines: the single-sampled depth of part A (targets.ts sceneDepthView). */
export const PARTICLE_DEPTH_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var sceneDepth: texture_depth_2d', visibility: FRAGMENT, entry: { texture: { sampleType: 'depth', viewDimension: '2d' } } },
];

/** Values of the GROUND constant. */
export const GROUND_NONE = 0;
export const GROUND_KILL = 1;
export const GROUND_BOUNCE = 2;

/** The overridable constants of each stage (a stage is given only those it reads). */
export const PARTICLE_VERTEX_CONSTANTS = ['SORTED', 'VELOCITY', 'SHEET', 'GROUND', 'DRAG', 'TURBULENCE', 'LIT'] as const;
export const PARTICLE_FRAGMENT_CONSTANTS = ['TEXTURED', 'LIT', 'FOG'] as const;

/** The group-0 bindings the module reads: the frame block, the lights and the scene's ambient cube (lit kinds). */
const FRAME_BINDINGS = FRAME_GROUP.filter(b => b.binding === 0 || b.binding === 1 || b.binding === 5 || b.binding === 10);

/**
 * The particle motion and the seed's random chain, shared word for word by the shader and its tests (the tests
 * translate this text to JavaScript and compare it with src/fx/particle-motion.ts).
 */
export const PARTICLE_MOTION_WGSL: string = /* wgsl */ `
// PCG hash (Jarcho, Olano: Hash Functions for GPU Rendering, 2020); exact in u32 arithmetic on the CPU too.
fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

// A uniform number in [0, 1) from the top 24 bits of a hash: exact in f32.
fn unit(h: u32) -> f32 {
  return f32(h >> 8u) * (1.0 / 16777216.0);
}

struct Motion {
  pos: vec3f,
  vel: vec3f,
  alive: bool,
}

// S = (1 − e^(−x)) / x and R = (1 − S) / x, x = k·t: under drag k, x(t) = p0 + v0·t·S + g·t²·R and
// v(t) = v0·e^(−x) + g·t·S, which hold at every k, 0 included (S = 1, R = 1/2: the parabola), and never divide by k.
// Below x = 0.5 their Taylor series (to x¹² and x¹¹), where 1 − e^(−x) and 1 − S lose digits; above it the closed forms.
fn dragShares(x: f32) -> vec2f {
  if (x < 0.5) {
    let r = 0.5 - x * (1.0 / 6.0 - x * (1.0 / 24.0 - x * (1.0 / 120.0 - x * (1.0 / 720.0 - x * (1.0 / 5040.0 - x * (1.0 / 40320.0
      - x * (1.0 / 362880.0 - x * (1.0 / 3628800.0 - x * (1.0 / 39916800.0 - x * (1.0 / 479001600.0 - x * (1.0 / 6227020800.0)))))))))));
    return vec2f(1.0 - x * r, r);
  }
  let s = (1.0 - exp(-x)) / x;
  return vec2f(s, (1.0 - s) / x);
}

// Under a constant acceleration g and linear drag k: v' = g − k·v. Without drag the parabola.
fn flight(p0: vec3f, v0: vec3f, t: f32) -> Motion {
  var m: Motion;
  m.alive = true;
  let g = kind.gravity.xyz;
  if (DRAG) {
    let x = kind.gravity.w * t;
    let sr = dragShares(x);
    m.pos = p0 + v0 * (t * sr.x) + g * (t * t * sr.y);
    m.vel = v0 * exp(-x) + g * (t * sr.x);
  } else {
    m.pos = p0 + v0 * t + 0.5 * g * (t * t);
    m.vel = v0 + g * t;
  }
  return m;
}

// Bounces on the ground plane y = height with restitution e and friction mu (drag 0, so each hop is a parabola):
// the first impact at t1, then hops whose durations form a geometric series of ratio e, so the hop that holds the
// time and the distance covered before it are closed forms; after the last hop (the series' sum) the particle rests.
fn bounce(p0: vec3f, v0: vec3f, t: f32) -> Motion {
  var m = flight(p0, v0, t);
  let h = kind.ground.x;
  let e = kind.ground.y;
  let mu = kind.ground.z;
  let G = -kind.gravity.y;
  let y0 = p0.y - h;
  if (y0 < 0.0) { return m; }
  var t1 = 3.0e38;
  if (G > 0.0) {
    t1 = (v0.y + sqrt(max(v0.y * v0.y + 2.0 * G * y0, 0.0))) / G;
  } else if (v0.y < 0.0) {
    t1 = y0 / -v0.y;
  }
  if (t < t1) { return m; }
  let hit = flight(p0, v0, t1);
  let u0 = -hit.vel.y;
  let vh = hit.vel.xz;
  let tau = t - t1;
  var xz = hit.pos.xz;
  var y = h;
  var vel = vec3f(0.0);
  if (G <= 0.0) {
    // No gravity: one bounce, then a straight line.
    xz += vh * (mu * tau);
    y = h + e * u0 * tau;
    vel = vec3f(vh.x * mu, e * u0, vh.y * mu);
  } else {
    let T1 = 2.0 * e * u0 / G;
    let q = 1.0 - tau * (1.0 - e) / max(T1, 1e-30);
    // Restitution is at most 0.95 and friction at most 1 (src/fx/particle-kinds.ts), so mu · e < 1.
    let me = mu * e;
    if (e < 1e-3 || T1 < 1e-6) {
      // No hop: it stays where it landed.
    } else if (q <= 0.0) {
      // Every hop is over: it rests where the series of hops ends.
      xz += vh * (mu * T1 / (1.0 - me));
    } else {
      // n hops are over; the next one started s ago. pow is exp2(y · log2(x)): its bases are kept above 0.
      let n = floor(log(q) / log(e));
      let en = pow(e, n);
      let s = tau - T1 * (1.0 - en) / (1.0 - e);
      let u = u0 * e * en;
      let done = (1.0 - pow(max(me, 1e-30), n)) / (1.0 - me);
      let mun1 = pow(max(mu, 1e-30), n + 1.0);
      xz += vh * (mu * T1 * done + mun1 * s);
      y = h + u * s - 0.5 * G * s * s;
      vel = vec3f(vh.x * mun1, u - G * s, vh.y * mun1);
    }
  }
  m.pos = vec3f(xz.x, max(y, h), xz.y);
  m.vel = vel;
  return m;
}

// Where a particle spawned at p0 with velocity v0 is at age t; h5 seeds the turbulence phases.
fn particleMotion(p0: vec3f, v0: vec3f, t: f32, h5: u32) -> Motion {
  var m: Motion;
  if (GROUND == ${GROUND_BOUNCE}u) { m = bounce(p0, v0, t); } else { m = flight(p0, v0, t); }
  if (GROUND == ${GROUND_KILL}u && m.pos.y < kind.ground.x) { m.alive = false; }
  if (TURBULENCE) {
    // A sinusoidal wander per axis that starts at 0 at spawn, with phases from the seed.
    let h6 = pcg(h5);
    let h7 = pcg(h6);
    let phase = 6.2831853 * vec3f(unit(h5), unit(h6), unit(h7));
    let w = kind.turbulence.y;
    let a = kind.turbulence.x;
    m.pos += a * (sin(w * t + phase) - sin(phase));
    m.vel += a * w * cos(w * t + phase);
  }
  return m;
}
`;

const WGSL: string = /* wgsl */ `
${FrameFogStruct.wgsl}
${LIGHTS_WGSL}
${ParticleKindStruct.wgsl}
${ParticleFrameStruct.wgsl}
${bindingsWgsl(0, FRAME_BINDINGS)}
${bindingsWgsl(1, PARTICLE_GROUP)}
${bindingsWgsl(2, PARTICLE_DEPTH_GROUP)}
${VIEW_WGSL}
${FOG_WGSL}
${DISPLAY_SURFACE_WGSL}

// A sorted kind reads ring positions from order[]; the others draw their ring in spawn order.
override SORTED: bool = false;
// Billboards stretched along the velocity instead of facing the camera.
override VELOCITY: bool = false;
// A sprite sheet: the texture holds kind.sheet.x × kind.sheet.y frames.
override SHEET: bool = false;
// ${GROUND_NONE}: no ground; ${GROUND_KILL}: a particle dies below kind.ground.x; ${GROUND_BOUNCE}: it bounces there.
override GROUND: u32 = 0u;
override DRAG: bool = false;
override TURBULENCE: bool = false;
// Ambient light from the scene's ambient cube (the environment and the hemisphere) and the first directional light, per fragment.
override LIT: bool = false;
// A sprite texture; without one, a round soft dot.
override TEXTURED: bool = false;
override FOG: bool = false;
override DISPLAY_COLOR: bool = false;

${PARTICLE_MOTION_WGSL}

struct VsOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  // Colour over life: linear RGB and straight alpha.
  @location(1) color: vec4f,
  // The corner in [−1, 1]² (the soft dot of untextured kinds).
  @location(2) corner: vec2f,
  // Lit kinds: a normal bent from the view direction towards the corner, so a billboard shades like a ball.
  @location(3) normal: vec3f,
}

fn curveColor(t: f32) -> vec4f {
  let x = clamp(t, 0.0, 1.0) * ${CURVE_SAMPLES - 1}.0;
  let i = min(u32(x), ${CURVE_SAMPLES - 2}u);
  return mix(kind.colors[i], kind.colors[i + 1u], x - f32(i));
}

fn curveSize(t: f32) -> f32 {
  let x = clamp(t, 0.0, 1.0) * ${CURVE_SAMPLES - 1}.0;
  let i = min(u32(x), ${CURVE_SAMPLES - 2}u);
  let j = i + 1u;
  return mix(kind.sizes[i >> 2u][i & 3u], kind.sizes[j >> 2u][j & 3u], x - f32(i));
}

fn dead() -> VsOut {
  var out: VsOut;
  // Every corner at one point outside the clip volume: no fragment.
  out.clip = vec4f(0.0, 0.0, 2.0, 1.0);
  return out;
}

@vertex
fn vs_particle(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  let cap = kind.ring.x;
  let slot = ii / kind.ring.y;
  let local = ii - slot * kind.ring.y;
  var ring = select(local, local - cap, local >= cap);
  if (SORTED) { ring = order[slot * cap + local]; }
  let r = (slot * cap + ring) * 2u;
  let a = records[r];
  let b = records[r + 1u];
  var age = pframe.now.x - a.w;
  if (age < 0.0) { age += pframe.now.y; }
  let h0 = pcg(bitcast<u32>(b.w));
  let h1 = pcg(h0);
  let h2 = pcg(h1);
  let h3 = pcg(h2);
  let h4 = pcg(h3);
  let h5 = pcg(h4);
  let life = kind.life.x + kind.life.y * unit(h0);
  if (age >= life) { return dead(); }
  let m = particleMotion(a.xyz, b.xyz, age, h5);
  if (!m.alive) { return dead(); }
  let t = age / life;
  let half = 0.5 * (kind.size.x + kind.size.y * unit(h1)) * curveSize(t);
  let corner = vec2f(f32(vi & 1u) * 2.0 - 1.0, f32(vi >> 1u) * 2.0 - 1.0);
  // Towards the viewer: the camera position, or the reversed view axis under the orthographic projection.
  let toCam = select(frame.camera.xyz - m.pos, vec3f(frame.view[0][2], frame.view[1][2], frame.view[2][2]), frame.proj[3][3] != 0.0);
  var world: vec3f;
  if (VELOCITY) {
    let speed = length(m.vel);
    let axis = select(vec3f(0.0, 1.0, 0.0), m.vel / speed, speed > 1e-6);
    var side = cross(axis, toCam);
    let sl = length(side);
    side = select(normalize(cross(axis, select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(axis.x) > 0.9))), side / sl, sl > 1e-6);
    let halfLength = half + 0.5 * speed * kind.size.z;
    world = m.pos + side * (corner.x * half) + axis * (corner.y * halfLength);
  } else {
    let right = vec3f(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
    let up = vec3f(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
    let angle = kind.spin.x + kind.spin.y * unit(h2) + (kind.spin.z + kind.spin.w * unit(h3)) * age;
    let c = cos(angle);
    let s = sin(angle);
    let q = vec2f(c * corner.x - s * corner.y, s * corner.x + c * corner.y);
    world = m.pos + (right * q.x + up * q.y) * half;
  }
  var out: VsOut;
  out.clip = frame.viewProj * vec4f(world, 1.0);
  var uv = vec2f(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  if (SHEET) {
    let frames = kind.sheet.z;
    let first = select(0.0, floor(unit(h4) * frames), kind.ring.z != 0u);
    var f = select(min(floor(t * frames), frames - 1.0), floor(age * kind.sheet.w), kind.sheet.w > 0.0);
    f = f + first;
    f = f - frames * floor(f / frames);
    let row = floor(f / kind.sheet.x);
    uv = (vec2f(f - row * kind.sheet.x, row) + uv) / kind.sheet.xy;
  }
  out.uv = uv;
  out.color = curveColor(t);
  out.corner = corner;
  if (LIT) {
    let v = normalize(toCam);
    let d = world - m.pos;
    let dl = length(d);
    out.normal = normalize(v + select(vec3f(0.0), d / dl, dl > 1e-9));
  }
  return out;
}

fn layerScale(layer: u32) -> f32 {
  return frame.layers[layer >> 2u][layer & 3u];
}

// Premultiplied colour of a fragment before soft fading and fog: rgb · a, and a less its additive share.
fn shadeParticle(in: VsOut) -> vec4f {
  var c = in.color;
  if (TEXTURED) {
    c *= textureSample(spriteTex, spriteSampler, in.uv);
  } else {
    let d = 1.0 - min(dot(in.corner, in.corner), 1.0);
    c.a *= d * d;
  }
  if (LIT) {
    let n = normalize(in.normal);
    var light = vec3f(0.0);
    if (frame.time.w > 0.0) {
      light += textureSampleLevel(ambientCube, envSampler, n, 0.0).rgb;
    }
    if (frame.directional.x > 0u) {
      let sun = lights[frame.directional.y];
      // Wrapped Lambert: a translucent puff is lit a little from behind too.
      let w = dot(n, -sun.dir.xyz) * 0.5 + 0.5;
      light += sun.color.rgb * (layerScale(sun.info.y) * w * w * (1.0 / 3.14159265));
    }
    c = vec4f(c.rgb * light, c.a);
  }
  var rgb = c.rgb;
  if (DISPLAY_COLOR) {
    rgb = displaySurface(rgb);
    if (FOG) { rgb = mix(rgb, frame.fog.rgb, fogFactor(in.clip)); }
  }
  let a = max(c.a, 0.0);
  return vec4f(rgb * a, a * (1.0 - kind.life.z));
}

@fragment
fn fs_particle(in: VsOut) -> @location(0) vec4f {
  var c = shadeParticle(in);
  if (FOG && !DISPLAY_COLOR) { c = applyFog(c, in.clip); }
  return c;
}

// Fades the particle out over kind.life.w metres in front of the scene depth of part A (eyeDepth).
@fragment
fn fs_particle_soft(in: VsOut) -> @location(0) vec4f {
  var c = shadeParticle(in);
  let scene = textureLoad(sceneDepth, vec2i(in.clip.xy), 0);
  let gap = eyeDepth(max(scene, 1e-30)) - eyeDepth(max(in.clip.z, 1e-30));
  c *= clamp(gap / kind.life.w, 0.0, 1.0);
  if (FOG && !DISPLAY_COLOR) { c = applyFog(c, in.clip); }
  return c;
}
`;

export default WGSL;

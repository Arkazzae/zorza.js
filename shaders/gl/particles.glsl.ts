// Particles on WebGL 2 (ARCHITECTURE §18): the GLSL ES 3.00 text of shaders/particles.wgsl.ts for src/render/gl/particles.ts.
// A particle is two texels of its kind's RGBA32UI records table (the WGSL record buffer's two vec4, bit for bit: the
// seed bits stay a u32), the kind's parameters a uniform block (ParticleKindStruct, std140 as the WGSL uniform), the
// clock another. The draw of an emitter names its first instance in a uniform (WebGL 2 has no first-instance draw),
// so gl_InstanceID counts from it as WebGPU's instance_index does; the four corners come from gl_VertexID.
//
// The motion is PARTICLE_MOTION_WGSL as the portable hook translator writes it (src/render/gl/wgsl-glsl.ts), kept here
// as text so this module loads no WGSL; test/render/gl-particles.test.ts holds it equal to the translation. Its
// override constants DRAG, TURBULENCE and GROUND are GLSL constants of each program.
//
// Output is premultiplied for the engine's blend (one, one-minus-src-alpha). On the 8-bit profile (RANGE_COMPRESSED)
// the colour is compressed as the forward programs compress it: an additive particle's light after its alpha, a
// premultiplied one's straight colour before it.

import { CURVE_SAMPLES, ParticleFrameStruct, ParticleKindStruct } from '../../src/render/particle-layout.ts';
import { LightStruct } from '../../src/render/lights.ts';
import { glslBlock, glslStruct, glslTableReader } from '../../src/render/gl/struct-glsl.ts';
import { CLIP_GLSL, FOG_GLSL, FRAME_FOG_GLSL, FRAME_GLSL, GLSL_HEADER, TABLE_GLSL, VIEW_GLSL } from './common.glsl.ts';
import TONEMAP_GLSL from './tonemap.glsl.ts';
import { UNIT_PARTICLE_DEPTH, UNIT_PARTICLE_ORDER, UNIT_PARTICLE_RECORDS, UNIT_PARTICLE_SPRITE } from './particle-units.glsl.ts';

// The bindings and units live apart (particle-units.glsl.ts), so the renderer reaches them without this text.
export {
  PARTICLE_CLOCK_BINDING, PARTICLE_KIND_BINDING, PARTICLE_UNITS, UNIT_PARTICLE_DEPTH, UNIT_PARTICLE_ORDER, UNIT_PARTICLE_RECORDS, UNIT_PARTICLE_SPRITE,
} from './particle-units.glsl.ts';

/** The uniform name of each particle unit. */
export const PARTICLE_SAMPLERS: readonly (readonly [string, number])[] = [
  ['records', UNIT_PARTICLE_RECORDS], ['order', UNIT_PARTICLE_ORDER], ['spriteTex', UNIT_PARTICLE_SPRITE], ['sceneDepth', UNIT_PARTICLE_DEPTH],
];

/** What a particle program is specialised for: a kind's features (particle-kinds.ts KindFeatures) and the scene's. */
export interface ParticleGlslOptions {
  readonly sorted: boolean;
  readonly velocity: boolean;
  readonly sheet: boolean;
  /** GROUND_NONE, GROUND_KILL or GROUND_BOUNCE (particle-layout.ts). */
  readonly ground: number;
  readonly drag: boolean;
  readonly turbulence: boolean;
  readonly lit: boolean;
  readonly textured: boolean;
  /** Fog in scene-linear HDR, or with displayColor in display RGB. */
  readonly fog: boolean;
  /** The scene's display-space fog: the colour exposed and tone-mapped here (forward.glsl.ts DISPLAY_COLOR). */
  readonly displayColor: boolean;
  /** Fades the particle out in front of part A's depth (fs_particle_soft). */
  readonly soft: boolean;
  /** The 8-bit scene target (forward.glsl.ts RANGE_COMPRESSED). */
  readonly rangeCompressed: boolean;
  readonly volumeFade?: boolean;
  /** A lit kind's irradiance grid: 0 none, 1 one, 2 a set, 3 probe boxes (particles-lit.glsl.ts). */
  readonly grid?: number;
  /** A lit kind under a sun that casts (particles-lit.glsl.ts). */
  readonly sun?: boolean;
  /** A kind with forces (particles-forces.glsl.ts). */
  readonly forces?: boolean;
}

/** The program's key: one bit per choice (ground takes two). */
export function particleKey(o: ParticleGlslOptions): number {
  return (o.sorted ? 1 : 0) | (o.velocity ? 2 : 0) | (o.sheet ? 4 : 0) | (o.ground << 3) | (o.drag ? 32 : 0) | (o.turbulence ? 64 : 0)
    | (o.lit ? 128 : 0) | (o.textured ? 256 : 0) | (o.fog ? 512 : 0) | (o.displayColor ? 1024 : 0) | (o.soft ? 2048 : 0)
    | (o.rangeCompressed ? 4096 : 0) | (o.volumeFade ? 8192 : 0) | ((o.grid ?? 0) << 14) | (o.sun ? 65536 : 0) | (o.forces ? 131072 : 0);
}

/** PARTICLE_MOTION_WGSL in GLSL: hookGlsl of it, with ParticleKindStruct's uniform `kind` in its environment. */
export const PARTICLE_MOTION_GLSL: string = `
struct Motion {
  vec3 pos;
  vec3 vel;
  bool alive;
};
uint pcg(uint v);
float unit(uint h);
vec2 dragShares(float x);
Motion flight(vec3 p0, vec3 v0, float t);
Motion bounce(vec3 p0, vec3 v0, float t);
Motion particleMotion(vec3 p0, vec3 v0, float t, uint h5);
uint pcg(uint v)
{
  uint state = ((v * 747796405u) + 2891336453u);
  uint word = (((state >> (((state >> (28u & 31u)) + 4u) & 31u)) ^ state) * 277803737u);
  return ((word >> (22u & 31u)) ^ word);
}
float unit(uint h)
{
  return (float((h >> (8u & 31u))) * (1.0 / 16777216.0));
}
vec2 dragShares(float x)
{
  if ((x < 0.5))
  {
    float r = (0.5 - (x * ((1.0 / 6.0) - (x * ((1.0 / 24.0) - (x * ((1.0 / 120.0) - (x * ((1.0 / 720.0) - (x * ((1.0 / 5040.0) - (x * ((1.0 / 40320.0) - (x * ((1.0 / 362880.0) - (x * ((1.0 / 3628800.0) - (x * ((1.0 / 39916800.0) - (x * ((1.0 / 479001600.0) - (x * (1.0 / 6227020800.0)))))))))))))))))))))));
    return vec2((1.0 - (x * r)), r);
  }
  float s = ((1.0 - exp((-x))) / x);
  return vec2(s, ((1.0 - s) / x));
}
Motion flight(vec3 p0, vec3 v0, float t)
{
  Motion m = Motion(vec3(0.0), vec3(0.0), false);
  m.alive = true;
  vec3 g = kind.gravity.xyz;
  if (DRAG)
  {
    float x = (kind.gravity.w * t);
    vec2 sr = dragShares(x);
    m.pos = ((p0 + (v0 * (t * sr.x))) + (g * ((t * t) * sr.y)));
    m.vel = ((v0 * exp((-x))) + (g * (t * sr.x)));
  }
  else
  {
    m.pos = ((p0 + (v0 * t)) + ((0.5 * g) * (t * t)));
    m.vel = (v0 + (g * t));
  }
  return m;
}
Motion bounce(vec3 p0, vec3 v0, float t)
{
  Motion m = flight(p0, v0, t);
  float h = kind.ground.x;
  float e = kind.ground.y;
  float mu = kind.ground.z;
  float G = (-kind.gravity.y);
  float y0 = (p0.y - h);
  if ((y0 < 0.0))
  {
    return m;
  }
  float t1 = 3.0e38;
  if ((G > 0.0))
  {
    t1 = ((v0.y + sqrt(max(((v0.y * v0.y) + ((2.0 * G) * y0)), 0.0))) / G);
  }
  else
  if ((v0.y < 0.0))
  {
    t1 = (y0 / (-v0.y));
  }
  if ((t < t1))
  {
    return m;
  }
  Motion hit = flight(p0, v0, t1);
  float u0 = (-hit.vel.y);
  vec2 vh = hit.vel.xz;
  float tau = (t - t1);
  vec2 xz = hit.pos.xz;
  float y = h;
  vec3 vel = vec3(0.0);
  if ((G <= 0.0))
  {
    xz += (vh * (mu * tau));
    y = (h + ((e * u0) * tau));
    vel = vec3((vh.x * mu), (e * u0), (vh.y * mu));
  }
  else
  {
    float T1 = (((2.0 * e) * u0) / G);
    float q = (1.0 - ((tau * (1.0 - e)) / max(T1, 1e-30)));
    float me = (mu * e);
    if (((e < 1e-3) || (T1 < 1e-6)))
    {
    }
    else
    if ((q <= 0.0))
    {
      xz += (vh * ((mu * T1) / (1.0 - me)));
    }
    else
    {
      float n = floor((log(q) / log(e)));
      float en = pow(e, n);
      float s = (tau - ((T1 * (1.0 - en)) / (1.0 - e)));
      float u = ((u0 * e) * en);
      float done = ((1.0 - pow(max(me, 1e-30), n)) / (1.0 - me));
      float mun1 = pow(max(mu, 1e-30), (n + 1.0));
      xz += (vh * (((mu * T1) * done) + (mun1 * s)));
      y = ((h + (u * s)) - (((0.5 * G) * s) * s));
      vel = vec3((vh.x * mun1), (u - (G * s)), (vh.y * mun1));
    }
  }
  m.pos = vec3(xz.x, max(y, h), xz.y);
  m.vel = vel;
  return m;
}
Motion particleMotion(vec3 p0, vec3 v0, float t, uint h5)
{
  Motion m = Motion(vec3(0.0), vec3(0.0), false);
  if ((GROUND == 2u))
  {
    m = bounce(p0, v0, t);
  }
  else
  {
    m = flight(p0, v0, t);
  }
  if (((GROUND == 1u) && (m.pos.y < kind.ground.x)))
  {
    m.alive = false;
  }
  if (TURBULENCE)
  {
    uint h6 = pcg(h5);
    uint h7 = pcg(h6);
    vec3 phase = (6.2831853 * vec3(unit(h5), unit(h6), unit(h7)));
    float w = kind.turbulence.y;
    float a = kind.turbulence.x;
    m.pos += (a * (sin(((w * t) + phase)) - sin(phase)));
    m.vel += ((a * w) * cos(((w * t) + phase)));
  }
  return m;
}

`;

function defines(o: ParticleGlslOptions): string {
  const d: string[] = [];
  if (o.sorted) d.push('#define SORTED');
  if (o.velocity) d.push('#define VELOCITY');
  if (o.sheet) d.push('#define SHEET');
  if (o.lit) d.push('#define LIT');
  if (o.textured) d.push('#define TEXTURED');
  if (o.fog) d.push('#define FOG');
  if (o.displayColor) d.push('#define DISPLAY_COLOR');
  if (o.soft) d.push('#define SOFT');
  if (o.rangeCompressed) d.push('#define RANGE_COMPRESSED');
  return d.join('\n');
}

const VARYINGS = (q: 'in' | 'out'): string => `
${q} vec2 v_uv;
// Colour over life: linear RGB and straight alpha.
${q} vec4 v_color;
// The corner in [-1, 1]^2 (the soft dot of untextured kinds).
${q} vec2 v_corner;
#ifdef LIT
// A normal bent from the view direction towards the corner, so a billboard shades like a ball.
${q} vec3 v_normal;
#endif
`;

/** The vertex stage: particles.wgsl.ts vs_particle. */
export function particleVertexGlsl(o: ParticleGlslOptions): string {
  return `${GLSL_HEADER}${defines(o)}
${o.fog ? FRAME_FOG_GLSL : FRAME_GLSL}
${glslBlock(ParticleKindStruct, 'kind')}
${glslBlock(ParticleFrameStruct, 'pframe')}
uniform highp usampler2D records;
#ifdef SORTED
uniform highp usampler2D order;
#endif
// The draw's first instance: the WebGPU draw's firstInstance.
uniform uint firstInstance;
${TABLE_GLSL}
${CLIP_GLSL}
const bool DRAG = ${o.drag};
const bool TURBULENCE = ${o.turbulence};
const uint GROUND = ${o.ground}u;
${PARTICLE_MOTION_GLSL}
${VARYINGS('out')}
vec4 curveColor(float t) {
  float x = clamp(t, 0.0, 1.0) * ${CURVE_SAMPLES - 1}.0;
  uint i = min(uint(x), ${CURVE_SAMPLES - 2}u);
  return mix(kind.colors[i], kind.colors[i + 1u], x - float(i));
}

float curveSize(float t) {
  float x = clamp(t, 0.0, 1.0) * ${CURVE_SAMPLES - 1}.0;
  uint i = min(uint(x), ${CURVE_SAMPLES - 2}u);
  uint j = i + 1u;
  return mix(kind.sizes[i >> 2u][i & 3u], kind.sizes[j >> 2u][j & 3u], x - float(i));
}

void dead() {
  // Every corner at one point outside the clip volume: no fragment.
  gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
  v_uv = vec2(0.0);
  v_color = vec4(0.0);
  v_corner = vec2(0.0);
#ifdef LIT
  v_normal = vec3(0.0, 0.0, 1.0);
#endif
}

void main() {
  uint ii = firstInstance + uint(gl_InstanceID);
  uint vi = uint(gl_VertexID);
  uint cap = kind.ring.x;
  uint slot = ii / kind.ring.y;
  uint local = ii - slot * kind.ring.y;
  uint ring = local >= cap ? local - cap : local;
#ifdef SORTED
  ring = texelFetch(order, tableCoord(slot * cap + local), 0).x;
#endif
  uint r = (slot * cap + ring) * 2u;
  uvec4 aBits = texelFetch(records, tableCoord(r), 0);
  uvec4 bBits = texelFetch(records, tableCoord(r + 1u), 0);
  vec4 a = uintBitsToFloat(aBits);
  vec4 b = uintBitsToFloat(bBits);
  float age = pframe.now.x - a.w;
  if (age < 0.0) { age += pframe.now.y; }
  uint h0 = pcg(bBits.w);
  uint h1 = pcg(h0);
  uint h2 = pcg(h1);
  uint h3 = pcg(h2);
  uint h4 = pcg(h3);
  uint h5 = pcg(h4);
  float life = kind.life.x + kind.life.y * unit(h0);
  if (age >= life) { dead(); return; }
  Motion m = particleMotion(a.xyz, b.xyz, age, h5);
  if (!m.alive) { dead(); return; }
  float t = age / life;
  float halfSize = 0.5 * (kind.size.x + kind.size.y * unit(h1)) * curveSize(t);
  vec2 corner = vec2(float(vi & 1u) * 2.0 - 1.0, float(vi >> 1u) * 2.0 - 1.0);
  // Towards the viewer: the camera position, or the reversed view axis under the orthographic projection.
  vec3 toCam = frame.proj[3][3] != 0.0 ? vec3(frame.view[0][2], frame.view[1][2], frame.view[2][2]) : frame.camera.xyz - m.pos;
  vec3 world;
#ifdef VELOCITY
  float speed = length(m.vel);
  vec3 axis = speed > 1e-6 ? m.vel / speed : vec3(0.0, 1.0, 0.0);
  vec3 side = cross(axis, toCam);
  float sl = length(side);
  side = sl > 1e-6 ? side / sl : normalize(cross(axis, abs(axis.x) > 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0)));
  float halfLength = halfSize + 0.5 * speed * kind.size.z;
  world = m.pos + side * (corner.x * halfSize) + axis * (corner.y * halfLength);
#else
  vec3 right = vec3(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
  vec3 up = vec3(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
  float angle = kind.spin.x + kind.spin.y * unit(h2) + (kind.spin.z + kind.spin.w * unit(h3)) * age;
  float c = cos(angle);
  float s = sin(angle);
  vec2 q = vec2(c * corner.x - s * corner.y, s * corner.x + c * corner.y);
  world = m.pos + (right * q.x + up * q.y) * halfSize;
#endif
  gl_Position = glClip(frame.viewProj * vec4(world, 1.0));
  vec2 uv = vec2(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
#ifdef SHEET
  float frames = kind.sheet.z;
  float first = kind.ring.z != 0u ? floor(unit(h4) * frames) : 0.0;
  float f = kind.sheet.w > 0.0 ? floor(age * kind.sheet.w) : min(floor(t * frames), frames - 1.0);
  f = f + first;
  f = f - frames * floor(f / frames);
  float row = floor(f / kind.sheet.x);
  uv = (vec2(f - row * kind.sheet.x, row) + uv) / kind.sheet.xy;
#endif
  v_uv = uv;
  v_color = curveColor(t);
  v_corner = corner;
#ifdef LIT
  vec3 v = normalize(toCam);
  vec3 d = world - m.pos;
  float dl = length(d);
  v_normal = normalize(v + (dl > 1e-9 ? d / dl : vec3(0.0)));
#endif
}
`;
}

/** The fragment stage: particles.wgsl.ts fs_particle, or with `soft` fs_particle_soft. */
export function particleFragmentGlsl(o: ParticleGlslOptions): string {
  return `${GLSL_HEADER}${defines(o)}
${o.fog ? FRAME_FOG_GLSL : FRAME_GLSL}
${glslBlock(ParticleKindStruct, 'kind')}
#ifdef TEXTURED
uniform sampler2D spriteTex;
#endif
#ifdef LIT
${glslStruct(LightStruct)}
uniform highp usampler2D lights;
uniform samplerCube ambientCube;
${TABLE_GLSL}
${glslTableReader(LightStruct, 'readLight', 'lights', 'uint')}
#endif
#if defined(FOG) || defined(SOFT)
${VIEW_GLSL}
#endif
#ifdef FOG
${FOG_GLSL}
#endif
#ifdef SOFT
uniform highp sampler2D sceneDepth;
#endif
#ifdef DISPLAY_COLOR
${TONEMAP_GLSL}
// post-tonemap.wgsl.ts displaySurface: the scene's exposure and tone mapping, before the fog.
vec3 displaySurface(vec3 hdr) {
  return sceneToDisplay(hdr, frame.exposure.x, uint(frame.post.z));
}
#endif
${VARYINGS('in')}
layout(location = 0) out vec4 fragColor;

#ifdef LIT
float layerScale(uint layer) {
  return frame.layers[layer >> 2u][layer & 3u];
}
#endif

// Premultiplied colour of a fragment before soft fading and fog: rgb · a, and a less its additive share.
vec4 shadeParticle() {
  vec4 c = v_color;
#ifdef TEXTURED
  c *= texture(spriteTex, v_uv);
#else
  float d = 1.0 - min(dot(v_corner, v_corner), 1.0);
  c.a *= d * d;
#endif
#ifdef LIT
  vec3 n = normalize(v_normal);
  vec3 light = vec3(0.0);
  if (frame.time.w > 0.0) {
    light += textureLod(ambientCube, n, 0.0).rgb;
  }
  if (frame.directional.x > 0u) {
    Light sun = readLight(frame.directional.y);
    // Wrapped Lambert: a translucent puff is lit a little from behind too.
    float w = dot(n, -sun.dir.xyz) * 0.5 + 0.5;
    light += sun.color.rgb * (layerScale(sun.info.y) * w * w * (1.0 / 3.14159265));
  }
  c = vec4(c.rgb * light, c.a);
#endif
  vec3 rgb = c.rgb;
#ifdef DISPLAY_COLOR
  rgb = displaySurface(rgb);
#ifdef FOG
  rgb = mix(rgb, frame.fog.rgb, fogFactor());
#endif
#endif
  float a = max(c.a, 0.0);
  return vec4(rgb * a, a * (1.0 - kind.life.z));
}

void main() {
  vec4 c = shadeParticle();
#ifdef SOFT
  // Fades the particle out over kind.life.w metres in front of the scene depth of part A (eyeDepth).
  float scene = texelFetch(sceneDepth, ivec2(gl_FragCoord.xy), 0).r;
  float gap = eyeDepth(max(scene, 1e-30)) - eyeDepth(max(gl_FragCoord.z, 1e-30));
  c *= clamp(gap / kind.life.w, 0.0, 1.0);
#endif
#if defined(FOG) && !defined(DISPLAY_COLOR)
  // fog.wgsl.ts applyFog over the premultiplied colour.
  float f = fogFactor();
  c = vec4(c.rgb * (1.0 - f) + frame.fog.rgb * (c.a * f), c.a);
#endif
#ifdef RANGE_COMPRESSED
  // The forward programs' rule: an additive particle's light compressed after its alpha; a premultiplied one's
  // straight colour s compressed before it, s / (1 + max s) · a = P · a / (a + max P) for P = s · a.
  float peak = max(c.r, max(c.g, c.b));
  if (kind.life.z > 0.5) { c.rgb /= 1.0 + peak; }
  else if (c.a > 0.0) { c.rgb *= c.a / (c.a + peak); }
#endif
  fragColor = c;
}
`;
}

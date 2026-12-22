// Three effects of the kind Three.js TSL examples cover (a noise dissolve, wind, a graded vignette), each as a graph
// and as a hook written by hand. No Three.js code: the effects are written from their descriptions.

import type { HookDesc, ScreenHookDesc } from '../../src/render/hook-core.ts';
import { compileMaterialHook, compileScreenHook, type Compiled } from './compile.ts';
import {
  defineFn, dot, float, floor, fract, length, mix, param, screenIn, select, sin, smoothstep, surfaceIn, vec2, vec3, vertexIn,
  type Node,
} from './nodes.ts';

const cellHash = defineFn('cellHash', ['vec2f'], 'f32', (p) => fract(sin(dot(p, vec2(12.9898, 78.233))).mul(43758.5453)));

const valueNoise = defineFn('valueNoise', ['vec2f'], 'f32', (p) => {
  const cell = floor(p).as('cell'), f = fract(p).as('f');
  const u = f.mul(f).mul(float(3).sub(f.mul(2))).as('u');
  const bottom = mix(cellHash(cell), cellHash(cell.add(vec2(1, 0))), u.swizzle('x'));
  const top = mix(cellHash(cell.add(vec2(0, 1))), cellHash(cell.add(vec2(1, 1))), u.swizzle('x'));
  return mix(bottom, top, u.swizzle('y'));
});

/** Holes that grow with `amount`, edged with light. A mask material: the alpha test cuts the holes. */
export function dissolveGraph(amount: Node<'f32'> = param('amount', 'f32', 0.45)): Compiled<HookDesc> {
  const n = valueNoise(surfaceIn.uv.mul(param('scale', 'f32', 7))).as('n');
  const edge = float(1).sub(smoothstep(amount, amount.add(param('width', 'f32', 0.08)), n));
  return compileMaterialHook({
    castShadows: true,
    surface: {
      alpha: select(surfaceIn.alpha, float(0), n.lt(amount)),
      emissive: surfaceIn.emissive.add(param('glow', 'vec3f', [3, 1.2, 0.2]).mul(edge)),
    },
  });
}

export const DISSOLVE_HAND: HookDesc = {
  name: 'hand-dissolve', castShadows: true,
  params: { scale: 'f32', amount: 'f32', width: 'f32', glow: 'vec3f' },
  wgsl: `fn hash21(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(12.9898, 78.233))) * 43758.5453);
}
fn noise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - f * 2.0);
  let a = mix(hash21(i), hash21(i + vec2f(1.0, 0.0)), w.x);
  let b = mix(hash21(i + vec2f(0.0, 1.0)), hash21(i + vec2f(1.0, 1.0)), w.x);
  return mix(a, b, w.y);
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var out = s;
  let n = noise(s.uv * s.params.scale);
  if (n < s.params.amount) {
    out.alpha = 0.0;
  }
  let rim = 1.0 - smoothstep(s.params.amount, s.params.amount + s.params.width, n);
  out.emissive += s.params.glow * rim;
  return out;
}
`,
};

/** A sway that grows with the square of the height in uv, out of step per instance through user.x. */
export function windGraph(): Compiled<HookDesc> {
  const v = vertexIn;
  const phase = v.time.mul(param('speed', 'f32', 2.5)).add(v.position.swizzle('x').mul(1.7)).add(v.user.swizzle('x'));
  const height = v.uv.swizzle('y');
  const sway = sin(phase).mul(param('strength', 'f32', 0.35)).mul(height.mul(height)).as('sway');
  return compileMaterialHook({
    maxDisplacement: 0.5, castShadows: true,
    vertex: { position: v.position.add(vec3(sway, 0, sway.mul(0.5))) },
  });
}

export const WIND_HAND: HookDesc = {
  name: 'hand-wind', maxDisplacement: 0.5, castShadows: true,
  params: { speed: 'f32', strength: 'f32' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
  let phase = v.time * v.params.speed + v.position.x * 1.7 + v.user.x;
  let bend = sin(phase) * v.params.strength * (v.uv.y * v.uv.y);
  let offset = vec3f(bend, 0.0, bend * 0.5);
  return VertexHookOut(v.position + offset, v.normal, v.tangent);
}
`,
};

/** Saturation and tint on the scene's radiance, then a round vignette on the display colour. */
export function vignetteGraph(): Compiled<ScreenHookDesc> {
  const c = screenIn;
  const luma = dot(c.hdr, vec3(0.2126, 0.7152, 0.0722));
  const aspect = c.size.swizzle('x').div(c.size.swizzle('y'));
  const d = length(c.uv.sub(vec2(0.5)).mul(vec2(aspect, 1)));
  const shade = float(1).sub(param('strength', 'f32', 0.7).mul(smoothstep(float(0.3), 0.9, d)));
  return compileScreenHook({
    grade: mix(vec3(luma), c.hdr, param('saturation', 'f32', 0.4)).mul(param('tint', 'vec3f', [1.15, 1, 0.8])),
    display: c.color.mul(shade),
  });
}

export const VIGNETTE_HAND: ScreenHookDesc = {
  name: 'hand-vignette',
  params: { saturation: 'f32', tint: 'vec3f', strength: 'f32' },
  wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let grey = dot(hdr, vec3f(0.2126, 0.7152, 0.0722));
  return mix(vec3f(grey), hdr, c.params.saturation) * c.params.tint;
}
fn display(c: ScreenHookIn, color: vec3f) -> vec3f {
  var p = c.uv - vec2f(0.5);
  p.x *= c.size.x / c.size.y;
  let fade = smoothstep(0.3, 0.9, length(p));
  return color * (1.0 - c.params.strength * fade);
}
`,
};

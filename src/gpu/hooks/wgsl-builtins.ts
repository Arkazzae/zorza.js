// The builtin functions a hook may call, for the portable subset check (wgsl-subset.ts calls builtin for each call
// that names no function of the hook): how many arguments each takes, of which types, and the type it returns. A
// builtin outside the subset is refused with the reason it is not portable.

import type { Parser } from './wgsl-subset.ts';
import {
  BOOL, F32, I32, U32, concrete, isAbstract, isFloatish, isIntish, meet, scalar, scalarOf, shapeOf, typeName, vec, withScalar,
  type Expr, type Pos, type WType,
} from './wgsl-types.ts';

// ---------------------------------------------------------------------------
// Builtin functions: their argument rules and result types

export const DERIVATIVES = new Set([
  'dpdx', 'dpdxCoarse', 'dpdxFine', 'dpdy', 'dpdyCoarse', 'dpdyFine', 'fwidth', 'fwidthCoarse', 'fwidthFine',
]);
const FLOAT_1 = new Set([
  'acos', 'acosh', 'asin', 'asinh', 'atan', 'atanh', 'ceil', 'cos', 'cosh', 'degrees', 'exp', 'exp2', 'floor', 'fract', 'inverseSqrt',
  'log', 'log2', 'normalize', 'radians', 'round', 'saturate', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc', ...DERIVATIVES,
]);
const FLOAT_2 = new Set(['atan2', 'pow', 'step', 'reflect']);
const FLOAT_3 = new Set(['smoothstep', 'fma', 'faceForward']);
const NUMERIC_1 = new Set(['abs', 'sign']);
const NUMERIC_2 = new Set(['max', 'min']);
const INT_1 = new Set(['countOneBits', 'reverseBits', 'firstLeadingBit', 'firstTrailingBit', 'countLeadingZeros', 'countTrailingZeros']);

/** The common type of `args` (one shape, meeting scalars), settled; `family` limits its scalar. */
function common(args: Expr[], family: 'float' | 'numeric' | 'int', name: string, pos: Pos, p: Parser): WType {
  let t = args[0].type;
  for (const a of args) {
    const s = scalarOf(t), as = scalarOf(a.type);
    if (s === null || as === null || shapeOf(t) !== shapeOf(a.type)) p.at(a.pos, `${name} takes arguments of one scalar or vector type`);
    const m = meet(s, as);
    if (m === null) p.at(a.pos, `${name} mixes ${typeName(t)} and ${typeName(a.type)}`);
    t = withScalar(t, m);
  }
  let s = scalarOf(t)!;
  if (family === 'float') { if (!isFloatish(s)) p.at(pos, `${name} takes f32 values, not ${typeName(t)}`); s = 'f32'; }
  else if (family === 'int') { if (!isIntish(s)) p.at(pos, `${name} takes i32 or u32 values, not ${typeName(t)}`); if (s === 'aint') s = 'i32'; }
  else { if (s === 'bool') p.at(pos, `${name} takes numbers`); s = scalarOf(concrete(scalar(s)))!; }
  const out = withScalar(t, s);
  for (const a of args) p.settle(a, withScalar(a.type, s));
  return out;
}

function arity(args: Expr[], n: number, name: string, pos: Pos, p: Parser): void {
  if (args.length !== n) p.at(pos, `${name} takes ${n} argument${n === 1 ? '' : 's'}, not ${args.length}`);
}

export function builtin(name: string, args: Expr[], pos: Pos, p: Parser): WType {
  if (FLOAT_1.has(name)) {
    arity(args, 1, name, pos, p);
    const t = common(args, 'float', name, pos, p);
    if (name === 'normalize' && t.k !== 'vec') p.at(pos, 'normalize takes a vector');
    return t;
  }
  if (FLOAT_2.has(name)) {
    arity(args, 2, name, pos, p);
    const t = common(args, 'float', name, pos, p);
    if (name === 'reflect' && t.k !== 'vec') p.at(pos, 'reflect takes vectors');
    return t;
  }
  if (FLOAT_3.has(name)) { arity(args, 3, name, pos, p); return common(args, 'float', name, pos, p); }
  if (NUMERIC_1.has(name)) {
    arity(args, 1, name, pos, p);
    const t = common(args, 'numeric', name, pos, p);
    if (name === 'sign' && scalarOf(t) === 'u32') p.at(pos, 'sign takes f32 or i32');
    return t;
  }
  if (NUMERIC_2.has(name)) { arity(args, 2, name, pos, p); return common(args, 'numeric', name, pos, p); }
  if (INT_1.has(name)) {
    arity(args, 1, name, pos, p);
    if (name === 'countLeadingZeros' || name === 'countTrailingZeros') p.at(pos, `${name} has no GLSL ES 3.00 form`);
    return common(args, 'int', name, pos, p);
  }
  switch (name) {
    case 'clamp': arity(args, 3, name, pos, p); return common(args, 'numeric', name, pos, p);
    case 'mix': {
      arity(args, 3, name, pos, p);
      const t = common(args.slice(0, 2), 'float', name, pos, p);
      const w = args[2].type;
      if (shapeOf(w) === 1) p.settleTo(args[2], F32, 'mix\'s weight is f32');
      else p.settleTo(args[2], t, `mix's weight is ${typeName(t)} or f32`);
      return t;
    }
    case 'length': { arity(args, 1, name, pos, p); common(args, 'float', name, pos, p); return F32; }
    case 'distance': case 'dot': {
      arity(args, 2, name, pos, p);
      const fam = name === 'dot' && isIntish(scalarOf(args[0].type)) && isIntish(scalarOf(args[1].type)) && !(isAbstract(scalarOf(args[0].type)) && isAbstract(scalarOf(args[1].type))) ? 'int' : 'float';
      if (fam === 'int') p.at(pos, 'dot of integer vectors has no GLSL ES 3.00 form');
      const t = common(args, 'float', name, pos, p);
      if (name === 'dot' && t.k !== 'vec') p.at(pos, 'dot takes vectors');
      return F32;
    }
    case 'cross': {
      arity(args, 2, name, pos, p);
      const t = common(args, 'float', name, pos, p);
      if (t.k !== 'vec' || t.n !== 3) p.at(pos, 'cross takes vec3<f32>');
      return t;
    }
    case 'refract': {
      arity(args, 3, name, pos, p);
      const t = common(args.slice(0, 2), 'float', name, pos, p);
      if (t.k !== 'vec') p.at(pos, 'refract takes vectors');
      p.settleTo(args[2], F32, 'refract\'s ratio is f32');
      return t;
    }
    case 'determinant': {
      arity(args, 1, name, pos, p);
      const t = args[0].type;
      if (t.k !== 'mat' || t.c !== t.r) p.at(pos, 'determinant takes a square matrix');
      return F32;
    }
    case 'transpose': {
      arity(args, 1, name, pos, p);
      const t = args[0].type;
      if (t.k !== 'mat') p.at(pos, 'transpose takes a matrix');
      return { k: 'mat', c: t.r, r: t.c };
    }
    case 'all': case 'any': {
      arity(args, 1, name, pos, p);
      if (scalarOf(args[0].type) !== 'bool') p.at(pos, `${name} takes a bool vector or a bool`);
      return BOOL;
    }
    case 'select': {
      arity(args, 3, name, pos, p);
      const t = common(args.slice(0, 2), 'numeric', name, pos, p);
      const c = args[2].type;
      if (scalarOf(c) !== 'bool' || (shapeOf(c) !== 1 && shapeOf(c) !== shapeOf(t))) p.at(pos, 'select\'s condition is a bool, or a bool vector of the values\' size');
      return t;
    }
    case 'ldexp': {
      arity(args, 2, name, pos, p);
      const t = common([args[0]], 'float', name, pos, p);
      if (shapeOf(args[1].type) !== shapeOf(t)) p.at(pos, 'ldexp\'s exponent has the value\'s shape');
      p.settleTo(args[1], withScalar(args[1].type, 'i32'), 'ldexp\'s exponent is i32');
      return t;
    }
    case 'pack2x16float': case 'pack2x16snorm': case 'pack2x16unorm': {
      arity(args, 1, name, pos, p);
      p.settleTo(args[0], vec(2, 'f32'), `${name} takes vec2<f32>`);
      return U32;
    }
    case 'unpack2x16float': case 'unpack2x16snorm': case 'unpack2x16unorm': {
      arity(args, 1, name, pos, p);
      p.settleTo(args[0], U32, `${name} takes u32`);
      return vec(2, 'f32');
    }
    case 'textureSample': case 'textureSampleLevel': case 'textureSampleBias': case 'textureSampleGrad': return textureSample(name, args, pos, p);
    case 'textureLoad': {
      if (args.length !== 3 && args.length !== 4) p.at(pos, 'textureLoad takes a texture, coordinates, (a layer,) and a level');
      const t = args[0].type;
      if (t.k !== 'texture' || t.dim === 'cube') p.at(pos, 'textureLoad reads a 2D, 2D array or 3D texture');
      const n = t.dim === '3d' ? 3 : 2;
      const ct = args[1].type;
      if (shapeOf(ct) !== n || !isIntish(scalarOf(ct))) p.at(args[1].pos, `textureLoad's coordinates are vec${n}<i32> or vec${n}<u32>`);
      if (scalarOf(ct) === 'aint') p.settle(args[1], vec(n as 2 | 3, 'i32'));
      if ((t.dim === '2d_array') !== (args.length === 4)) p.at(pos, t.dim === '2d_array' ? 'textureLoad of a 2D array takes a layer' : 'textureLoad takes a texture, coordinates and a level');
      for (const a of args.slice(2)) { if (a.type.k !== 'scalar' || !isIntish(a.type.s)) p.at(a.pos, 'a layer or level is i32 or u32'); if (a.type.s === 'aint') p.settle(a, I32); }
      return vec(4, t.s);
    }
    case 'textureDimensions': {
      if (args.length !== 1 && args.length !== 2) p.at(pos, 'textureDimensions takes a texture and an optional level');
      const t = args[0].type;
      if (t.k !== 'texture') p.at(pos, 'textureDimensions takes a texture');
      if (args.length === 2) { const l = args[1].type; if (l.k !== 'scalar' || !isIntish(l.s)) p.at(args[1].pos, 'a level is i32 or u32'); if (l.s === 'aint') p.settle(args[1], I32); }
      return t.dim === '3d' ? vec(3, 'u32') : vec(2, 'u32');
    }
  }
  if (name === 'modf' || name === 'frexp') p.at(pos, `${name} returns a struct, which is not portable yet`);
  if (name === 'extractBits' || name === 'insertBits') p.at(pos, `${name} has no GLSL ES 3.00 form`);
  if (name.startsWith('subgroup') || name.startsWith('quad')) p.at(pos, 'subgroup operations are not portable');
  if (name.startsWith('texture')) p.at(pos, `${name} is not portable`);
  p.at(pos, `unknown function '${name}'`);
}

function textureSample(name: string, args: Expr[], pos: Pos, p: Parser): WType {
  const t = args[0]?.type, s = args[1]?.type;
  if (t?.k !== 'texture' || s?.k !== 'sampler') p.at(pos, `${name} takes a texture and a sampler first`);
  if (t.s !== 'f32') p.at(pos, `${name} samples a float texture`);
  const n = t.dim === '2d' || t.dim === '2d_array' ? 2 : 3;
  const layered = t.dim === '2d_array';
  const extra = name === 'textureSample' ? 0 : name === 'textureSampleGrad' ? 2 : 1;
  if (args.length !== 3 + (layered ? 1 : 0) + extra) p.at(pos, `${name} on ${typeName(t)} takes ${3 + (layered ? 1 : 0) + extra} arguments`);
  p.settleTo(args[2], vec(n as 2 | 3, 'f32'), `the coordinates are vec${n}<f32>`);
  let k = 3;
  if (layered) {
    const l = args[3].type;
    if (l.k !== 'scalar' || !isIntish(l.s)) p.at(args[3].pos, 'a layer is i32 or u32');
    if (l.s === 'aint') p.settle(args[3], I32);
    k = 4;
  }
  if (name === 'textureSampleLevel' || name === 'textureSampleBias') p.settleTo(args[k], F32, name === 'textureSampleLevel' ? 'the level is f32' : 'the bias is f32');
  if (name === 'textureSampleGrad') {
    p.settleTo(args[k], vec(n as 2 | 3, 'f32'), `the gradients are vec${n}<f32>`);
    p.settleTo(args[k + 1], vec(n as 2 | 3, 'f32'), `the gradients are vec${n}<f32>`);
  }
  return vec(4, 'f32');
}

// What a WebGL 2 context requires of the textures at a draw, on the fake one, for every sampler the program's text can
// reach, whether or not this frame's uniforms take that branch: the texture's kind matches the sampler's (a draw with an
// integer texture under a float sampler is refused), an integer, unfiltered float32 or comparison-less depth texture
// under a filtering sampler reads zeros (OpenGL ES 3.0, 3.8.13), and a depth comparison is on exactly for a shadow
// sampler. A sampler object's parameters replace the texture's.
import { watchPrograms } from '../../src/gpu/gl.ts';
import { watchGlShapes } from '../../src/gpu/resources-gl.ts';
import { preprocess } from '../render/glsl-text.ts';
import type { createFakeGl } from './fake-gl.ts';

/** The samplers a shader stage reads: those reachable from main, through its functions and macros. */
function samplersRead(source: string): [name: string, type: string][] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
  const text = preprocess(clean).join('\n');
  const bodies = new Map<string, string>();
  const add = (name: string, body: string): void => { bodies.set(name, `${bodies.get(name) ?? ''} ${body}`); };
  for (const [, name, body] of clean.matchAll(/^\s*#define (\w+)(?:\([^)]*\))? (.*)$/gm)) add(name, body);
  for (const head of text.matchAll(/\b(\w+)\s*\([^()]*\)\s*\{/g)) {
    const from = head.index + head[0].length;
    let depth = 1, k = from;
    for (; k < text.length && depth > 0; k++) depth += text[k] === '{' ? 1 : text[k] === '}' ? -1 : 0;
    add(head[1], text.slice(from, k));
  }
  const used = new Set<string>(['main']);
  for (const word of used) for (const [next] of (bodies.get(word) ?? '').matchAll(/\b[A-Za-z_]\w*\b/g)) used.add(next);
  return [...text.matchAll(/uniform\s+(?:(?:highp|mediump|lowp)\s+)?([ui]?sampler\w+)\s+(\w+)/g)]
    .filter(([, , name]) => used.has(name)).map(([, type, name]) => [name, type]);
}

type Any = any;

/**
 * Watches the context's draws; make it before the engine. `read` holds, for every sampler name, the labels of the
 * textures draws read through it. It also answers the program's active-uniform queries, for its samplers.
 */
export function watchCompleteness(fake: ReturnType<typeof createFakeGl>): { problems: Set<string>; read: Map<string, Set<string>>; stop(): void } {
  const g = fake.gl as Any, problems = new Set<string>(), read = new Map<string, Set<string>>();
  for (let k = 0; k < 32; k++) g[`TEXTURE${k}`] = 0x84c0 + k;
  ['POSITIVE_X', 'NEGATIVE_X', 'POSITIVE_Y', 'NEGATIVE_Y', 'POSITIVE_Z', 'NEGATIVE_Z'].forEach((f, k) => { g[`TEXTURE_CUBE_MAP_${f}`] = 0x8515 + k; });
  const after = (name: string, f: (result: Any, ...a: Any[]) => void): void => { const call = g[name]; g[name] = (...a: Any[]) => { const r = call(...a); f(r, ...a); return r; }; };
  const unfiltered = new Map<number, [kind: 'uint' | 'int' | 'float32' | 'depth', name: string]>();
  for (const [kind, names] of [
    ['uint', ['R8UI', 'R16UI', 'R32UI', 'RG8UI', 'RG16UI', 'RG32UI', 'RGBA8UI', 'RGBA16UI', 'RGBA32UI']],
    ['int', ['R8I', 'R16I', 'R32I', 'RG32I', 'RGBA32I']],
    ['float32', ['R32F', 'RG32F', 'RGB32F', 'RGBA32F']],
    ['depth', ['DEPTH_COMPONENT16', 'DEPTH_COMPONENT24', 'DEPTH_COMPONENT32F', 'DEPTH24_STENCIL8', 'DEPTH32F_STENCIL8']],
  ] as const) for (const n of names) unfiltered.set(g[n], [kind, n]);

  after('shaderSource', (_, shader, source) => { shader.source = source; });
  after('attachShader', (_, program, shader) => { (program.shaders ??= []).push(shader); });
  g.getUniformLocation = (program: Any, uniform: string) => ({ uniform, program });
  after('uniform1i', (_, at, value) => { if (at?.program) (at.program.values ??= new Map()).set(at.uniform, value); });
  let program: Any = null, unit = 0;
  const units = new Map<string, Any>(), samplers = new Map<number, Any>();
  after('useProgram', (_, p) => { program = p; });
  after('activeTexture', (_, t) => { unit = t - g.TEXTURE0; });
  after('bindTexture', (_, target, texture) => { units.set(`${unit}:${target}`, texture); });
  after('bindSampler', (_, u, sampler) => { samplers.set(u, sampler); });
  after('samplerParameteri', (_, sampler, name, value) => { (sampler.params ??= new Map()).set(name, value); });
  after('texParameteri', (_, target, name, value) => { const t = units.get(`${unit}:${target}`); if (t) (t.params ??= new Map()).set(name, value); });
  const stored = (target: number, format: number): void => { const t = units.get(`${unit}:${target}`); if (t) t.format = format; };
  for (const n of ['texStorage2D', 'texStorage3D']) after(n, (_, target, _levels, format) => stored(target, format));
  after('texImage2D', (_, target, level, format) => { if (level === 0) stored(target >= g.TEXTURE_CUBE_MAP_POSITIVE_X && target <= g.TEXTURE_CUBE_MAP_NEGATIVE_Z ? g.TEXTURE_CUBE_MAP : target, format); });

  const samplersOf = (p: Any): [string, string][] => (p.reads ??= [...new Map((p.shaders as Any[]).flatMap((s) => samplersRead(s.source)))]);
  const typeName: Record<string, string> = { sampler2D: 'SAMPLER_2D', sampler3D: 'SAMPLER_3D', samplerCube: 'SAMPLER_CUBE', sampler2DArray: 'SAMPLER_2D_ARRAY', sampler2DShadow: 'SAMPLER_2D_SHADOW', sampler2DArrayShadow: 'SAMPLER_2D_ARRAY_SHADOW', samplerCubeShadow: 'SAMPLER_CUBE_SHADOW', isampler2D: 'INT_SAMPLER_2D', usampler2D: 'UNSIGNED_INT_SAMPLER_2D', usampler2DArray: 'UNSIGNED_INT_SAMPLER_2D_ARRAY' };
  const parameter = g.getProgramParameter;
  g.getProgramParameter = (p: Any, what: number) => (what === g.ACTIVE_UNIFORMS ? samplersOf(p).length : parameter(p, what));
  g.getActiveUniform = (p: Any, i: number) => { const [name, type] = samplersOf(p)[i]; return { name, type: g[typeName[type]], size: 1 }; };
  g.getUniform = (p: Any, at: Any) => p.values?.get(at.uniform) ?? 0;

  const check = (): void => {
    if (program === null) return;
    for (const [name, type] of samplersOf(program)) {
      const at = program.values?.get(name) ?? 0;
      const target = /3D/.test(type) ? g.TEXTURE_3D : /Cube/.test(type) ? g.TEXTURE_CUBE_MAP : /2DArray/.test(type) ? g.TEXTURE_2D_ARRAY : g.TEXTURE_2D;
      const texture = units.get(`${at}:${target}`);
      if (!texture) continue;
      let labels = read.get(name);
      if (labels === undefined) read.set(name, labels = new Set());
      labels.add(texture.label);
      const sampler = samplers.get(at), param = (q: number, or: number): number => (sampler ? sampler.params?.get(q) : texture.params?.get(q)) ?? or;
      const min = param(g.TEXTURE_MIN_FILTER, g.NEAREST_MIPMAP_LINEAR), compare = param(g.TEXTURE_COMPARE_MODE, g.NONE) !== g.NONE;
      const linear = param(g.TEXTURE_MAG_FILTER, g.LINEAR) !== g.NEAREST || !(min === g.NEAREST || min === g.NEAREST_MIPMAP_NEAREST);
      const [kind, format] = unfiltered.get(texture.format) ?? [undefined, 'filterable'], shadow = /Shadow$/.test(type);
      const where = `'${program.label}': ${name} on unit ${at} reads '${texture.label}' (${format})`;
      const wants = /^u/.test(type) ? 'uint' : /^i/.test(type) ? 'int' : shadow ? 'depth' : 'float';
      const holds = kind === 'uint' || kind === 'int' || (kind === 'depth' && shadow) ? kind : 'float';
      if (wants !== holds) problems.add(`${where} as a ${type}`);
      if (linear && kind !== undefined && !(kind === 'depth' && compare)) problems.add(`${where} through a filtering sampler`);
      if (kind === 'depth' && compare !== shadow) problems.add(`${where}, comparison ${compare ? 'on' : 'off'} for a ${type}`);
    }
  };
  for (const n of ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']) after(n, check);

  const stopShapes = watchGlShapes((o) => { if ((o.gl as unknown) === g) (o.handle as Any).label = o.label; });
  const stopPrograms = watchPrograms((gl, s) => { if ((gl as unknown) === g) (s.program as Any).label = s.label; });
  return { problems, read, stop() { stopShapes(); stopPrograms(); } };
}

// Portable hooks on WebGL 2 (RFC 20 rung 1; src/render/hooks.ts): a hooked material's forward programs are the
// engine's GLSL (shaders/gl/forward.glsl.ts) with the hook's translation (gl/wgsl-glsl.ts) and the glue that calls it
// composed in at fixed anchors, as hooks.ts hookForwardWgsl composes the WGSL. Each anchor must occur as often as
// expected, or composing throws, so a change to the forward text cannot drop a hook silently.
//
// So far a hook's surface function, with the frame's time, the instance's user values and the material's parameters:
// the user values reach the fragment stage as a flat varying, the parameters are read from the material's hook block
// (region REGION_HOOK, as hooks.ts hookParamsOf reads it), and the surface is replaced right after sampleSurface (before
// a mask's alpha test or a blend's premultiply), roughness and metallic kept in range as sampleSurface keeps them. The hook's names that
// the engine's text declares too take a suffix in the translation (hookGlslNames `reserved`).

import { fail } from '../../core/assert.ts';
import { MIN_ROUGHNESS } from '../brdf.ts';
import type { HookDef } from '../hooks.ts';
import { REGION_HOOK } from '../material-layout.ts';
import { GL_IDS_ANCHOR, GL_SURFACE_ANCHOR, GL_VARYING_ANCHOR } from '../../../shaders/gl/forward.glsl.ts';
import { hookGlslNames } from './wgsl-glsl.ts';

/** What WebGL 2 draws of a hook so far, as words for a refusal, or null when it draws all of it. */
export function glHookProblem(def: Pick<HookDef, 'vertex' | 'params' | 'attributes' | 'textures' | 'instance'>): string | null {
  if (def.vertex) return 'a vertex function';
  if (def.attributes.length > 0) return 'vertex attributes';
  if (def.textures.length > 0) return 'textures';
  if (def.instance.length > 0) return 'instance fields';
  return null;
}

/**
 * The identifiers a GLSL text uses, comments and member names (after a '.') left out: what a hook joining it may not
 * declare as its own. More than its global names, which only renames a hook's local that needed no renaming.
 */
export function glslIdentifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.replace(/\/\/[^\n]*/g, '').matchAll(/(?<![.\w])[A-Za-z_]\w*/g)) out.add(m[0]);
  return out;
}

function replaceOnce(text: string, anchor: string, by: string, what: string): string {
  const n = text.split(anchor).length - 1;
  if (n !== 1) fail(`hooks: ${what}: the engine's GLSL has the anchor ${n} times, not once; gl/hooks.ts and forward.glsl.ts disagree`);
  return text.replace(anchor, () => by);
}

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The MaterialParams field (material-layout.ts MaterialStruct) holding floats 4k…4k+3 of a hook block (hooks.ts). */
const BLOCK_FIELDS = ['baseColor', 'emissive', 'pbr'];

/** hooks.ts hookText's hookParamsOf: the material's hook parameters, from its block of region REGION_HOOK. */
function paramsGlsl(def: HookDef): string {
  if (def.params.length === 0) return '';
  const fields = def.params.map((p) => `b.${BLOCK_FIELDS[p.offset >> 2]}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
  return `
HookParams hookParamsOf(uint material, uint stride) {
  MaterialParams b = readMaterial(${REGION_HOOK}u * stride + material);
  return HookParams(${fields.join(', ')});
}
`;
}

/** A forward program's vertex and fragment texts with the hook composed in (forward.glsl.ts's, without it). */
export function hookForwardGlsl(vertex: string, fragment: string, def: HookDef): { vertex: string; fragment: string } {
  const problem = glHookProblem(def);
  if (problem !== null) fail(`hook '${def.name}' has ${problem}, which the WebGL 2 renderer does not draw yet`);
  if (!def.surface) return { vertex, fragment };
  // The user values (instance-layout.ts I_USER: pad0–pad2, an f32's bits each) as a flat varying of their own.
  let v = replaceOnce(vertex, GL_VARYING_ANCHOR('out'), `${GL_VARYING_ANCHOR('out')}\nflat out vec3 v_hookUser;`, 'the vertex varyings');
  v = replaceOnce(v, GL_IDS_ANCHOR, `${GL_IDS_ANCHOR}\n  v_hookUser = uintBitsToFloat(uvec3(f.inst.pad0, f.inst.pad1, f.inst.pad2));`, 'the vertex stage');
  let fr = replaceOnce(fragment, GL_VARYING_ANCHOR('in'), `${GL_VARYING_ANCHOR('in')}\nflat in vec3 v_hookUser;`, 'the fragment varyings');
  const hook = hookGlslNames(def.module, { environment: true, reserved: glslIdentifiers(fr) });
  const surface = hook.name('surface');
  // hooks.ts hookText's hookSurfaceApply: the hook's results replace the surface's.
  const glue = `
// ---- hook ${def.name}
${hook.text}${paramsGlsl(def)}
Surface hookSurfaceApply(Surface s0) {
  SurfaceHookIn h = ${surface}(SurfaceHookIn(s0.base, s0.alpha, s0.n, s0.roughness, s0.metallic, s0.occlusion, s0.emissive, v_world, v_uv.xy, frame.time.x, v_hookUser${def.params.length > 0 ? ', hookParamsOf(v_ids.x, frame.counts.w)' : ''}));
  Surface s = s0;
  s.base = h.base;
  s.alpha = h.alpha;
  s.n = h.normal;
  s.roughness = clamp(h.roughness, ${f(MIN_ROUGHNESS)}, 1.0);
  s.metallic = clamp(h.metallic, 0.0, 1.0);
  s.occlusion = h.occlusion;
  s.emissive = h.emissive;
  return s;
}
`;
  fr = replaceOnce(fr, GL_SURFACE_ANCHOR, `${glue}\nvoid main() {\n  Surface s = hookSurfaceApply(sampleSurface(gl_FrontFacing));`, 'the fragment entry');
  return { vertex: v, fragment: fr };
}

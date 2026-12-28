// Forward shader composition for scenes that can draw straight into an opaque canvas.
import { countShaderAnchor, editText } from '../../shaders/edit-text.ts';
import { DISPLAY_SURFACE_WGSL } from '../../shaders/post-tonemap.wgsl.ts';
import { moduleFeatures, type ForwardPipelines } from './forward-pipelines.ts';
import { baseVariant, variantHook, variantWord, variantWord2 } from './forward-variants.ts';
import { isShaderDef } from './hook-core.ts';
import { ALPHA_BLEND, FEATURE_ADDITIVE, FEATURE_DISPLAY_COLOR, FEATURE_GLASS, FEATURE_IMPOSTOR } from './materials.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';

/** The fragment entry points FRAME_DIRECT wraps, as every forward text but the impostor's writes them. */
const DIRECT_ENTRIES: readonly (readonly [string, string])[] = [
  ['fs_opaque', 'directSolidOpaque'],
  ['fs_mask', 'directSolidMask'],
];
const entryOf = (name: string): string => `@fragment\nfn ${name}(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {`;

/**
 * What FRAME_DIRECT appends: the output pass's colour path for a pixel that needs no post effect, applied per fragment
 * (shaders/output.wgsl.ts: exposure, tone mapping and sRGB through sceneToDisplay, then its triangular dither of
 * frame.post.y 8-bit steps from the same noise at the same pixel), and the wrapped entry points.
 */
const directText = (entries: typeof DIRECT_ENTRIES): string => `${DISPLAY_SURFACE_WGSL}
// Interleaved gradient noise (Jimenez 2014), in [0, 1): the output pass's dither noise (output.wgsl.ts ign).
fn directIgn(p: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

fn directColor(hdr: vec3f, p: vec2f) -> vec3f {
  let noise = directIgn(p) + directIgn(p + vec2f(37.0, 17.0)) - 1.0;
  return displaySurface(hdr) + noise * (frame.post.y / 255.0);
}
${entries.map(([entry, inner]) => `
${entryOf(entry)}
  let c = ${inner}(in, front);
  return vec4f(directColor(c.rgb, in.clip.xy), c.a);
}
`).join('')}`;

/** Names FRAME_DIRECT declares at module scope, which a hook drawn that way must not declare (direct-pass.ts). */
export const DIRECT_NAMES: readonly string[] = [
  ...[...directText(DIRECT_ENTRIES).matchAll(/^(?:fn|const)\s+([A-Za-z_]\w*)/gm)].map((m) => m[1]).filter((n) => !n.startsWith('fs_')),
  ...DIRECT_ENTRIES.map(([, inner]) => inner),
];

/** A forward text drawing straight into the canvas: its solid entry points become functions the wrappers call. */
export function directWgsl(text: string, name: string): string {
  const what = `${name}: drawing straight into the canvas`;
  // An alpha-to-coverage mask entry returns its sample mask beside the colour (shaders/material-states.wgsl.ts).
  const covered = text.includes('fn maskColor(');
  const entries = covered ? DIRECT_ENTRIES.slice(0, 1) : DIRECT_ENTRIES;
  if (covered) {
    text = editText(text, [['return Covered(c, coverMask);', 'return Covered(vec4f(directColor(c.rgb, in.clip.xy), c.a), coverMask);', 1]], what);
  }
  for (const [entry, inner] of entries) text = editText(text, [[entryOf(entry), `fn ${inner}(in: VsOut, front: bool) -> vec4f {`, 1]], what);
  return `${text}\n${directText(entries)}`;
}

/** Whether a forward text can be drawn straight into the canvas (it has the solid entry points FRAME_DIRECT wraps). */
export function directReady(text: string): boolean {
  return DIRECT_ENTRIES.every(([entry]) => countShaderAnchor(text, entryOf(entry)) === 1);
}

/**
 * Whether every variant a scene can draw can be drawn straight into the canvas: opaque or mask, not glass, additive,
 * an impostor or in display colour, not a rung-2 definition, and with a hook that takes none of FRAME_DIRECT's names
 * and whose text keeps the entry points it wraps.
 */
export function directVariantsOk(fp: ForwardPipelines, variants: Iterable<number>): boolean {
  for (const v of variants) {
    if (((baseVariant(v) % 6) / 2 | 0) === ALPHA_BLEND) return false;
    const word = variantWord(fp.features, v);
    if ((word & (FEATURE_GLASS | FEATURE_ADDITIVE | FEATURE_IMPOSTOR | FEATURE_DISPLAY_COLOR)) !== 0) return false;
    const id = variantHook(fp.features, v);
    if (id !== 0) {
      const hook = fp.hooks.list[id];
      if (hook === null || hook === undefined || isShaderDef(hook)) return false;
      for (const d of hook.module.decls) if (!d.env && DIRECT_NAMES.includes(d.name)) return false;
    } else if (!directReady(forwardModuleWgsl(moduleFeatures(word, variantWord2(fp.features, v))))) return false;
  }
  return true;
}

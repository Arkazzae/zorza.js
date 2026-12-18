import { stripGlslLineComments } from '../../gpu/hooks/wgsl-glsl.ts';

/**
 * The identifiers a GLSL text uses, comments and member names (after a '.') left out: what a hook joining it may not
 * declare as its own. More than its global names, which only renames a hook's local that needed no renaming.
 */
export function glslIdentifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of stripGlslLineComments(text).matchAll(/(?<![.\w])[A-Za-z_]\w*/g)) out.add(m[0]);
  return out;
}

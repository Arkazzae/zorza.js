/** Matches a shader module name with an optional frame-set suffix. */
export function hasName(names: readonly string[], name: string): boolean {
  return names.some(m => m === name || (m.startsWith(name) && /^\.f\d+$/.test(m.slice(name.length))));
}

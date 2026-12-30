/** Strip comments only for name checks. Block comments nest, and // inside one is ordinary text (wgsl-lex.ts). */
export function wgslCode(source: string): string {
  let code = '', depth = 0;
  for (let i = 0; i < source.length; i++) {
    if (source.startsWith('/*', i)) { depth++; i++; code += ' '; }
    else if (depth) {
      if (source.startsWith('*/', i)) { depth--; i++; }
    } else if (source.startsWith('//', i)) {
      i = source.indexOf('\n', i + 2);
      if (i < 0) break;
      code += '\n';
    } else code += source[i];
  }
  return code;
}

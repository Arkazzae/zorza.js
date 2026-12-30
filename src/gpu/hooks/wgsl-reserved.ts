// WGSL keywords and reserved words (WGSL spec §15.1–15.2): a struct field
// named like one fails shader compilation, so reject it at definition time.
export const WGSL_RESERVED = new Set((
  'alias break case const const_assert continue continuing default diagnostic discard else enable false fn for if let loop '
  + 'override requires return struct switch true var while '
  + 'NULL Self abstract active alignas alignof as asm asm_fragment async attribute auto await become binding_array cast catch '
  + 'class co_await co_return co_yield coherent column_major common compile compile_fragment concept const_cast consteval '
  + 'constexpr constinit crate debugger decltype delete demote demote_to_helper do dynamic_cast enum explicit export extends '
  + 'extern external fallthrough filter final finally friend from fxgroup get goto groupshared highp impl implements import '
  + 'inline instanceof interface layout lowp macro macro_rules match mediump meta mod module move mut mutable namespace new '
  + 'nil noexcept noinline nointerpolation non_coherent noncoherent noperspective null nullptr of operator package packoffset '
  + 'partition pass patch pixelfragment precise precision premerge priv protected pub public readonly ref regardless register '
  + 'reinterpret_cast require resource restrict self set shared sizeof smooth snorm static static_assert static_cast std '
  + 'subroutine super target template this thread_local throw trait try type typedef typeid typename typeof union unless '
  + 'unorm unsafe unsized use using varying virtual volatile wgsl where with writeonly yield'
).split(' '));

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

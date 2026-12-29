import { WGSL_RESERVED } from './wgsl-reserved.ts';

// The names GLSL ES 3.00 keeps for itself: the WGSL→GLSL translation (gpu/hooks/wgsl-glsl.ts) renames a hook's own names
// away from them, and an environment name, which the engine's GLSL glue declares as spelled, must not be one
// (hooks.ts refuses such a hook parameter when it is declared, and a scene such an instance field, on either backend).
// It loads with the hook modules, or for a scene that declares instance fields: no start fetches it.

/** GLSL ES 3.00 keywords, reserved words and built-in functions a WGSL name may be. */
export const GLSL_RESERVED: ReadonlySet<string> = new Set((
  'attribute const uniform varying layout centroid flat smooth break continue do for while switch case default if else in out inout ' +
  'float int void bool true false invariant discard return mat2 mat3 mat4 mat2x2 mat2x3 mat2x4 mat3x2 mat3x3 mat3x4 mat4x2 mat4x3 mat4x4 ' +
  'vec2 vec3 vec4 ivec2 ivec3 ivec4 bvec2 bvec3 bvec4 uint uvec2 uvec3 uvec4 lowp mediump highp precision sampler2D sampler3D samplerCube ' +
  'sampler2DShadow samplerCubeShadow sampler2DArray sampler2DArrayShadow isampler2D isampler3D isamplerCube isampler2DArray usampler2D ' +
  'usampler3D usamplerCube usampler2DArray struct attribute common partition active asm class union enum typedef template this goto inline ' +
  'noinline volatile public static extern external interface long short double half fixed unsigned superp input output hvec2 hvec3 hvec4 ' +
  'dvec2 dvec3 dvec4 fvec2 fvec3 fvec4 sampler3DRect filter image1D image2D image3D imageCube iimage1D iimage2D iimage3D iimageCube uimage1D ' +
  'uimage2D uimage3D uimageCube image1DArray image2DArray iimage1DArray iimage2DArray uimage1DArray uimage2DArray imageBuffer iimageBuffer ' +
  'uimageBuffer sampler1D sampler1DShadow sampler1DArray sampler1DArrayShadow isampler1D isampler1DArray usampler1D usampler1DArray ' +
  'sampler2DRect sampler2DRectShadow isampler2DRect usampler2DRect samplerBuffer isamplerBuffer usamplerBuffer sampler2DMS isampler2DMS ' +
  'usampler2DMS sampler2DMSArray isampler2DMSArray usampler2DMSArray sizeof cast namespace using resource patch sample subroutine coherent ' +
  'restrict readonly writeonly atomic_uint noperspective precise ' +
  'radians degrees sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh pow exp log exp2 log2 sqrt inversesqrt abs sign floor trunc ' +
  'round roundEven ceil fract mod min max clamp mix step smoothstep isnan isinf floatBitsToInt floatBitsToUint intBitsToFloat uintBitsToFloat ' +
  'packSnorm2x16 unpackSnorm2x16 packUnorm2x16 unpackUnorm2x16 packHalf2x16 unpackHalf2x16 length distance dot cross normalize faceforward ' +
  'reflect refract matrixCompMult outerProduct transpose determinant inverse lessThan lessThanEqual greaterThan greaterThanEqual equal ' +
  'notEqual any all not textureSize texture textureProj textureLod textureOffset texelFetch texelFetchOffset textureProjOffset ' +
  'textureLodOffset textureProjLod textureProjLodOffset textureGrad textureGradOffset textureProjGrad textureProjGradOffset dFdx dFdy fwidth ' +
  'main modf'
).split(/\s+/));

/** Whether GLSL ES 3.00 reserves `name`: a keyword, reserved word or built-in function, a gl_ prefix or a double underscore. */
export function glslReserves(name: string): boolean {
  return GLSL_RESERVED.has(name) || name.startsWith('gl_') || name.includes('__');
}

/** The words a name a game gives (a hook parameter or instance field, an instance field of a scene) may not be. */
export interface ReservedWords {
  readonly wgsl: ReadonlySet<string>;
  glsl(name: string): boolean;
}

/** Both languages' words, which load with the code that takes names from a game and not with any start. */
export const RESERVED_WORDS: ReservedWords = { wgsl: WGSL_RESERVED, glsl: glslReserves };

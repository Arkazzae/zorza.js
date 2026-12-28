// The typed textures a pass of a screen pass list samples (ScreenPassDesc.textures): their checks and declarations.
// The pass names them and their descriptions give their shapes, so a hook on its own has none, and screen-hooks.ts,
// which every scene with a screen hook downloads, knows nothing of them; screen-chain-plan.ts loads this for a list
// that names textures.

import { fail } from '../core/assert.ts';
import { RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import type { TexelDimension, TextureDesc } from '../scene-contract/content-types.ts';
import type { ScreenTexture } from './screen-hooks.ts';

/** At most this many typed textures a pass. */
const MAX_SCREEN_TEXTURES = 8;
const TEXTURE_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
/** WGSL types by shape. */
const SCREEN_TEXTURE_TYPES: Readonly<Record<TexelDimension, string>> = { '3d': 'texture_3d<f32>', '2d-array': 'texture_2d_array<f32>' };

/**
 * ScreenPassDesc.textures, checked: names that are none of the engine's, each with a typed texture. `textures` is what
 * the pass's shader declares, `descs` what it binds, in the same order.
 */
export function passTextures(where: string, given: unknown, engineNames: ReadonlySet<string>): { textures: ScreenTexture[]; descs: TextureDesc[] } {
  const textures: ScreenTexture[] = [], descs: TextureDesc[] = [];
  if (given === undefined) return { textures, descs };
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${where}: textures must be an object of the hook's texture names to typed textures (texelTexture)`);
  for (const [name, desc] of Object.entries(given as Record<string, TextureDesc | undefined>)) {
    if (!TEXTURE_NAME.test(name) || RESERVED_WORDS.wgsl.has(name) || RESERVED_WORDS.glsl(name)) fail(`${where}: texture name ${name} is not a lower-case letter followed by up to 31 letters or digits that neither WGSL nor GLSL reserves`);
    // Every name the pass's own shader declares starts with one of the two.
    if (engineNames.has(name) || /^(scene|screen)/.test(name)) fail(`${where}: texture name ${name} is a name of the engine's output shader; rename it`);
    const texels = desc?.texels;
    if (typeof texels?.make !== 'function' || (texels.dimension !== '3d' && texels.dimension !== '2d-array')) fail(`${where}: textures.${name} is not a typed texture made by texelTexture of zorzajs/texels`);
    textures.push({ name, dimension: texels.dimension });
    descs.push(desc!);
  }
  if (textures.length > MAX_SCREEN_TEXTURES) fail(`${where}: samples at most ${MAX_SCREEN_TEXTURES} textures, not ${textures.length}`);
  return { textures, descs };
}

/** The textures' declarations in the environment a pass's hook is checked and compiled with. */
export function textureEnvironment(textures: readonly ScreenTexture[]): string {
  if (textures.length === 0) return '';
  return `${textures.map((t, k) => `@group(1) @binding(${k}) var ${t.name}: ${SCREEN_TEXTURE_TYPES[t.dimension]};\n`).join('')}@group(1) @binding(${textures.length}) var screenSampler: sampler;\n`;
}

// KHR_materials_clearcoat code that only scenes with a coat need: the checks of a material's coat, its parameter block,
// its part of the group key and its maps in a WebGL 2 group. The scene build that first meets a material with
// a `clearcoat` (renderer.ts, gl/scene.ts) loads it into materials.ts coatCode before it checks the content; a scene
// edit's checks import it (edit-checks.ts), as the staging call that checks a coat is synchronous.
//
// A coat over glass samples, besides the engine's textures, up to seven optional maps in one fragment stage: the
// specular weight and colour maps, the transmission and thickness maps and the coat's strength, roughness and normal
// maps. A stage may sample only so many textures (WebGPU: maxSampledTexturesPerShaderStage, 16 by default; WebGL 2:
// MAX_TEXTURE_IMAGE_UNITS, 16 on many phones), so fitCoatGlass gives such a material what fits, before its feature
// word, tables and groups are made: first without the coat's normal map, then without its roughness map, then without
// the coat. Not without the strength map alone: a coat without its mask would cover what the artist left bare.
import { fail } from '../core/assert.ts';
import type { MaterialClearcoat, MaterialDesc } from '../scene-contract/content-types.ts';
import { UNIT_CLEARCOAT, UNIT_CLEARCOAT_NORMAL, UNIT_CLEARCOAT_ROUGHNESS } from '../../shaders/gl/forward-units.glsl.ts';
import { FRAME_GROUP, MATERIAL_GROUP } from './bindings.ts';
import { MATERIAL_FLOATS, MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT } from './material-layout.ts';
import type { ResolvedMaterial } from './content-defaults.ts';
import type { FogSpace } from './fog.ts';
import type { GlPrograms } from './gl/programs.ts';
import {
  glassMapsText, FEATURE_CLEARCOAT_ALL, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP, FEATURE_CLEARCOAT_ROUGHNESS_MAP,
  materialCoat, materialFeatures,
} from './materials.ts';
import { fragmentTextures, validateMaterial } from './material-options.ts';

/**
 * KHR_materials_clearcoat's numbers and textures (MaterialDesc.clearcoat), as material-options.ts validateMaterial reads them.
 */
export function checkClearcoat(m: MaterialDesc, where: string, textureCount: number): void {
  const c = m.clearcoat!;
  if (typeof c !== 'object') fail(`${where}: clearcoat must be an object`);
  for (const key of ['strength', 'roughness'] as const) {
    const v = c[key];
    if (v !== undefined && !(typeof v === 'number' && v >= 0 && v <= 1)) fail(`${where}: clearcoat.${key} must be a number in [0, 1], not ${String(v)}`);
  }
  if (c.normalScale !== undefined && !(typeof c.normalScale === 'number' && Number.isFinite(c.normalScale))) fail(`${where}: clearcoat.normalScale must be a finite number`);
  for (const key of ['strengthTexture', 'roughnessTexture', 'normalTexture'] as const) {
    const t = c[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: clearcoat.${key} ${t} out of range`);
  }
  if (c.uv !== undefined) {
    if (c.uv.length < 6) fail(`${where}: clearcoat.uv needs 6 numbers`);
    for (let k = 0; k < 6; k++) if (!Number.isFinite(c.uv[k])) fail(`${where}: clearcoat.uv has a non-finite number`);
  }
}

/**
 * Material i's coat block of `data` (material-layout.ts MC_*), for `n` materials: read by the coat variants only, so
 * only a coated material writes one. `place` writes the placement `uv` at a linear and an offset float.
 */
export function packCoat(
  data: Float32Array, n: number, i: number, c: MaterialClearcoat, uv: ArrayLike<number>, place: (linear: number, offset: number, t: ArrayLike<number>) => void,
): void {
  const cb = (REGION_CLEARCOAT * n + i) * MATERIAL_FLOATS;
  data[cb + MC_FACTORS] = c.strength ?? 0;
  data[cb + MC_FACTORS + 1] = c.roughness ?? 0;
  data[cb + MC_FACTORS + 2] = c.normalScale ?? 1;
  place(cb + MC_UV_LINEAR, cb + MC_UV_OFFSET, uv);
}

/** The coat's part of a material's group key (materials.ts materialGroupKeys): its bits and its textures. */
export function coatKey(word: number, c: MaterialClearcoat): string {
  return `|c${(word & FEATURE_CLEARCOAT_ALL) >> 17}|${c.strengthTexture ?? -1}|${c.roughnessTexture ?? -1}|${c.normalTexture ?? -1}`;
}

/**
 * The coat's maps of a WebGL 2 group (gl/scene.ts GlMaterialGroup.coat), the ones its word samples, in the formats
 * WebGPU's group takes them (whiteLinear, flatNormal); null where it samples none.
 */
export function glCoatMaps<T>(c: MaterialClearcoat, word: number, pick: (t: number | undefined, usage: string, want: string) => T | null): (T | null)[] {
  return [
    word & FEATURE_CLEARCOAT_MAP ? pick(c.strengthTexture, 'clearcoat', 'rgba8unorm') : null,
    word & FEATURE_CLEARCOAT_ROUGHNESS_MAP ? pick(c.roughnessTexture, 'clearcoat roughness', 'rgba8unorm') : null,
    word & FEATURE_CLEARCOAT_NORMAL_MAP ? pick(c.normalTexture, 'clearcoat normal', 'rg8unorm') : null,
  ];
}

/** The WebGL 2 units of the coat's maps, in glCoatMaps' order. */
const COAT_UNITS = [UNIT_CLEARCOAT, UNIT_CLEARCOAT_ROUGHNESS, UNIT_CLEARCOAT_NORMAL];

/** Binds a WebGL 2 group's coat maps (glCoatMaps): the first two share the glass maps' units, bound again here. */
export function bindGlCoat<T extends { readonly handle: WebGLTexture }>(
  maps: readonly (T | null)[], sampler: WebGLSampler, bind: (unit: number, texture: WebGLTexture, sampler: WebGLSampler) => void,
): void {
  for (let k = 0; k < 3; k++) if (maps[k] !== null) bind(COAT_UNITS[k], maps[k]!.handle, sampler);
}

/**
 * Whether a material draws a clear coat over glass (coat-glass.ts, gl/coat-glass.ts): materials.ts materialCoat over
 * hasGlass.
 */
function coatOverGlass(m: MaterialDesc): boolean {
  return materialCoat(m) !== null && m.glass != null && m.glass.transmission > 0;
}

/**
 * The materials to build with: `materials`, where a coat over glass that `fits` refuses (it gets the material as it
 * would be drawn) loses its coat's normal map, then its roughness map, then its coat, until it fits; without its coat
 * it is the glass it would be without one, fitting or not. One console warning names each such material, what it is
 * drawn without and `limit`. `textureCount` checks a material before its word is read (material-options.ts validateMaterial).
 */
export function fitCoatGlass<M extends ResolvedMaterial>(
  materials: readonly M[], textureCount: number, fits: (m: M) => boolean, limit: number,
): M[] {
  return materials.map((m, i) => {
    if (!coatOverGlass(m)) return m;
    const coat = materialCoat(m)!;
    validateMaterial(m, i, textureCount);
    if (fits(m)) return m;
    const steps: [M, string][] = [];
    if (coat.normalTexture != null) steps.push([{ ...m, clearcoat: { ...coat, normalTexture: undefined } }, "its coat's normal map"]);
    if (coat.roughnessTexture != null) {
      steps.push([{ ...m, clearcoat: { ...coat, normalTexture: undefined, roughnessTexture: undefined } },
        `its coat's ${coat.normalTexture != null ? 'normal and roughness maps' : 'roughness map'}`]);
    }
    steps.push([{ ...m, clearcoat: undefined }, 'its clear coat']);
    const [fitted, without] = steps.find(([s]) => fits(s)) ?? steps.at(-1)!;
    console.warn(`[zorza] material ${i} (${m.name}): a clear coat over glass is drawn without ${without}, as one shader stage samples at most ${limit} textures here`);
    return fitted;
  });
}

/**
 * Sampled textures of a coat-over-glass variant: the frame's, the material's four, `targets` (the capture, and two more
 * with media) and its maps, which the glass code loaded before counts (materials.ts glassMapsText).
 */
export function coatGlassTextures(word: number, targets: number): number {
  let n = fragmentTextures(FRAME_GROUP) + fragmentTextures(MATERIAL_GROUP) + targets;
  for (let m = glassMapsText.wgsl!.maps(word); m !== 0; m &= m - 1) n++;
  return n;
}

/**
 * Whether a coat over glass fits a WebGPU stage of `limit` textures (maxSampledTexturesPerShaderStage), with
 * the scene's fog space, its glass path and, with `media`, the volumetric glass's two textures (FRAME_VOLUME_GLASS).
 */
export function coatGlassFits(fog: FogSpace | null, glassFallback: boolean, media: boolean, limit: number): (m: MaterialDesc) => boolean {
  const targets = glassFallback ? 0 : media ? 3 : 1;
  return (m) => coatGlassTextures(materialFeatures(m, fog, glassFallback), targets) <= limit;
}

/** What a scene build hands webGpuCoats and glCoats: its content, whose materials they may replace. */
interface CoatContent { readonly materials: readonly ResolvedMaterial[]; readonly textures: readonly unknown[] }

/**
 * The content a WebGPU scene builds with: as it is, or with each coat over glass fitted to the `device`'s stage
 * (maxSampledTexturesPerShaderStage; coatGlassFits), with the scene's fog space, glass path and volumetric `media`
 * (FRAME_VOLUME_GLASS). The code that counts the maps of glass loads for it.
 */
async function webGpuCoats<C extends CoatContent>(
  content: C, fog: FogSpace | null, glassFallback: boolean, media: boolean, device: GPUDevice,
): Promise<C> {
  if (!content.materials.some(coatOverGlass)) return content;
  glassMapsText.wgsl ??= (await import('./coat-glass.ts')).COAT_GLASS;
  const limit = device.limits.maxSampledTexturesPerShaderStage;
  return { ...content, materials: fitCoatGlass(content.materials, content.textures.length, coatGlassFits(fog, glassFallback, media, limit), limit) } as C;
}

/**
 * The content a WebGL 2 scene builds with: as it is, or with each coat over glass fitted to the context
 * (gl/coat-glass.ts coatGlassFits) with the scene's fog space, glass path, `custom` environment and volumetric `media`.
 * With a null `gl` the scene fits all its materials itself (gl/unit-fit.ts), and the content stays as it is.
 * `load` gives its code into `programs`: gl/scene.ts holds that import, so that the bundler counts what the WebGL 2
 * start has loaded by then (program-store.ts) as loaded and leaves it in its chunk.
 */
async function glCoats<C extends CoatContent>(
  content: C, programs: GlPrograms, gl: WebGL2RenderingContext | null, fog: FogSpace | null, glassFallback: boolean, custom: boolean, media: boolean,
  load: () => Promise<typeof import('./gl/coat-glass.ts')>,
): Promise<C> {
  if (!content.materials.some(coatOverGlass)) return content;
  const text = programs.coatGlass ??= (await load()).GL_COAT_GLASS;
  if (gl === null) return content;
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  return { ...content, materials: fitCoatGlass(content.materials, content.textures.length, text.fits(fog, glassFallback, custom, media, limit), limit) } as C;
}

/**
 * What materials.ts and the backends call through coatCode: the code that loads this module sets coatCode.m to it.
 * Short keys, as a bundler keeps an object's keys in the start code that reads them.
 */
export const COAT = { check: checkClearcoat, pack: packCoat, key: coatKey, glMaps: glCoatMaps, glBind: bindGlCoat, gpu: webGpuCoats, gl: glCoats };

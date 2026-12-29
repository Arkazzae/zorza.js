// Wavefront MTL material libraries (Wavefront "MTL material format", with the PBR keywords Pr, Pm and norm that
// common writers add), read into MaterialDesc and written from it.

import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import type { MaterialDesc, TextureDesc, TextureUsage } from '../scene-contract/content-types.ts';
import { Lines, tokens, type Losses } from './common.ts';

/** Gives the bytes or text of a side file (a material library or a texture) by the path the file names it with. */
export type ResolveFile = (path: string, signal?: AbortSignal) => Uint8Array | string | null | undefined | Promise<Uint8Array | string | null | undefined>;

export interface MtlMap {
  readonly path: string;
  readonly clamp: boolean;
  /** -bm. */
  readonly scale: number | null;
}

export interface MtlMaterial {
  readonly name: string;
  kd?: number[];
  ks?: number[];
  ke?: number[];
  ns?: number;
  alpha?: number;
  pr?: number;
  pm?: number;
  ior?: number;
  mapKd?: MtlMap;
  mapKe?: MtlMap;
  mapBump?: MtlMap;
  mapNormal?: MtlMap;
}

/** Arguments each texture option takes; -o, -s and -t take one to three numbers. */
const OPTION_ARGS: Readonly<Record<string, number>> = {
  '-blendu': 1, '-blendv': 1, '-boost': 1, '-mm': 2, '-texres': 1, '-clamp': 1, '-imfchan': 1, '-bm': 1, '-cc': 1, '-type': 1,
};

function mapOf(args: string[], key: string, where: string, losses: Losses): MtlMap {
  let i = 0, clamp = false, scale: number | null = null;
  while (i < args.length - 1 && args[i].startsWith('-')) {
    const option = args[i++];
    if (option === '-o' || option === '-s' || option === '-t') {
      for (let k = 0; k < 3 && i < args.length - 1 && !Number.isNaN(Number(args[i])); k++) i++;
      losses.add(`${key} ${option}`, 'texture placement is not applied');
      continue;
    }
    const n = OPTION_ARGS[option];
    if (n === undefined) { losses.add(`${key} ${option}`, 'unknown texture option'); continue; }
    if (option === '-clamp') clamp = args[i] === 'on';
    else if (option === '-bm') {
      scale = Number(args[i]);
      if (!Number.isFinite(scale)) fail(`${where}: -bm needs a number`);
    } else losses.add(`${key} ${option}`, 'texture option not applied');
    i += n;
  }
  const path = args.slice(i).join(' ').replaceAll('\\', '/');
  if (path === '') fail(`${where}: ${key} names no file`);
  return { path, clamp, scale };
}

/**
 * The material name of a `newmtl` or `usemtl` line: all that follows the keyword, without the spaces around it.
 * Spaces inside and `#` belong to the name ('wood  dark', 'Material #25'), so no comment can follow a name.
 */
export const materialName = (line: string): string => line.trim().slice(6).trim();

export function parseMtl(fn: string, text: string, file: string, into: Map<string, MtlMaterial>, losses: Losses): void {
  // A server's error page, or another file under the library's name: the model is worth having without it.
  if (!/^[ \t]*newmtl(\s|$)/m.test(text) && /^[ \t]*[^#\s]/m.test(text)) {
    losses.add(`mtllib ${file}`, 'not a material library: it has no newmtl');
    return;
  }
  const lines = new Lines(text);
  let m: MtlMaterial | null = null;
  for (let line = lines.next(); line !== null; line = lines.next()) {
    const t = tokens(line);
    if (t.length === 0 || t[0].startsWith('#')) continue;
    const [key, ...args] = t;
    const where = `${fn}: ${file}: line ${lines.line}`;
    if (key === 'newmtl') {
      m = { name: materialName(line) };
      into.set(m.name, m);
      continue;
    }
    if (m === null) fail(`${where}: '${key.slice(0, 40)}' before any newmtl`);
    const number = (i = 0): number => {
      const v = Number(args[i]);
      if (args[i] === undefined || !Number.isFinite(v)) fail(`${where}: ${key} needs a number`);
      return v;
    };
    const color = (): number[] | undefined => {
      if (args[0] === 'spectral' || args[0] === 'xyz') { losses.add(`${key} ${args[0]}`, 'only RGB colours are read'); return undefined; }
      if (args.length !== 1 && args.length < 3) { losses.add(key, 'a colour needs one number or three; it is not read'); return undefined; }
      const r = Math.max(0, number(0));
      return args.length >= 3 ? [r, Math.max(0, number(1)), Math.max(0, number(2))] : [r, r, r];
    };
    const unit = (v: number): number => Math.min(1, Math.max(0, v));
    switch (key) {
      case 'Kd': m.kd = color(); break;
      case 'Ks': m.ks = color(); break;
      case 'Ke': m.ke = color(); break;
      case 'Ns': m.ns = Math.max(0, number()); break;
      case 'd': m.alpha = unit(args[0] === '-halo' ? number(1) : number()); break;
      case 'Tr': m.alpha ??= unit(1 - number()); break;
      case 'Pr': m.pr = unit(number()); break;
      case 'Pm': m.pm = unit(number()); break;
      case 'Ni': m.ior = Math.max(1, number()); break;
      case 'map_Kd': m.mapKd = mapOf(args, key, where, losses); break;
      case 'map_Ke': m.mapKe = mapOf(args, key, where, losses); break;
      case 'map_Bump': case 'map_bump': case 'bump': m.mapBump = mapOf(args, 'map_Bump', where, losses); break;
      case 'norm': m.mapNormal = mapOf(args, key, where, losses); break;
      default: losses.add(key, 'material statement not read');
    }
  }
}

/** True for a PNG or JPEG with one channel of colour: what a height map is, and a tangent-space normal map is not. */
function isGrayscale(b: Uint8Array): boolean {
  if (b.length > 25 && b[0] === 0x89 && b[1] === 0x50) return b[25] === 0 || b[25] === 4;
  if (b[0] !== 0xff || b[1] !== 0xd8) return false;
  for (let at = 2; at + 9 < b.length && b[at] === 0xff;) {
    const marker = b[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return b[at + 9] === 1;
    at += 2 + (b[at + 2] << 8 | b[at + 3]);
  }
  return false;
}

function mimeOf(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return null;
}

/**
 * The materials named by the faces, in that order. `file` reads a side file, within the import's limits.
 * A name no library defines gives a default material.
 */
export async function buildMaterials(
  names: readonly string[], library: ReadonlyMap<string, MtlMaterial>, file: (path: string) => Promise<Uint8Array | null>, losses: Losses,
): Promise<{ materials: MaterialDesc[]; textures: TextureDesc[] }> {
  const textures: TextureDesc[] = [];
  const indexOf = new Map<string, number>();
  const texture = async (map: MtlMap, usage: TextureUsage, key: string, height = false): Promise<number | undefined> => {
    const id = `${usage}\n${map.path}`;
    const known = indexOf.get(id);
    if (known !== undefined) return known;
    const bytes = await file(map.path);
    if (bytes === null) { losses.add(`${key} ${map.path}`, 'the texture was not resolved'); return undefined; }
    const mime = mimeOf(bytes);
    if (mime === null) { losses.add(`${key} ${map.path}`, 'only PNG, JPEG and WebP textures are read'); return undefined; }
    if (height && isGrayscale(bytes)) { losses.add(`${key} ${map.path}`, 'a grayscale height map is not converted to a normal map'); return undefined; }
    indexOf.set(id, textures.length);
    textures.push({ name: map.path, usage, bytes, mime });
    return textures.length - 1;
  };
  const materials: MaterialDesc[] = [];
  for (const name of names) {
    const m = library.get(name);
    if (m === undefined) {
      if (name !== 'default') losses.add(`usemtl ${name}`, 'no library defines the material; a default one is used');
      materials.push({ name });
      continue;
    }
    const ks = m.ks ? Math.min(1, Math.max(...m.ks)) : m.ns === undefined ? 0 : 1;
    let roughness = m.pr;
    if (roughness === undefined) {
      // Blinn-Phong's exponent as GGX roughness, sqrt(2 / (Ns + 2)); a weak specular colour draws it towards 1.
      const sharp = m.ns === undefined ? 0.5 : Math.min(1, Math.sqrt(2 / (m.ns + 2)));
      roughness = 1 - (1 - sharp) * ks;
      if (ks > 0) losses.add('Ks', 'the specular colour and exponent became a roughness estimate');
    }
    const colorTexture = m.mapKd ? await texture(m.mapKd, 'color', 'map_Kd') : undefined;
    const emissiveTexture = m.mapKe ? await texture(m.mapKe, 'emissive', 'map_Ke') : undefined;
    const bump = m.mapNormal ?? m.mapBump;
    const normalTexture = bump ? await texture(bump, 'normal', m.mapNormal ? 'norm' : 'map_Bump', !m.mapNormal) : undefined;
    const clamps = new Set([m.mapKd, m.mapKe, bump].filter((x) => x !== undefined).map((x) => x.clamp));
    if (clamps.size > 1) losses.add('-clamp', 'a material has one wrap mode for all its textures; repeat is used');
    // Many writers put `Ni 1` everywhere, which would take the highlight away from an opaque surface.
    const refracts = m.ior !== 1 || (m.alpha ?? 1) < 1;
    if (!refracts) losses.add('Ni', 'an index of refraction of 1 on an opaque material is not applied');
    if (m.pr !== undefined && m.ks) losses.add('Ks', 'Pr gives the roughness; the specular colour is not read');
    materials.push({
      name,
      ...(m.kd ? { color: m.kd } : {}),
      ...(m.ke ? { emissive: m.ke } : emissiveTexture !== undefined ? { emissive: [1, 1, 1] } : {}),
      roughness,
      metallic: m.pm ?? 0,
      ...(m.ior !== undefined && refracts ? { ior: m.ior } : {}),
      ...(m.alpha !== undefined && m.alpha < 1 ? { alpha: m.alpha, alphaMode: 'blend' as const } : {}),
      ...(colorTexture !== undefined ? { colorTexture } : {}),
      ...(emissiveTexture !== undefined ? { emissiveTexture } : {}),
      ...(normalTexture !== undefined ? { normalTexture, ...(bump!.scale !== null ? { normalScale: bump!.scale } : {}) } : {}),
      ...(clamps.size === 1 && clamps.has(true) ? { wrap: 'clamp' as const } : {}),
    });
  }
  for (const name of library.keys()) if (!names.includes(name)) losses.add(`newmtl ${name}`, 'no face uses the material');
  return { materials, textures };
}

const WRITTEN = new Set([
  'name', 'color', 'alpha', 'emissive', 'roughness', 'metallic', 'ior', 'alphaMode', 'normalScale', 'colorTexture',
  'normalTexture', 'emissiveTexture', 'wrap',
]);

const EXTENSIONS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/** A number as short as keeps a float32. */
export const num = (v: number): string => String(Number(Math.fround(v).toPrecision(9)));

function rgb(value: string | ArrayLike<number> | undefined, fallback: number, where: string): number[] {
  if (value === undefined) return [fallback, fallback, fallback];
  if (typeof value !== 'string') return [value[0], value[1], value[2]];
  const out = [0, 0, 0];
  if (!hexToLinear(out, value)) fail(`${where}: '${value}' is not '#rrggbb'`);
  return out;
}

export function writeMtl(
  fn: string, materials: readonly { readonly name: string; readonly desc: MaterialDesc }[], textures: readonly TextureDesc[] | undefined,
  base: string, losses: Losses,
): { mtl: string; files: Record<string, Uint8Array> } {
  const files: Record<string, Uint8Array> = {};
  const written = new Map<number, string>();
  const fileOf = (index: number, key: string, name: string): string | null => {
    const known = written.get(index);
    if (known !== undefined) return known;
    const t = textures?.[index];
    if (t === undefined) return fail(`${fn}: material '${name}': ${key} ${index} is not in textures`);
    const extension = t.mime === undefined ? undefined : EXTENSIONS[t.mime];
    if (t.bytes === undefined || extension === undefined) {
      losses.add(`material '${name}'.${key}`, 'only textures held as PNG, JPEG or WebP bytes are written');
      return null;
    }
    const path = `${base}_texture${index}.${extension}`;
    files[path] = t.bytes;
    written.set(index, path);
    return path;
  };
  const out = ['# written by zorzajs'];
  for (const { name, desc: m } of materials) {
    const where = `${fn}: material '${name}'`;
    const roughness = m.roughness ?? 1, alpha = m.alpha ?? 1;
    out.push(
      `newmtl ${name}`,
      `Kd ${rgb(m.color, 1, where).map(num).join(' ')}`,
      `Ks 0.5 0.5 0.5`,
      `Ns ${num(2 / Math.max(roughness, 0.03) ** 2 - 2)}`,
      `Pr ${num(roughness)}`,
      `Pm ${num(m.metallic ?? 0)}`,
      `Ke ${rgb(m.emissive, 0, where).map(num).join(' ')}`,
      `d ${num(alpha)}`,
    );
    if (m.ior !== undefined) out.push(`Ni ${num(m.ior)}`);
    const clamp = m.wrap === 'clamp' ? '-clamp on ' : '';
    for (const [key, keyword] of [['colorTexture', 'map_Kd'], ['emissiveTexture', 'map_Ke'], ['normalTexture', 'norm']] as const) {
      const index = m[key];
      if (index === undefined) continue;
      const path = fileOf(index, key, name);
      const bm = keyword === 'norm' && m.normalScale !== undefined ? `-bm ${num(m.normalScale)} ` : '';
      if (path !== null) out.push(`${keyword} ${clamp}${bm}${path}`);
    }
    for (const key of Object.keys(m)) {
      if (!WRITTEN.has(key) && m[key as keyof MaterialDesc] !== undefined) losses.add(`material '${name}'.${key}`, 'MTL has no statement for it');
    }
    const mode = m.alphaMode ?? 'opaque';
    if (mode === 'mask' || mode === 'additive' || (mode === 'blend' && alpha >= 1)) {
      losses.add(`material '${name}'.alphaMode`, `MTL does not say '${mode}'`);
    }
  }
  out.push('');
  return { mtl: out.join('\n'), files };
}

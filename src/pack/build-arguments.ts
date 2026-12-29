// The checks buildPack (build.ts preparePack) and PackWorkers.build (workers.ts) make of a build's arguments before they
// read anything else, so the two refuse the same arguments with the same error where a property read or a call would
// throw a TypeError: inputs that are no array of PackInput, a hole in one of its arrays (a missing entry, as null is),
// bytes that are no Uint8Array, an option of the wrong kind. A module of its own and light: the pack workers' client
// imports it.

import { positionStepProblem } from '../asset/position-grid.ts';
import { PackError } from '../asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, TEXTURE_BLOCK_FORMATS } from '../asset/texture-variant-formats.ts';
import type { BuildOptions, PackInput } from './build.ts';
import { GlbError, type PackBudget } from './limits.ts';

/**
 * A family of block formats the packer can make: 'bc' is BC7 and BC5, which desktop GPUs sample; 'astc' ASTC and 'etc2'
 * ETC2 and EAC, which phones sample.
 */
export type TextureCompressionName = 'bc' | 'astc' | 'etc2';
export const TEXTURE_COMPRESSION_NAMES: readonly TextureCompressionName[] = ['bc', 'astc', 'etc2'];

/** The footprints of the ASTC formats the packer encodes, as "WxH". */
const ASTC_BLOCKS = TEXTURE_BLOCK_FORMATS.flatMap((f) => (BLOCK_FORMAT_INFO[f].family === 'astc' ? [`${BLOCK_FORMAT_INFO[f].blockWidth}x${BLOCK_FORMAT_INFO[f].blockHeight}`] : []));

/** `value` as a string, or its type when it has none (an object without a prototype). */
function text(value: unknown): string {
  try { return String(value); } catch { return typeof value; }
}

/** `value` as a message shows it: as JSON where it has a JSON form, else as text. */
function shown(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch { /* A BigInt, or a cycle. */ }
  return text(value);
}

/** Whether `value` is an object a field may be read from. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export type SceneOptions = Pick<PackInput, 'scene' | 'authored' | 'extras' | 'sharedGeometry' | 'positionStep'>;

/** Snapshot by index before loadGlb yields to fetch. The file itself decides the upper bound on scene. */
export function sceneOptions(input: SceneOptions, path: string): SceneOptions {
  const { scene, authored, extras, sharedGeometry, positionStep } = input;
  const out: SceneOptions = {};
  if (positionStep !== undefined) {
    const problem = positionStepProblem(positionStep);
    if (problem !== null) throw new GlbError(`${path}: ${problem}`);
    out.positionStep = positionStep;
  }
  if (sharedGeometry !== undefined) {
    if (typeof sharedGeometry !== 'boolean') throw new GlbError(`${path}: sharedGeometry must be a boolean`);
    out.sharedGeometry = sharedGeometry;
  }
  if (scene !== undefined) {
    if (!Number.isSafeInteger(scene) || scene < 0) throw new GlbError(`${path}: scene must be a nonnegative integer`);
    out.scene = scene;
  }
  if (authored !== undefined) {
    if (typeof authored !== 'boolean') throw new GlbError(`${path}: authored must be a boolean`);
    out.authored = authored;
  }
  if (extras !== undefined) {
    if (!Array.isArray(extras)) throw new GlbError(`${path}: extras must be an array of keys`);
    if (extras.length && !authored) throw new GlbError(`${path}: extras requires authored: true`);
    out.extras = listed(extras, (key, i) => {
      if (typeof key !== 'string' || !key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new GlbError(`${path}: extras[${i}] is not a valid key`);
      }
      return key;
    });
  }
  return out;
}

/**
 * Refuses inputs that are not an array of PackInput: each entry an object (a hole counts as missing) whose `bytes` is a
 * Uint8Array, whose `textureVariants` and `volumes`, when given, are arrays of objects whose `bytes` are Uint8Arrays.
 * What the entries say beyond that, the build reads and refuses as it goes.
 */
export function checkInputs(inputs: unknown): void {
  if (!Array.isArray(inputs)) throw new PackError('a build takes an array of PackInput');
  for (let i = 0; i < inputs.length; i++) {
    const input: unknown = inputs[i];
    if (!isObject(input)) throw new PackError(`input ${i} is not a PackInput`);
    if (!(input.bytes instanceof Uint8Array)) throw new PackError(`input ${i} has bytes that are not a Uint8Array`);
    for (const key of ['textureVariants', 'volumes'] as const) {
      const list: unknown = input[key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) throw new PackError(`input ${i} has ${key} that are not an array`);
      for (let j = 0; j < list.length; j++) {
        const entry: unknown = list[j], object = isObject(entry);
        if (object && entry.bytes instanceof Uint8Array) continue;
        // Each message whole, as the production build codes it (tools/error-codes.ts).
        if (key === 'textureVariants') {
          if (!object) throw new PackError(`input ${i} has a texture variant ${j} that is not an object`);
          throw new PackError(`input ${i} has a texture variant ${j} whose bytes are not a Uint8Array`);
        }
        if (!object) throw new PackError(`input ${i} has a volume ${j} that is not an object`);
        throw new PackError(`input ${i} has a volume ${j} whose bytes are not a Uint8Array`);
      }
    }
  }
}

/**
 * The options of a build, each read once, as an object of their own: refused when they are not BuildOptions (not an
 * object, or an option of another kind than its own, as BuildOptions describes each). `compress` names other than its
 * families and an `astcBlock` that is not an ASTC footprint are refused with a GlbError, as they always were; everything
 * else with a PackError.
 */
export function checkBuildOptions(options: unknown): BuildOptions {
  if (!isObject(options)) throw new PackError('a build takes its options as an object');
  const { order, compressToc, smallImageBytes, nodeAnimation, compress, astcBlock, encode, imageFallback, codecs, budget, library } = options as Record<keyof BuildOptions, unknown>;
  if (order !== undefined && order !== 'priority' && order !== 'input') throw new PackError(`PackBuildOptions.order ${shown(order)} is neither "priority" nor "input"`);
  if (compressToc !== undefined && typeof compressToc !== 'boolean') throw new PackError(`PackBuildOptions.compressToc ${shown(compressToc)} is not true or false`);
  if (smallImageBytes !== undefined && !(typeof smallImageBytes === 'number' && smallImageBytes >= 0)) {
    throw new PackError(`PackBuildOptions.smallImageBytes ${shown(smallImageBytes)} is not a number of bytes`);
  }
  if (nodeAnimation !== undefined && typeof nodeAnimation !== 'boolean') throw new PackError(`PackBuildOptions.nodeAnimation ${shown(nodeAnimation)} is not true or false`);
  if (compress !== undefined) {
    if (!Array.isArray(compress)) throw new PackError(`PackBuildOptions.compress ${shown(compress)} is not an array of families: bc, astc and etc2`);
    for (let i = 0; i < compress.length; i++) {
      const family: unknown = compress[i];
      if (!(TEXTURE_COMPRESSION_NAMES as readonly unknown[]).includes(family)) throw new GlbError(`PackBuildOptions.compress has ${shown(family)}; it takes bc, astc and etc2`);
    }
  }
  if (astcBlock !== undefined && !(Array.isArray(astcBlock) && astcBlock.length === 2 && typeof astcBlock[0] === 'number' &&
      typeof astcBlock[1] === 'number' && ASTC_BLOCKS.includes(`${astcBlock[0]}x${astcBlock[1]}`))) {
    throw new GlbError(`PackBuildOptions.astcBlock ${shown(astcBlock)} is not an ASTC footprint: 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10 or 12x12`);
  }
  if (encode !== undefined && typeof encode !== 'function') throw new PackError('PackBuildOptions.encode is not a function');
  if (imageFallback !== undefined && typeof imageFallback !== 'boolean') throw new PackError(`PackBuildOptions.imageFallback ${shown(imageFallback)} is not true or false`);
  if (codecs !== undefined) {
    if (!isObject(codecs)) throw new PackError('PackBuildOptions.codecs is not an object');
    for (const name of ['deflateRaw', 'inflate', 'zstdDecompress'] as const) {
      const codec: unknown = codecs[name];
      if (codec !== undefined && typeof codec !== 'function') throw new PackError(`PackBuildOptions.codecs.${name} is not a function`);
    }
  }
  checkBudgetOption(budget);
  if (library !== undefined) {
    const { name, toc } = isObject(library) ? library : {} as Record<string, unknown>;
    if (typeof name !== 'string' || name === '' || !isObject(toc) || !Array.isArray(toc.textures)) {
      throw new PackError('PackBuildOptions.library needs a name and the toc of an opened pack: { name, toc: pack.toc }');
    }
    if (toc.library !== undefined) throw new PackError(`PackBuildOptions.library '${name}' uses a library itself; a library holds its own textures`);
  }
  const own: Record<string, unknown> = {
    order, compressToc, smallImageBytes, nodeAnimation, compress, astcBlock, encode, imageFallback, codecs, budget, library,
  } satisfies Record<keyof BuildOptions, unknown>;
  for (const key of Object.keys(own)) if (own[key] === undefined) delete own[key];
  return own as BuildOptions;
}

/** Refuses, before any input is read, a budget option whose numbers are not non-negative integers. */
export function checkBudgetOption(budget: unknown): asserts budget is PackBudget | undefined {
  if (budget === undefined) return;
  if (!isObject(budget)) throw new PackError(`PackBuildOptions.budget ${text(budget)} is not an object`);
  for (const key of ['bytes', 'steps'] as const) {
    const v = budget[key];
    if (v !== undefined && !(Number.isSafeInteger(v) && (v as number) >= 0)) {
      throw new PackError(`PackBuildOptions.budget.${key} ${text(v)} is not a non-negative integer`);
    }
  }
}

/** The options of a build on pack workers, as buildPack reads its own, and transferInputs. */
const OPTION_FIELDS = {
  order: 1, compressToc: 1, smallImageBytes: 1, nodeAnimation: 1, compress: 1, astcBlock: 1, encode: 1, imageFallback: 1, codecs: 1,
  budget: 1, library: 1, transferInputs: 1,
} satisfies Record<keyof BuildOptions | 'transferInputs', 1>;

/**
 * `options` as buildPack reads them, into an object of their own: each option read once by name, its own or inherited,
 * a getter's included, and transferInputs; the entries of compress and astcBlock by index, and budget's bytes and steps
 * by name. What is not an object stays as it is, for checkBuildOptions to refuse.
 */
export function namedOptions(options: unknown, forLoad = false): unknown {
  if (!isObject(options)) return options;
  const own: Record<string, unknown> = {};
  for (const key in OPTION_FIELDS) {
    if (forLoad && key === 'transferInputs') continue;
    const v = options[key];
    if (v !== undefined) own[key] = v;
  }
  for (const key of ['compress', 'astcBlock'] as const) {
    const list = own[key];
    if (Array.isArray(list)) own[key] = listed(list, (v) => v);
  }
  const budget = own.budget;
  if (forLoad && Array.isArray(budget)) throw new PackError('PackBuildOptions.budget is not an object');
  if (isObject(budget)) {
    const kept: Record<string, unknown> = {};
    for (const key of ['bytes', 'steps'] as const) {
      const v = budget[key];
      if (v !== undefined) kept[key] = v;
    }
    own.budget = kept;
  }
  return own;
}

/** The entries of `list` by index up to its length, read once each, as checkInputs reads them; a hole reads as undefined. */
export function listed<T>(list: readonly unknown[], map: (v: unknown, i: number) => T): T[] {
  const out: T[] = [];
  for (let i = 0, n = list.length; i < n; i++) out.push(map(list[i], i));
  return out;
}

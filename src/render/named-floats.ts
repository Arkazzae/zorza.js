// Loaded only for shader hooks and scenes that declare custom instance fields.
import { fail } from '../core/assert.ts';
import type { ReservedWords } from '../gpu/hooks/glsl-reserved.ts';
import type { HookParam, HookParamType } from './hook-core.ts';

/** Floats in each parameter type. */
export const PARAM_WIDTH: Readonly<Record<HookParamType, number>> = { f32: 1, vec2f: 2, vec3f: 3, vec4f: 4 };
/** A parameter's, field's or hook texture's name: a lower-case letter and up to 31 letters or digits. */
export const PARAM_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;

const VEC4_WORDS = ['no', 'one', 'two', 'three', 'four'];

/**
 * Named floats (hook parameters, instance fields) packed in declaration order: each at the next float that keeps it
 * within one vec4f, `max` floats at most. Names are a lower-case letter and up to 31 letters or digits, and neither
 * WGSL nor GLSL may reserve them, as the engine declares them as spelled. `words` is glsl-reserved.ts's RESERVED_WORDS,
 * passed in so that both lists load with the code that declares names (the hook modules, or a scene's instance fields)
 * and not with every start.
 */
export function packNamedFloats(
  where: string, noun: string, decl: Readonly<Record<string, unknown>>, max: number, words: ReservedWords,
): HookParam[] {
  const out: HookParam[] = [];
  let at = 0;
  for (const [name, type] of Object.entries(decl)) {
    if (!PARAM_NAME.test(name)) fail(`${where}: ${noun} name ${name} is not a lower-case letter followed by up to 31 letters or digits`);
    // The engine declares the name in its WGSL and its GLSL glue as spelled: neither language may keep it.
    if (words.wgsl.has(name)) fail(`${where}: ${noun} name ${name} is a word WGSL reserves`);
    if (words.glsl(name)) fail(`${where}: ${noun} name ${name} is a word GLSL reserves, so the hook could not run on WebGL 2`);
    if (typeof type !== 'string' || !Object.hasOwn(PARAM_WIDTH, type)) fail(`${where}: ${noun} ${name} has type ${String(type)}, not 'f32', 'vec2f', 'vec3f' or 'vec4f'`);
    const width = PARAM_WIDTH[type as HookParamType];
    if ((at & 3) + width > 4) at = (at + 3) & ~3;
    if (at + width > max) fail(`${where}: ${noun}s take at most ${max} floats (${VEC4_WORDS[max / 4] ?? max / 4} vec4f, each ${noun} within one); ${name} does not fit`);
    out.push({ name, type: type as HookParamType, width, offset: at });
    at += width;
  }
  return out;
}

/**
 * Writes `value` (a number for an f32, `width` numbers otherwise) into the block at `block`; refuses a misfit.
 * Allocation-free (a spawn that gives fields calls it).
 */
export function writeFieldValue(out: Float32Array, block: number, f: HookParam, value: unknown, where: string): void {
  if (typeof value === 'number' && f.width === 1) {
    if (!Number.isFinite(value)) fail(`${where}: ${f.name} has ${String(value)}, not a finite number`);
    out[block + f.offset] = value;
    return;
  }
  if (value === null || typeof value !== 'object' || (value as ArrayLike<number>).length !== f.width) {
    fail(`${where}: ${f.name} is a ${f.type}, which takes ${f.width === 1 ? 'a number' : `${f.width} numbers`}`);
  }
  for (let k = 0; k < f.width; k++) {
    const x = (value as ArrayLike<number>)[k];
    if (typeof x !== 'number' || !Number.isFinite(x)) fail(`${where}: ${f.name} has ${String(x)}, not a finite number`);
    out[block + f.offset + k] = x;
  }
}

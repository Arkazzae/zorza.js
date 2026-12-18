// The packer's refusal (GlbError) and the budget of a file: what packing it may cost, and the defaults that grow with
// its size. A leaf of the packer: the pack workers' client (workers.ts), its argument checks and loadGlb import it on
// the page's thread without the GLB reader. glb.ts re-exports all of it (budget.ts is the packer's estimates, another module).

import { PackError } from '../asset/pack-format.ts';

/**
 * Limits on what packing one input file may cost beyond reading its own bytes (BuildOptions.budget): `bytes` of
 * arrays whose sizes come from counts the file declares, `steps` of loops whose lengths it sets. Absent fields take
 * the defaults for the file's size (defaultBudget).
 * @experimental
 */
export interface PackBudget {
  readonly bytes?: number;
  readonly steps?: number;
}

/**
 * What the packer refuses in its input: a PackError (ARCHITECTURE §1), whose message names the file and the problem.
 * @experimental
 */
export class GlbError extends PackError {
  constructor(message: string) {
    super(message);
    this.name = 'GlbError';
  }
}

/**
 * The budget of a file of `inputBytes` (with its sidecars): clamp(floor, ratio × bytes, cap) for bytes and for steps.
 * The ratios stand above the most any legitimate model needed per byte of its file, the floors let a small file decode
 * one large image, and the caps keep a large file from asking for more than a page can give.
 */
export function defaultBudget(inputBytes: number): { bytes: number; steps: number } {
  const clamp = (floor: number, value: number, cap: number): number => Math.min(cap, Math.max(floor, Math.ceil(value)));
  return {
    bytes: clamp(BUDGET_BYTES_FLOOR, BUDGET_BYTES_PER_BYTE * inputBytes, BUDGET_BYTES_CAP),
    steps: clamp(BUDGET_STEPS_FLOOR, BUDGET_STEPS_PER_BYTE * inputBytes, BUDGET_STEPS_CAP),
  };
}

export const BUDGET_BYTES_PER_BYTE = 1024;
export const BUDGET_BYTES_FLOOR = 256 * 2 ** 20;
export const BUDGET_BYTES_CAP = 2 * 2 ** 30;
export const BUDGET_STEPS_PER_BYTE = 1024;
export const BUDGET_STEPS_FLOOR = 2 ** 23;
export const BUDGET_STEPS_CAP = 2 ** 30;

/** The largest image the packer decodes (png-pixels.ts): 16,384 texels on a side, 2^26 texels in all. */
export const MAX_PNG_SIDE = 16_384;
export const MAX_PNG_TEXELS = 1 << 26;

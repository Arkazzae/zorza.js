// Pipelines by 16-bit variant number (forward-variants.ts: 0–65 535, the custom range at the top), in pages of 256
// made when a pipeline is first set in them. A scene uses a few hundred variant numbers at most, spread over the low
// pages and the custom pages (from 61 440, given out in order), so a table costs a few pages instead of a 65 536-slot
// array, of which an engine keeps one
// per frame set (forward-frame.ts) and one for the shadow pass. A lookup is two loads; draw lists make one per
// pipeline change.

const PAGE_BITS = 8;
const PAGE_MASK = (1 << PAGE_BITS) - 1;

import type { ForwardInputs } from './screen-inputs.ts';

export class PipelineTable {
  /** By variant >>> 8: a page of 256, or a hole while no variant of it has a pipeline. */
  readonly pages: (GPURenderPipeline | undefined)[][] = [];
  /** Set for the frame set whose opaque and masked pipelines write the screen-space effects' outputs. */
  inputs?: ForwardInputs;
  readonly below: number;
  readonly cycle: readonly GPURenderPipeline[];

  /**
   * `below` and `cycle`: every variant under `below` has the pipeline cycle[variant % cycle.length] without being
   * stored (the shadow pass's variants of words that are their own index: a depth pipeline per base variant).
   */
  constructor(below = 0, cycle: readonly GPURenderPipeline[] = []) {
    this.below = below;
    this.cycle = cycle;
  }

  /** The pipeline of `variant`, or undefined when none was compiled for it. */
  get(variant: number): GPURenderPipeline | undefined {
    if (variant < this.below) return this.cycle[variant % this.cycle.length];
    const page = this.pages[variant >>> PAGE_BITS];
    return page === undefined ? undefined : page[variant & PAGE_MASK];
  }

  /** Stores `variant`'s pipeline (a variant of `below` or more: get does not read the pages for the others). */
  set(variant: number, pipeline: GPURenderPipeline): void {
    const p = variant >>> PAGE_BITS;
    // Holey from the start, as the full-length arrays were, so filling a page never changes its elements kind.
    (this.pages[p] ??= new Array<GPURenderPipeline | undefined>(PAGE_MASK + 1))[variant & PAGE_MASK] = pipeline;
  }
}

/** What a scene's material swap checks a variant against: a WebGPU table, or WebGL 2's array of programs. */
export type PipelineLookup = PipelineTable | ArrayLike<unknown>;

// For tests and tools: functions, not methods, so a production bundle carries none of them.

/** The pipelines `table` holds, in variant order. */
export function tablePipelines(table: PipelineTable): GPURenderPipeline[] {
  const out: GPURenderPipeline[] = [];
  for (let v = 0; v < table.below; v++) out.push(table.cycle[v % table.cycle.length]);
  for (const page of table.pages) if (page !== undefined) for (const p of page) if (p !== undefined) out.push(p);
  return out;
}

/** Pages `table` has made so far. */
export function tablePages(table: PipelineTable): number {
  let n = 0;
  for (const page of table.pages) if (page !== undefined) n++;
  return n;
}

/** Forgets the stored pipeline of `variant`. */
export function forgetPipeline(table: PipelineTable, variant: number): void {
  const page = table.pages[variant >>> PAGE_BITS];
  if (page !== undefined) page[variant & PAGE_MASK] = undefined;
}

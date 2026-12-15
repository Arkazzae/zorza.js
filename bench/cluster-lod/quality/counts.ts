export interface CountedRun<T> {
  /** The triangle count this entry was asked for last. */
  readonly target: number;
  /** The count it reached. */
  readonly triangles: number;
  readonly result: T;
}

/**
 * Runs every entry at `requested` triangles. When one stops above the count the others were asked for, every
 * entry that ended below it is asked again for that count, and so on until no entry ends above it (at most
 * `rounds` times). Simplifiers are then compared at equal counts, up to the few triangles a collapse step
 * can overshoot by; `spread` is what remains.
 */
export function matchCounts<T>(entries: number, requested: number, run: (entry: number, target: number) => { triangles: number; result: T },
  rounds = 4): { runs: CountedRun<T>[]; target: number; rounds: number; spread: number } {
  const runs: CountedRun<T>[] = [];
  for (let e = 0; e < entries; e++) runs.push({ target: requested, ...run(e, requested) });
  let target = requested, round = 0;
  for (; round < rounds; round++) {
    const high = Math.max(...runs.map(r => r.triangles));
    if (high <= target) break;
    target = high;
    for (let e = 0; e < entries; e++) if (runs[e].triangles < target) runs[e] = { target, ...run(e, target) };
  }
  const counts = runs.map(r => r.triangles);
  return { runs, target, rounds: round, spread: Math.max(...counts) - Math.min(...counts) };
}

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runProbe } from '../support/probe-process.ts';

/** V8's compiles on the probe's own thread, so each tier lands at the same frame on every machine. */
export const COMPILE_FLAGS = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];

/** As it is, with a small inlining budget, and with none: a call V8 does not inline boxes each fractional argument. */
export const INLINING_FLAG_SETS: readonly (readonly string[])[] = [
  [], ['--max-inlined-bytecode-size=100'], ['--max-inlined-bytecode-size-cumulative=0'],
];

/**
 * Runs an allocation probe in a process of its own under each inlining flag set, the three at once, and fails with the
 * probe's own message, naming the flag set, if any run fails. Returns each run's standard output in the order of the
 * flag sets.
 */
export async function checkAllocationProbe(probe: URL, args: readonly string[] = []): Promise<string[]> {
  const script = fileURLToPath(probe);
  const runs = await Promise.all(INLINING_FLAG_SETS.map(extra => runProbe([...COMPILE_FLAGS, ...extra, script, ...args])));
  runs.forEach((run, i) => {
    const flags = INLINING_FLAG_SETS[i].join(' ') || 'default inlining';
    assert.equal(run.status, 0, `${flags}: ${run.stderr || run.signal || 'the allocation probe failed'}`);
  });
  return runs.map(run => run.stdout);
}

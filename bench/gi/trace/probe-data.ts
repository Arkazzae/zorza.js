// Probe data of every GI test with the tracing core and with the GI tracer it replaced answering every ProbeRayQuery call.
//
//   node bench/gi/trace/probe-data.ts           today's tracer against the core
//   node bench/gi/trace/probe-data.ts hybrid    today's tracer against the core with today's answer where they disagree on a hit
//
// Each test file runs twice in its own process with capture.ts preloaded, which records the irradiance and visibility
// grids after every bake and update. The grids are compared value by value: a value differs when it is more than 1e-4
// relative from today's. Prints, per file, the grids compared, the values that differ and the largest difference over
// the grid's largest value.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url)), tests = `${root}test/gi/`;
const scratch = process.env.TMPDIR ?? '/tmp';
const files = readdirSync(tests).filter(name => name.endsWith('.test.ts') && !name.startsWith('trace-') && name !== 'frame-allocations.test.ts').sort();
let failing = 0;
for (const name of files) {
  const grids: Record<string, number[][]> = {};
  const other = process.argv[2] === 'hybrid' ? 'hybrid' : 'core';
  for (const tracer of ['today', other]) {
    const out = `${scratch}/probe-data-${process.pid}-${tracer}.json`;
    try {
      execFileSync(process.execPath, ['--import', fileURLToPath(new URL('./capture.ts', import.meta.url)), '--test', `${tests}${name}`],
        { cwd: root, env: { ...process.env, PROBE_TRACER: tracer, PROBE_OUT: out }, stdio: 'ignore' });
    } catch {
      console.log(`${name}: tests failed with ${tracer}`);
    }
    grids[tracer] = JSON.parse(readFileSync(out, 'utf8'));
  }
  const today = grids.today, core = grids[other];
  if (today.length !== core.length) { console.log(`${name}: ${today.length} grids today, ${core.length} on the core`); failing++; continue; }
  let values = 0, differ = 0, worst = 0;
  for (let g = 0; g < today.length; g++) {
    const a = today[g], b = core[g];
    let scale = 0;
    for (const v of a) if (v === v) scale = Math.max(scale, Math.abs(v));
    for (let k = 0; k < a.length; k++) {
      if (a[k] !== a[k]) continue;
      values++;
      const d = Math.abs(a[k] - b[k]);
      if (d > 1e-4 * Math.max(Math.abs(a[k]), Math.abs(b[k]))) differ++;
      if (scale > 0) worst = Math.max(worst, d / scale);
    }
  }
  if (differ > 0) failing++;
  console.log(`${name}: ${today.length} grids, ${values} values, ${differ} beyond 1e-4 relative, largest difference ${worst.toExponential(2)} of the grid's largest value`);
}
console.log(`${failing} of ${files.length} files differ beyond 1e-4 relative`);

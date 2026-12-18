// Benchmark suite driver (ARCHITECTURE §1): runs the same scenes
// in Zorza.js, three.js, Babylon.js and PlayCanvas in headless Chrome on
// the real GPU and writes the JSON and Markdown reports under bench/.runs/<name>/render/.
//
//   node tools/bench.ts [--scenes a,b] [--engines a,b] [--res 1920x1080,2560x1664]
//                       [--reps 3] [--quick] [--no-load] [--skip-build] [--out <name>]
//
// One command re-runs everything: it type-strips src/, shaders/ and bench/ with
// tools/build.ts into bench/.out (never dist/), bundles each competitor adapter
// with the vendored esbuild (sh bench/fetch-vendors.sh), generates the ~50 MB
// load scene once, serves bench/.out with COOP/COEP (cross-origin isolation:
// performance.now() resolves 5 µs instead of 100 µs), and interleaves engines
// (A B C … A B C …) across repetitions because the machine may be shared.
//
// Per engine × scene × resolution × repetition there are two Chrome launches:
//   capped    (60 Hz vsync): CPU split over the CPU window, frame-interval
//             percentiles, GPU timer window; at the first resolution also the
//             heap window (900 frames, traced GCs).
//   uncapped  (--disable-gpu-vsync --disable-frame-rate-limit): throughput,
//             CPU split under load, GPU timer window at full clocks.
// Every launch proves it rendered: it photographs a fixed frame before the
// windows (lit, and the same picture as this engine's earlier launches), checks
// for a lost GPU device or WebGL context and page errors after each window,
// and renders the photographed frame again at the end (it must match). A failed
// launch is retried (--retries, default 2); a cell that never succeeds is
// recorded as failed and its numbers are never used.
//
// Two more suites share the build, the server and the Chrome driver, each with
// its own module: --suite physics (bench/physics/suite.ts) and --suite quality
// (bench/quality/suite.ts: pictures of reference glTF models against three.js
// and Babylon.js, no timings; not part of the default `all`).
// See bench/README.md for the methodology and every fairness decision.
import { acquireTimingLock } from './bench/timing-lock.ts';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StopRun } from './bench-driver/clean-runs.ts';
import { planLoadCells, prepareSceneAssets } from './bench-driver/load-data.ts';
import { printRunPlan, readBenchOptions } from './bench-driver/options.ts';
import { buildBench } from './bench-driver/suite-build.ts';
import {
  measureBundleRuns, runLookParity, runMerge, runPhysics, runProbe, runQuality, runRenderMeasurements,
} from './bench-driver/suites.ts';

export { waitForDirtyRetry } from './bench-driver/clean-runs.ts';
export { coldPacks } from './bench-driver/load-data.ts';
export { collectQuietReference, readColdMetrics } from './bench-driver/run-cell.ts';
export { specQuery } from './bench-driver/suite-paths.ts';

async function main(): Promise<void> {
  const options = readBenchOptions(process.argv.slice(2));
  if (!options) return;
  if (options.suite === 'merge') { await runMerge(options); return; }
  const { values, suite } = options;
  if (values.strict && !values['build-only']) acquireTimingLock();
  printRunPlan(options);
  const engineHash = await buildBench(options);
  if (values['build-only']) return;
  await prepareSceneAssets(options);
  if (values['look-parity']) { await runLookParity(options, engineHash); return; }
  if (suite === 'physics') { await runPhysics(options); return; }
  if (suite === 'quality') { await runQuality(options); return; }
  if (values.probe) { await runProbe(options); return; }
  const raw = await measureBundleRuns(options);
  if (!raw) return;
  await runRenderMeasurements(options, engineHash, raw, await planLoadCells(options));
  if (suite === 'all') await runPhysics(options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (e) {
    if (!(e instanceof StopRun)) throw e;
    console.error(`bench: ${e.message}`);
    process.exitCode = 2;
  }
}

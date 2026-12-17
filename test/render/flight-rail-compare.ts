// Run with two directories of native flight-temporal reports from tools/shot.ts, both from the same host. The default
// rule is 0.7.2's against 1417913b: contrast must rise, variance must not (2 to spare at 50%). With --hold it is 0.8.0's
// against 0.7.2: contrast no lower, variance no higher. A page check that failed other than the ones read here (on a
// host the page's own figures were not recorded on) does not stop the comparison; the report names it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const backends = ['webgpu', 'webgl2'] as const;
const sizes = [[1920, 804], [3840, 1608]] as const;
const modes = [['native', 100], ['upscale75', 75], ['upscale50', 50]] as const;
const page = 'examples/flight-check/index.html';

type Case = { backend: typeof backends[number]; width: number; height: number };
type JsonRecord = Record<string, unknown>;
type Rail = { contrast: number; variance: number };

function object(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function requireInput(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

function nonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function readCase(directory: string, { backend, width, height }: Case) {
  const path = join(directory, `native-${backend}-${width}.json`);
  try {
    const report = object(JSON.parse(readFileSync(path, 'utf8')));
    const stats = object(report.stats);
    requireInput(report.page === page && report.mode === 'plain' && stats.checksDone === true && object(report.gpuErrors).count === 0,
      'expected a completed flight-check shot with no GPU errors');
    // A failed check is the only error a shot may carry here: the page reports all of them at once.
    requireInput(report.ok === true || (typeof report.error === 'string'
      && report.error.replace(/^page reported __zorza\.error( during [a-z ]+)?: /, '').split('\n').every(line => line.startsWith('check failed: '))),
    `expected a clean shot or one with failed checks only: ${String(report.error)}`);
    requireInput(typeof report.url === 'string', 'missing shot URL');
    const url = new URL(report.url);
    requireInput(url.pathname === `/${page}` && url.searchParams.get('native') === '1', 'expected a native flight-check shot');
    requireInput(stats.backend === backend && url.searchParams.get('backend') === backend,
      `expected ${backend} but found ${String(stats.backend)} in stats and ${url.searchParams.get('backend')} in the URL`);
    requireInput(url.searchParams.get('width') === String(width), `expected width ${width} in the URL`);
    const chrome = object(report.chrome);
    requireInput(typeof chrome.version === 'string' && Array.isArray(chrome.flags) && chrome.flags.every(flag => typeof flag === 'string'),
      'missing Chrome version or flags');
    requireInput(nonnegativeNumber(report.dpr) && nonnegativeNumber(report.devicePixelRatio), 'missing device pixel ratio');
    requireInput(Array.isArray(stats.checks) && typeof stats.passed === 'number' && typeof stats.failed === 'number'
      && stats.checks.length === stats.passed + stats.failed, 'missing or incomplete checks');
    const checks = stats.checks.map(object);
    const failedChecks = checks.filter(check => check.pass !== true).map(check => String(check.name));
    requireInput(failedChecks.length === stats.failed, 'the failed count disagrees with the checks');
    const measured = (name: string) => {
      const matches = checks.filter(check => check.name === name);
      requireInput(matches.length === 1 && matches[0].pass === true, `expected one passing "${name}" check`);
      return object(matches[0].measured);
    };
    const rails = modes.map(([mode, scale]) => {
      const dimensions = object(stats[mode]), raster = measured(`${mode} raster sizes`);
      requireInput(dimensions.width === width && dimensions.height === height
        && raster.sourceWidth === width * scale / 100 && raster.sourceHeight === height * scale / 100
        && raster.canvasWidth === width && raster.canvasHeight === height,
      `wrong ${scale}% raster or canvas dimensions for ${width} × ${height}`);
      const { errors, late } = measured(`${mode} targets and backend`);
      requireInput(errors === 0 && late === 0, `GPU errors or late compiles at ${scale}%`);
      const { contrast, variance } = measured(`${mode} moving foreground`);
      requireInput(nonnegativeNumber(contrast) && nonnegativeNumber(variance), `missing or invalid contrast or variance at ${scale}%`);
      const rail: Rail = { contrast, variance };
      return { scale, rail };
    });
    const environment = { chrome: chrome.version, flags: chrome.flags, dpr: report.dpr, devicePixelRatio: report.devicePixelRatio };
    return { path, environment, rails, failedChecks };
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Compare both native output sizes and all three scales on each backend, by 0.7.2's rule or (`hold`) 0.8.0's. */
export function compareFlightRails(baseline: string, candidate: string, hold = false) {
  const cases = backends.flatMap(backend => sizes.map(([width, height]) => ({ backend, width, height })));
  const rows = cases.flatMap(testCase => {
    const before = readCase(baseline, testCase), after = readCase(candidate, testCase);
    requireInput(JSON.stringify(before.environment) === JSON.stringify(after.environment),
      `${before.path} and ${after.path}: Chrome version, flags or device pixel ratio differ`);
    return before.rails.map(({ scale, rail }, index) => {
      const next = after.rails[index].rail;
      const varianceAllowance = scale === 50 && !hold ? 2 : 0;
      const contrastPass = hold ? next.contrast >= rail.contrast : next.contrast > rail.contrast;
      const variancePass = next.variance <= rail.variance + varianceAllowance;
      return {
        ...testCase, scale, baseline: rail, candidate: next, varianceAllowance, contrastPass, variancePass,
        contrastDelta: next.contrast - rail.contrast, varianceDelta: next.variance - rail.variance,
        failedChecks: { baseline: before.failedChecks, candidate: after.failedChecks },
      };
    });
  });
  const failed = rows.filter(row => !row.contrastPass || !row.variancePass).length;
  return { ok: failed === 0, rule: hold ? 'hold' : 'rise', passed: rows.length - failed, failed, rows };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { baseline: { type: 'string' }, candidate: { type: 'string' }, hold: { type: 'boolean' } } });
    requireInput(values.baseline && values.candidate,
      'usage: node test/render/flight-rail-compare.ts --baseline <directory> --candidate <directory> [--hold]');
    const result = compareFlightRails(values.baseline, values.candidate, values.hold === true);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 2;
  }
}

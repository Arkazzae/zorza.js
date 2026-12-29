// Runs the explicit browser coverage in gpu-pass-cases.ts through tools/shot.ts.
//   node tools/build.ts && node tools/gpu-pass.ts [--only CASES] [--backend B] [--smoke] [--dry-run] [--device-profile P]
// --device-profile runs the cases of the backend the profile narrows (and the pages that choose their own) under it,
// and leaves out the cases such a device cannot pass (PROFILE_SKIPS in gpu-pass-cases.ts).
// A case marked `auto` is one page that chooses its own backends, so --backend cannot ask it for one: such a case is
// named in a SKIP line and in the summary's `skipped`, and runs without --backend.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from './build.ts';
import { BROWSER_DID_NOT_START, startFailureLine } from './cdp.ts';
import { deviceProfile } from './device-profiles.ts';
import { parseTarget } from './device/remote.ts';
import { planGpuPass, PROFILE_SKIPS, type PlannedRun } from './gpu-pass-cases.ts';
import { gpuErrorReport } from './shot-errors.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Outcome extends PlannedRun {
  ok: boolean; started: string | null; adapter: string; checks: string; error: string; report: string;
  /** Chrome did not start: no check ran, so this is not a failed check. */
  startFailed: boolean;
  /** How long Chrome took to start, and in how many attempts (tools/cdp.ts), when the report says. */
  chromeStart: { ms: number; attempts: number } | null;
}

function resultCount(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// Firefox supplies the fixture stats directly. Chrome also supplies the combined
// shot report. Neither a successful exit nor a valid GPU copy overrides an error.
function reportedError(report: Record<string, unknown>, id?: string): string {
  if (report.error) return String(report.error);
  const gpu = report.gpuErrors as { count?: unknown; messages?: unknown } | undefined;
  const stats = report.stats as { gpuErrors?: unknown; errors?: unknown } | undefined;
  const { count } = gpuErrorReport(report.gpuErrors, gpu?.count, gpu?.messages, stats?.gpuErrors);
  if (count) return `${count} GPU validation error(s)`;
  // Older hook-check builds recorded late uncaptured errors only in this list.
  if (id === 'hook-check' && Array.isArray(stats?.errors) && stats.errors.length) return `hook checks failed: ${stats.errors[0]}`;
  return '';
}

export function outcomeOf(run: PlannedRun, reportPath: string, exitCode: number | null): Outcome {
  let j: Record<string, unknown> = {};
  try { j = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>; } catch { /* no valid report */ }
  const stats = (j.stats ?? {}) as Record<string, unknown>;
  const backend = (j.backend ?? stats.backend ?? (stats.gi as { backend?: string } | undefined)?.backend ?? null) as { selected?: string } | string | null;
  const started = typeof backend === 'string' ? backend : backend?.selected ?? null;
  const adapter = j.adapter as { vendor?: string; architecture?: string; fallback?: boolean } | null | undefined;
  const mismatch = run.backend !== 'auto' && started !== null && started !== run.backend;
  const startFailed = exitCode === BROWSER_DID_NOT_START || j.chromeStart !== undefined;
  const start = (j.chrome as { start?: { ms?: unknown; attempts?: unknown[] } } | undefined)?.start;
  const passed = resultCount(stats.passed), failed = resultCount(stats.failed) ?? 0;
  const error = startFailed ? String(j.error || 'Chrome did not start') : reportedError(j, run.id) || (mismatch ? `requested ${run.backend}, started ${started}`
    : exitCode !== 0 ? `shot exited with status ${exitCode}` : j.ok !== true ? 'no successful shot report'
      : failed > 0 ? `${failed} fixture check${failed === 1 ? '' : 's'} failed` : '');
  return {
    ...run, ok: !error, started, startFailed,
    chromeStart: typeof start?.ms === 'number' ? { ms: start.ms, attempts: start.attempts?.length ?? 1 } : null,
    adapter: adapter ? `${adapter.vendor ?? ''} ${adapter.architecture ?? ''}${adapter.fallback ? ' (fallback)' : ''}`.trim() : '',
    checks: passed !== undefined ? `${passed}/${passed + failed}` : '',
    error: String(error).split('\n')[0].slice(0, 200),
    report: reportPath,
  };
}

export function chromeReadbackStatus(exitCode: number | null, stdout: string): 'ok' | 'blank-with-valid-gpu-copy' {
  const report = JSON.parse(stdout);
  const state = report.stats?.readback;
  const error = reportedError(report);
  if (error || exitCode !== 0 || report.ok !== true || (state !== 'ok' && state !== 'blank-with-valid-gpu-copy')) {
    throw new Error(`Chrome WebGPU canvas preflight failed: ${error || 'missing readback evidence'}`);
  }
  return state;
}

function startText(ms: number, attempts: number): string {
  return `${(ms / 1000).toFixed(1)} s${attempts > 1 ? ` (attempt ${attempts})` : ''}`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    out: { type: 'string', default: join(ROOT, '.shots', 'gpu-pass') }, only: { type: 'string' }, frames: { type: 'string' },
    browser: { type: 'string', default: 'chrome' }, backend: { type: 'string' }, 'chrome-ci': { type: 'boolean' },
    mode: { type: 'string', default: 'opaque' }, smoke: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    device: { type: 'string' }, cdp: { type: 'string' }, 'device-profile': { type: 'string' }, 'case-timeout': { type: 'string' },
  } });
  const target = parseTarget(values.device, values.cdp);
  if (target.kind !== 'local' && (values.browser !== 'chrome' || values['chrome-ci'])) {
    throw new Error('Remote targets require Chrome and the regular GPU pass');
  }
  const overrideTimeout = values['case-timeout'];
  if (overrideTimeout !== undefined && (!/^\d+$/.test(overrideTimeout) || !Number.isSafeInteger(Number(overrideTimeout)) || Number(overrideTimeout) < 1)) {
    throw new Error('--case-timeout expects a positive integer in seconds');
  }
  const transport = values.device !== undefined ? ['--device', values.device] : values.cdp !== undefined ? ['--cdp', values.cdp] : [];
  const frames = values.frames ?? (values.smoke ? '2' : '300');
  if (!/^\d+$/.test(frames) || !Number.isSafeInteger(Number(frames)) || Number(frames) < 1) throw new Error('--frames expects a positive integer');
  const mode = values.mode;
  if (mode !== 'opaque' && mode !== 'plain' && mode !== 'origin') throw new Error('--mode expects opaque, plain or origin');
  const only = values.only?.split(',').map(s => s.trim()).filter(Boolean);
  const selected = planGpuPass(only, values.smoke).map(run => ({ ...run, mode: run.mode ?? mode }));
  const profileName = values['device-profile'];
  const profile = profileName === undefined ? null : deviceProfile(profileName);
  if (profile && values.browser !== 'chrome') throw new Error('--device-profile requires Chrome');
  const narrowed = profile === null ? null : profile.webgl2 ? 'webgl2' : 'webgpu';
  const excused = profileName === undefined ? {} : PROFILE_SKIPS[profileName] ?? {};
  const chosen = selected.filter(run => (!values.backend || run.backend === values.backend)
    && (narrowed === null || run.backend === narrowed || run.backend === 'auto'));
  const plan = chosen.filter(run => !excused[run.id]);
  const own = values.backend ? selected.filter(run => run.backend === 'auto' && values.backend !== 'auto') : [];
  const skips = [...own.map(run => `SKIP ${run.id} auto: the page chooses its own backend; --backend ${values.backend} does not select it`),
    ...chosen.filter(run => excused[run.id]).map(run => `SKIP ${run.id} ${run.backend}: under ${profileName}, ${excused[run.id]}`)];
  if (!['chrome', 'firefox'].includes(values.browser) || plan.length === 0) {
    throw new Error(['Invalid browser or empty backend selection', ...skips].join('\n'));
  }
  if (values.browser === 'firefox' && plan.some(run => run.mode !== 'plain' || run.backend === 'auto')) {
    throw new Error('Firefox requires plain mode and explicit backends');
  }
  if (values['chrome-ci'] && (!values.smoke || values.browser !== 'chrome' || values.mode !== 'plain' || values.backend)) {
    throw new Error('--chrome-ci requires an unfiltered Chrome backend smoke in plain mode');
  }
  for (const line of skips) console.log(line);
  if (profileName !== undefined) transport.push('--device-profile', profileName);
  if (values['dry-run']) {
    for (const r of plan) console.log(`${r.id} ${r.page} ${r.backend} ${r.params ? `"${r.params}"` : '(none)'} timeout ${overrideTimeout ?? r.timeout}${r.prepare ? ` prepare node ${r.prepare.join(' ')}` : ''} mode ${r.mode}`);
    return;
  }
  mkdirSync(values.out, { recursive: true });
  if (plan.some(run => !run.gi) && !existsSync(join(ROOT, 'dist', 'examples'))) throw new Error('gpu-pass: run node tools/build.ts first (no dist/examples)');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  let skipChromeWebGpu = false;
  if (values['chrome-ci']) {
    const probe = spawnSync(process.execPath, [join(ROOT, 'tools/shot.ts'), '--page', 'examples/webgpu-readback-check/index.html',
      '--mode', 'plain', '--frames', '2', '--out', join(values.out, 'chrome-webgpu-preflight.png')], { cwd: ROOT, encoding: 'utf8' });
    writeFileSync(join(values.out, 'chrome-webgpu-preflight.json'), probe.stdout ?? '');
    if (probe.status === BROWSER_DID_NOT_START) {
      if (probe.stderr) console.error(probe.stderr.trimEnd());
      const report = JSON.parse(probe.stdout || '{}') as { error?: string };
      console.log(startFailureLine('Chrome WebGPU preflight', report.error ?? 'Chrome did not start'));
      console.log(`gpu-pass: Chrome did not start for the preflight; no page ran (${commit})`);
      process.exitCode = BROWSER_DID_NOT_START;
      return;
    }
    const preflightStart = (JSON.parse(probe.stdout || '{}') as { chrome?: { start?: { ms?: number; attempts?: unknown[] } } }).chrome?.start;
    if (preflightStart?.ms !== undefined) console.log(`Chrome WebGPU preflight: Chrome started in ${startText(preflightStart.ms, preflightStart.attempts?.length ?? 1)}`);
    try {
      skipChromeWebGpu = chromeReadbackStatus(probe.status, probe.stdout ?? '') === 'blank-with-valid-gpu-copy';
    } catch (error) {
      if (probe.stderr) console.error(probe.stderr.trimEnd());
      throw error;
    }
    if (skipChromeWebGpu) console.log('Chrome WebGPU preflight: the GPU copy passed, but the canvas snapshot was blank. See mandatory Firefox WebGPU smoke.');
  }
  const skipped: PlannedRun[] = [...own];
  const prepared = new Map<string, string>();
  const outcomes: Outcome[] = [];
  const giRoot = plan.some(run => run.gi) ? mkdtempSync(join(tmpdir(), 'zorza-gpu-pass-gi-')) : undefined;
  try {
    if (giRoot) await build({ root: ROOT, outDir: giRoot, dirs: ['src', 'shaders', 'bench/gi', 'examples/lifecycle'] });
    for (const run of plan) {
      if (skipChromeWebGpu && run.backend === 'webgpu') {
        skipped.push(run);
        console.log(`SKIP ${run.id} webgpu in Chrome after independent canvas preflight`);
        continue;
      }
      let failure = '';
      if (run.prepare) {
        const key = JSON.stringify(run.prepare);
        if (!prepared.has(key)) {
          const result = spawnSync(process.execPath, [...run.prepare], { cwd: ROOT, encoding: 'utf8' });
          prepared.set(key, result.status === 0 ? ''
            : `prepare failed: ${run.prepare.join(' ')}: ${(result.stderr || result.stdout || result.error?.message || 'no output').slice(0, 400)}`);
        }
        failure = prepared.get(key)!;
      }
      const name = `${run.id}-${run.backend}`;
      const reportPath = join(values.out, `${name}.json`);
      const args = values.browser === 'firefox'
        ? [join(ROOT, 'tools', 'firefox-smoke.ts'), '--page', run.page, '--backend', run.backend, '--frames', frames, '--timeout', overrideTimeout ?? String(run.timeout)]
        : [join(ROOT, 'tools', 'shot.ts'), '--page', run.page, '--frames', frames, '--mode', run.mode,
          '--timeout', overrideTimeout ?? String(run.timeout), '--out', join(values.out, `${name}.png`)];
      args.push(...transport);
      if (run.params) args.push(values.browser === 'firefox' ? '--params' : '--url-params', run.params);
      if (run.gi) args.push('--root', giRoot!);
      if (run.gi && values.browser === 'chrome' && target.kind === 'local') args.push('--size', '384x288');
      const webglFlags = process.env.GPU_PASS_CHROME_WEBGL_FLAGS;
      const env = webglFlags !== undefined && run.backend === 'webgl2'
        ? { ...process.env, CHROME_FLAGS: webglFlags }
        : process.env;
      const result = failure ? null : spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      writeFileSync(reportPath, result?.stdout || JSON.stringify({ ok: false, error: failure || (result?.stderr || result?.error?.message || 'no output').slice(0, 2000) }));
      const o = outcomeOf(run, reportPath, result?.status ?? null);
      outcomes.push(o);
      if (!o.ok && result?.stderr) console.error(result.stderr.trimEnd());
      if (o.startFailed) console.log(startFailureLine(`${run.id} ${run.backend}`, o.error));
      else console.log(`${o.ok ? 'ok  ' : 'FAIL'} ${run.id} ${run.backend}${o.started ? ` (started ${o.started})` : ''}${o.checks ? ` checks ${o.checks}` : ''}`
        + `${o.chromeStart ? ` chrome start ${startText(o.chromeStart.ms, o.chromeStart.attempts)}` : ''}${o.error ? ` — ${o.error}` : ''}`);
    }
  } finally {
    if (giRoot) rmSync(giRoot, { recursive: true, force: true });
  }
  const failed = outcomes.filter((o) => !o.ok && !o.startFailed).length;
  const notStarted = outcomes.filter((o) => o.startFailed).length;
  writeFileSync(join(values.out!, 'summary.json'), JSON.stringify({ commit, browser: values.browser, target, profile: profileName ?? null, outcomes, skipped }, null, 1));
  const tableCell = (value: string): string => value.replace(/[&\\|<>]/g, c => `&#${c.charCodeAt(0)};`);
  const md = [
    `${values.browser} GPU page pass at ${commit}${profileName === undefined ? '' : ` under ${profileName}`}: ${outcomes.length - failed - notStarted}/${outcomes.length} runs passed, ${failed} failed, `
      + `${notStarted} did not start the browser. ${skipped.length} skipped (the canvas preflight, or a page that chooses its own backend).`, '',
    '| Page | Backend | Result | Started | Checks | Adapter | Query |', '|---|---|---|---|---|---|---|',
    ...outcomes.map((o) => `| \`${o.page}\` | ${o.backend} | ${o.ok ? 'pass' : o.startFailed ? `**did not start**: ${tableCell(o.error)}` : `**fail**: ${tableCell(o.error)}`} | ${o.started ?? '–'} | ${o.checks || '–'} | ${o.adapter || '–'} | ${tableCell(o.params)} |`),
  ].join('\n');
  writeFileSync(join(values.out!, 'summary.md'), md + '\n');
  console.log(`gpu-pass: ${outcomes.length - failed - notStarted}/${outcomes.length} passed${notStarted ? `, ${notStarted} did not start the browser` : ''} (${commit}); ${join(values.out!, 'summary.md')}`);
  // A failed check outranks a browser that did not start.
  if (failed > 0) process.exitCode = 1;
  else if (notStarted > 0) process.exitCode = BROWSER_DID_NOT_START;
}

if (import.meta.main) await main();

// One pass over every page listed in docs/development/gpu-testing.md ("Example test pages"), on each backend the
// page can start, through tools/shot.ts: the release check that a frozen commit draws every listed page on both
// backends in a single, reproducible pass.
//
//   node tools/build.ts && node tools/gpu-pass.ts [--out .shots/gpu-pass] [--only viewer,edit-check] [--frames 300]
//     [--dry-run]
//
// For each table row it reads the page path, the example --url-params (*(none)* for none) and the row text, and
// from the page's own source (examples/<page>/main.ts, and the example modules it imports) which backends it can start:
//   - a page that reads ?backend= runs twice, with backend=webgpu and backend=webgl2 (replacing any backend in the
//     example parameters);
//   - a page that forces one backend in its createEngine options runs once, on that backend, and says so;
//   - a page that reads ?backend= through a module it imports from examples/ (examples/shared/temporal-page.ts) runs
//     twice, as above;
//   - a page with none of these runs once with the engine's default ('auto') and says so.
// A row whose text asks for a command after the build (`node bench/gen/<x>.ts dist/examples/<x>`) has it run once
// first, and a row that asks for a longer `--timeout N` gets it. Each run's tools/shot.ts report is kept as
// <out>/<page>-<backend>.json with its screenshot; the pass prints one line a run and writes <out>/summary.json and
// <out>/summary.md (a table of page, backend, result, the started backend and the adapter). Exits non-zero when any
// run failed. Linux needs CHROME, CHROME_FLAGS and CHROME_HEADLESS=0 as for tools/shot.ts.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface PageRow { page: string; params: string; text: string }
export type Backends = { kind: 'both' } | { kind: 'forced'; backend: 'webgpu' | 'webgl2' } | { kind: 'default' };
export interface PlannedRun { page: string; backend: 'webgpu' | 'webgl2' | 'auto'; params: string; note: string; timeout: number; prepare: string[] }

/** The rows of the "Example test pages" table of docs/development/gpu-testing.md. */
export function pageRows(markdown: string): PageRow[] {
  const rows: PageRow[] = [];
  let inTable = false;
  for (const line of markdown.split('\n')) {
    if (/^## Example test pages/.test(line)) { inTable = true; continue; }
    if (inTable && /^## /.test(line)) break;
    const m = /^\| `(examples\/[^`]+\/index\.html)` \| (.*?) \| (.*) \|\s*$/.exec(line);
    if (!inTable || m === null) continue;
    const params = m[2].trim() === '*(none)*' ? '' : m[2].trim().replace(/^`"?|"?`$/g, '');
    rows.push({ page: m[1], params, text: m[3] });
  }
  return rows;
}

const READS_BACKEND = /get\(\s*'backend'\s*\)/;

/**
 * Which backends a page can start, from its source: a ?backend= parameter, a backend its createEngine forces, a
 * ?backend= parameter read by an example module it imports (`imported`: those modules' sources), or none of these.
 */
export function pageBackends(source: string, imported: readonly string[] = []): Backends {
  if (READS_BACKEND.test(source)) return { kind: 'both' };
  const forced = [...new Set([...source.matchAll(/backend:\s*'(webgpu|webgl2)'/g)].map((m) => m[1]))];
  if (forced.length === 1) return { kind: 'forced', backend: forced[0] as 'webgpu' | 'webgl2' };
  if (imported.some((s) => READS_BACKEND.test(s))) return { kind: 'both' };
  return { kind: 'default' };
}

/** The sources of the example modules (under examples/, not src/) that a page's main.ts imports, one level deep. */
export function importedExampleSources(mainPath: string, read: (path: string) => string | null): string[] {
  const main = read(mainPath) ?? '';
  const out: string[] = [];
  for (const m of main.matchAll(/from\s+'(\.\.?\/[^']+\.ts)'/g)) {
    if (m[1].includes('/src/') || m[1].startsWith('../../')) continue;
    const s = read(join(dirname(mainPath), m[1]));
    if (s !== null) out.push(s);
  }
  return out;
}

/** The example parameters with `backend` set to `backend` ('auto': left as the example has it). */
export function withBackend(params: string, backend: 'webgpu' | 'webgl2' | 'auto'): string {
  const p = new URLSearchParams(params);
  if (backend !== 'auto') p.set('backend', backend);
  return p.toString();
}

/** The runs of one row. */
export function planRow(row: PageRow, source: string, imported: readonly string[] = []): PlannedRun[] {
  const prepare = [...row.text.matchAll(/`(node bench\/gen\/[\w.-]+\.ts dist\/examples\/[\w.-]+)`/g)].map((m) => m[1]);
  const timeout = Number(/--timeout (\d+)/.exec(row.text)?.[1] ?? 180);
  const b = pageBackends(source, imported);
  const base = { page: row.page, timeout, prepare };
  if (b.kind === 'both') {
    return (['webgpu', 'webgl2'] as const).map((backend) => ({ ...base, backend, params: withBackend(row.params, backend), note: '' }));
  }
  if (b.kind === 'forced') {
    const only = b.backend === 'webgpu' ? 'WebGPU only' : 'WebGL 2 only';
    return [{ ...base, backend: b.backend, params: row.params, note: `${only}: the page forces ${b.backend} (no ?backend= parameter)` }];
  }
  return [{ ...base, backend: 'auto', params: row.params, note: 'one run with the engine\'s default backend (auto): the page has no ?backend= parameter' }];
}

interface Outcome extends PlannedRun { ok: boolean; started: string | null; adapter: string; checks: string; error: string; report: string }

function outcomeOf(run: PlannedRun, reportPath: string): Outcome {
  let j: Record<string, unknown> = {};
  try { j = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>; } catch { /* no report: a crash before the JSON */ }
  const stats = (j.stats ?? {}) as Record<string, unknown>;
  const backend = (j.backend ?? stats.backend ?? null) as { selected?: string } | string | null;
  const started = typeof backend === 'string' ? backend : backend?.selected ?? null;
  const adapter = j.adapter as { vendor?: string; architecture?: string; fallback?: boolean } | null | undefined;
  return {
    ...run, ok: j.ok === true, started,
    adapter: adapter ? `${adapter.vendor ?? ''} ${adapter.architecture ?? ''}${adapter.fallback ? ' (fallback)' : ''}`.trim() : '',
    checks: stats.passed !== undefined ? `${String(stats.passed)}/${String(Number(stats.passed) + Number(stats.failed ?? 0))}` : '',
    error: String(j.error ?? (Object.keys(j).length === 0 ? 'no report' : '')).split('\n')[0].slice(0, 200),
    report: reportPath,
  };
}

function main(): void {
  const { values } = parseArgs({ options: {
    out: { type: 'string', default: join(ROOT, '.shots', 'gpu-pass') }, only: { type: 'string' }, frames: { type: 'string', default: '300' },
    'dry-run': { type: 'boolean', default: false },
  } });
  const only = values.only?.split(',').map((s) => s.trim()).filter(Boolean);
  const rows = pageRows(readFileSync(join(ROOT, 'docs', 'development', 'gpu-testing.md'), 'utf8'))
    .filter((r) => !only || only.some((o) => r.page.includes(`/${o}/`)));
  const read = (path: string): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
  const plan = rows.flatMap((row) => {
    const main = join(ROOT, dirname(row.page), 'main.ts');
    return planRow(row, read(main) ?? '', importedExampleSources(main, read));
  });
  if (values['dry-run']) {
    for (const r of plan) console.log(`${r.page} ${r.backend} ${r.params ? `"${r.params}"` : '(none)'} timeout ${r.timeout}${r.prepare.length ? ` prepare ${r.prepare.join('; ')}` : ''}${r.note ? ` — ${r.note}` : ''}`);
    return;
  }
  mkdirSync(values.out!, { recursive: true });
  if (!existsSync(join(ROOT, 'dist', 'examples'))) throw new Error('gpu-pass: run node tools/build.ts first (no dist/examples)');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const prepared = new Set<string>();
  const outcomes: Outcome[] = [];
  for (const run of plan) {
    for (const command of run.prepare) {
      if (prepared.has(command)) continue;
      prepared.add(command);
      const [bin, ...args] = command.split(' ');
      const r = spawnSync(bin === 'node' ? process.execPath : bin, args, { cwd: ROOT, encoding: 'utf8' });
      if (r.status !== 0) console.log(`prepare failed: ${command}\n${(r.stderr || r.stdout).slice(0, 400)}`);
    }
    const name = `${run.page.split('/')[1]}-${run.backend}`;
    const reportPath = join(values.out!, `${name}.json`);
    const args = [join(ROOT, 'tools', 'shot.ts'), '--page', run.page, '--frames', values.frames!, '--timeout', String(run.timeout), '--out', join(values.out!, `${name}.png`)];
    if (run.params) args.push('--url-params', run.params);
    const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    writeFileSync(reportPath, r.stdout || JSON.stringify({ ok: false, error: (r.stderr || 'no output').slice(0, 2000) }));
    const o = outcomeOf(run, reportPath);
    outcomes.push(o);
    console.log(`${o.ok ? 'ok  ' : 'FAIL'} ${run.page} ${run.backend}${o.started ? ` (started ${o.started})` : ''}${o.checks ? ` checks ${o.checks}` : ''}${o.error ? ` — ${o.error}` : ''}`);
  }
  const failed = outcomes.filter((o) => !o.ok).length;
  writeFileSync(join(values.out!, 'summary.json'), JSON.stringify({ commit, outcomes }, null, 1));
  const md = [
    `GPU page pass at ${commit}: ${outcomes.length - failed}/${outcomes.length} runs passed.`, '',
    '| Page | Backend | Result | Started | Checks | Adapter | Note |', '|---|---|---|---|---|---|---|',
    ...outcomes.map((o) => `| \`${o.page}\` | ${o.backend} | ${o.ok ? 'pass' : `**fail**: ${o.error.replace(/\|/g, '\\|')}`} | ${o.started ?? '–'} | ${o.checks || '–'} | ${o.adapter || '–'} | ${o.note} |`),
  ].join('\n');
  writeFileSync(join(values.out!, 'summary.md'), md + '\n');
  console.log(`gpu-pass: ${outcomes.length - failed}/${outcomes.length} passed (${commit}); ${join(values.out!, 'summary.md')}`);
  if (failed > 0) process.exitCode = 1;
}

if (import.meta.main) main();

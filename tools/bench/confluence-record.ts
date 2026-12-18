// The moving portal review of the combined scene with its record (plan-0.8.0 section 11, "Combined scene"): runs
// test/render/capture-confluence.ts of this checkout against a built site of the checkout under review, then writes
// record.json beside the captures. The record keeps, per backend and control, when the capture ran (wall clock), the
// browser and adapter, and the page's own per-frame figures; it states which per-pass figures the page exposes.
//
//   node tools/bench/confluence-record.ts --tree <checkout> --root <its built site> --out <dir>
//
// The page records, per frame, the CPU splits of engine.stats.cpuMs, target bytes, upload bytes and the history and
// jitter of both views. It records no GPU pass times, so the record names them as not exposed rather than leaving
// them out silently.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { cpus, hostname, loadavg, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = fileURLToPath(new URL('../..', import.meta.url));
export const BACKENDS = ['webgpu', 'webgl2'] as const;
export const CONTROLS = ['full', 'bed', 'gi', 'water', 'fronts', 'flash', 'portal'] as const;
/** engine.stats fields a frame record may carry, and the ones the 0.7.2 page carries. */
export const PER_FRAME = ['cpu', 'targetBytes', 'uploads', 'portal', 'canvas'] as const;
export const GPU_FIELDS = ['gpu', 'gpuMs', 'passes'] as const;

/** What one raw capture report holds for the record: identity, timing of the capture and the per-frame figures. */
export function captureRecord(report: Record<string, any>, writtenAt: string) {
  const frames: Record<string, unknown>[] = Array.isArray(report.stats?.frames) ? report.stats.frames : [];
  const present = (field: string) => frames.length > 0 && frames.every(f => f[field] !== undefined);
  return {
    ok: report.ok === true, url: report.url ?? null, writtenAt, readyMs: report.readyMs ?? null, chrome: report.chrome?.version ?? null,
    flags: report.chrome?.flags ?? null, adapter: report.adapter ?? null, gpuErrors: report.gpuErrors?.count ?? null,
    checks: { passed: report.stats?.passed ?? null, failed: report.stats?.failed ?? null },
    perFrame: { fields: PER_FRAME.filter(present), gpuPassTimes: GPU_FIELDS.some(present) ? GPU_FIELDS.filter(present) : 'not exposed by the page' },
    frames: frames.map(f => Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'png'))),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { tree: { type: 'string' }, root: { type: 'string' }, out: { type: 'string' } } });
  if (!values.tree || !values.root || !values.out) throw new Error('usage: node tools/bench/confluence-record.ts --tree <checkout> --root <built site> --out <dir>');
  const tree = resolve(values.tree), root = resolve(values.root), out = resolve(values.out);
  const git = (args: string[]) => spawnSync('git', ['-C', tree, ...args], { encoding: 'utf8' }).stdout.trim();
  const started = new Date().toISOString(), loadBefore = loadavg();
  const run = spawnSync(process.execPath, ['test/render/capture-confluence.ts', '--root', root, '--out', out],
    { cwd: here, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Date().toISOString();
  const captures: Record<string, unknown> = {};
  for (const backend of BACKENDS) for (const control of CONTROLS) {
    const file = join(out, `${backend}-${control}.json`);
    if (!existsSync(file)) continue;
    try { captures[`${backend}-${control}`] = captureRecord(JSON.parse(readFileSync(file, 'utf8')), statSync(file).mtime.toISOString()); }
    catch (error) { captures[`${backend}-${control}`] = { ok: false, error: String(error) }; }
  }
  const record = {
    tree: { root: tree, commit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain', '--untracked-files=no']) !== '' },
    driver: { commit: spawnSync('git', ['-C', here, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() },
    site: root, started, ended, loadBefore, loadAfter: loadavg(), host: hostname(), os: release(), cpu: cpus()[0]?.model, node: process.version,
    chromeFlags: process.env.CHROME_FLAGS ?? '', exit: run.status, stdout: run.stdout.slice(-4000), stderr: run.stderr.slice(-4000),
    review: 'Open index.html: frames -1, 0 and +1 of every control on both backends, then the sequence around them.',
    captures,
  };
  writeFileSync(join(out, 'record.json'), JSON.stringify(record, null, 1) + '\n');
  process.stdout.write(run.stdout);
  if (run.status !== 0) { process.stderr.write(run.stderr); process.exitCode = run.status ?? 1; }
}

// `zorzajs dashboard` in a checkout of the repository (tools/cli.ts): local run artifacts in, one HTML file out.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { dashboardPage } from './page.ts';
import { readArtifacts } from './read.ts';

/** The help text of `dashboard`. */
export const DASHBOARD_USAGE = `Usage: zorzajs dashboard <file|folder...> [--out dashboard.html]

Reads bench and perf reports, trace files and captures, and writes one HTML page that compares revisions of matching
profiles. A folder is searched for .json files.

Exit status: 0 written, 1 written with files that could not be read, 2 usage error or nothing to show.`;

/** Commit time in seconds, or null for a commit this repository does not have. */
function commitTime(commit: string): number | null {
  try {
    return Number(execFileSync('git', ['show', '-s', '--format=%ct', commit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return null;
  }
}

/** Runs `zorzajs dashboard` and returns its exit status. */
export async function runDashboardCli(args: readonly string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: [...args], options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: true,
    });
    if (values.help) { console.log(DASHBOARD_USAGE); return 0; }
    if (positionals.length === 0) throw new Error(`name the files or folders to read\n${DASHBOARD_USAGE}`);
    const out = resolve(values.out ?? 'dashboard.html');
    const data = await readArtifacts(positionals);
    if (data.rows.length === 0) {
      throw new Error(`no run found${data.notes.map(n => `\n  ${n.file}: ${n.reason}`).join('')}`);
    }
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, dashboardPage(data, { out, order: commitTime }));
    const broken = data.notes.filter(n => n.broken);
    for (const note of broken) console.error(`zorzajs dashboard: ${note.file}: ${note.reason}`);
    console.log(`${out}: ${data.rows.length} rows`);
    return broken.length ? 1 : 0;
  } catch (error) {
    console.error(`zorzajs dashboard: ${(error as Error).message}`);
    return 2;
  }
}

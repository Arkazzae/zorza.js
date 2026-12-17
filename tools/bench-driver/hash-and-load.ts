// Small utilities of the benchmark driver: a content hash of source trees (which build a result measured) and the
// machine's background load, stamped on every launch record.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join, relative } from 'node:path';
import { round } from '../bench/stats.ts';
import { ENGINE_ROOT } from './suite-paths.ts';

/** Hash of the files under `paths` (directories, walked in name order, or single files), with their paths. */
export async function hashTree(paths: string[], root = ENGINE_ROOT): Promise<string> {
  const h = createHash('sha256');
  const add = async (p: string): Promise<void> => { h.update(relative(root, p)); h.update(await readFile(p)); };
  const walk = async (d: string): Promise<void> => {
    const entries = (await readdir(d, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else await add(p);
    }
  };
  for (const path of paths) {
    const p = join(root, path);
    if ((await stat(p).catch(() => null))?.isFile()) await add(p);
    else await walk(p);
  }
  return h.digest('hex').slice(0, 16);
}

export function backgroundLoad(): { loadavg: number[]; top: { cpu: number; command: string }[] } {
  const ps = spawnSync('ps', ['-A', '-o', '%cpu=,comm='], { encoding: 'utf8' });
  const top = (ps.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean)
    .map(l => { const m = /^([\d.]+)\s+(.*)$/.exec(l); return m ? { cpu: Number(m[1]), command: m[2].replace(/^.*\//, '') } : null; })
    .filter((x): x is { cpu: number; command: string } => x !== null && x.cpu > 0)
    .sort((a, b) => b.cpu - a.cpu).slice(0, 6);
  return { loadavg: loadavg().map(v => round(v, 2)), top };
}

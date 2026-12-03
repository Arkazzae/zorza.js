import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

type Suite = 'render' | 'physics' | 'quality' | 'look-parity' | 'render2d' | 'physics2d';

export function runTimestamp(): string {
  return new Date().toISOString().replaceAll(':', '-');
}

export function runDirectory(bench: string, name: string, suite: Suite): string {
  if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new Error('The benchmark run name must be a single directory name.');
  }
  return join(bench, '.runs', name, suite);
}

/** Named inputs can come from a new run or from the original flat results archive. */
export async function readRunInput(bench: string, name: string, suite: 'render' | 'physics' | 'quality',
  file: 'report.json' | 'raw/runs.json' | 'raw/tuning.json' | 'raw/match-scan.json'): Promise<string> {
  const path = join(runDirectory(bench, name, suite), file);
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const base = suite === 'render' ? name : `${name}-${suite}`;
  const archive = file === 'report.json' ? join(bench, 'results', base + '.json')
    : join(bench, 'results', 'raw', base, file.slice('raw/'.length));
  try {
    return await readFile(archive, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`Missing benchmark input. Looked for ${path} and ${archive}.`, { cause: error });
  }
}

/** The standalone 2D runners also support their original explicit JSON output path. */
export function comparisonOutput(bench: string, suite: 'render2d' | 'physics2d', options: { name?: string; out?: string }): string {
  if (options.out !== undefined) {
    if (options.name !== undefined) throw new Error('Choose --name for a local run or --out for an explicit JSON file.');
    return resolve(options.out);
  }
  return join(runDirectory(bench, options.name ?? runTimestamp(), suite), 'report.json');
}

export async function writeComparisonJson(path: string, json: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, json);
  console.error(`Wrote ${relative(process.cwd(), path)}`);
}

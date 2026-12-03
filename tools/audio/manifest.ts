// Lists the audio files of a folder as the path list audio.defineLibrary()
// expects (the engine never lists directories itself).
//
//   node tools/audio/manifest.ts <dir> --out <manifest.json> [--prefix audio/] [--languages pl]
//
// Writes { "files": ["sfx/door/open_01.mp3", …], "entries": [...scanLibrary output] }.
// Folders and files starting with '_' or '.' are skipped (e.g. vo/packs/_rejected).
// Reads its input; writes only --out.

import { readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { runAudioScript, type AudioCommand } from './command.ts';
import { scanLibrary } from '../../src/audio/library.ts';

const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.opus', '.webm', '.m4a', '.flac']);

export async function listAudio(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (p: string): Promise<void> => {
    for (const f of (await readdir(p)).sort()) {
      if (f.startsWith('.') || f.startsWith('_')) continue;
      const q = join(p, f);
      if ((await stat(q)).isDirectory()) await walk(q);
      else if (AUDIO_EXT.has(extname(f).toLowerCase())) out.push(relative(dir, q).split(sep).join('/'));
    }
  };
  await walk(dir);
  return out;
}

async function run(args: string[]): Promise<void | 2> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { out: { type: 'string' }, prefix: { type: 'string', default: '' }, languages: { type: 'string', default: 'pl' } } });
  if (!values.out || positionals.length !== 1) return 2;
  const files = (await listAudio(resolve(positionals[0]))).map(f => values.prefix + f);
  const entries = scanLibrary(files, { root: values.prefix, languages: values.languages.split(',').filter(Boolean) });
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(resolve(values.out), JSON.stringify({ files, entries }, null, 1) + '\n');
  console.log(JSON.stringify({ out: resolve(values.out), files: files.length, sounds: entries.length }));
}

export const manifestCommand: AudioCommand = {
  usage: '<dir> --out <manifest.json> [--prefix audio/] [--languages pl]',
  run,
};

await runAudioScript('manifest', import.meta.url, manifestCommand);

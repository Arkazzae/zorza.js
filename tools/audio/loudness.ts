// Integrated loudness (EBU R128) per file, to match levels across a library.
//
//   node tools/audio/loudness.ts <dir | files…> [--target=-16] [--json <report.json>] [--root <dir>]
// (negative values need the = form: node:util parseArgs reads "-16" as an option)
//
// Prints one line per file: integrated LUFS, loudness range, true peak, and the
// gain (dB) that brings it to --target, plus a per-folder median. With --json
// the same data is written there, ready to become each sound's `volume`
// (dbToGain(gainDb)). Reads its inputs; writes only --json.

import { readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { runAudioScript, type AudioCommand } from './command.ts';
import { measureLoudness, type Loudness } from './ffmpeg.ts';

const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.opus', '.webm', '.m4a', '.flac']);

async function walk(p: string, out: string[]): Promise<void> {
  const st = await stat(p);
  if (!st.isDirectory()) { out.push(p); return; }
  for (const f of (await readdir(p)).sort()) {
    if (f.startsWith('.') || f.startsWith('_')) continue;
    const q = join(p, f);
    if ((await stat(q)).isDirectory()) await walk(q, out);
    else if (AUDIO_EXT.has(extname(f).toLowerCase())) out.push(q);
  }
}

/** Gain to reach `target`, limited so the true peak stays at or under −1 dBTP. */
export function gainToTarget(l: Loudness, target: number, ceiling = -1): number {
  if (!Number.isFinite(l.integrated)) return 0;
  const g = target - l.integrated;
  return Number.isFinite(l.truePeak) ? Math.min(g, ceiling - l.truePeak) : g;
}

export function median(xs: number[]): number {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function run(args: string[]): Promise<void | 2> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { target: { type: 'string', default: '-16' }, json: { type: 'string' }, root: { type: 'string' }, concurrency: { type: 'string', default: '6' } } });
  if (positionals.length === 0) return 2;
  const target = Number(values.target);
  const files: string[] = [];
  for (const p of positionals) await walk(resolve(p), files);
  const root = resolve(values.root ?? (positionals.length === 1 ? positionals[0] : '.'));
  const rows: { file: string; integrated: number; range: number; truePeak: number; gainDb: number }[] = new Array(files.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const i = next++;
      const l = await measureLoudness(files[i]);
      rows[i] = { file: relative(root, files[i]).split(sep).join('/'), ...l, gainDb: Math.round(gainToTarget(l, target) * 10) / 10 };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, worker));
  const byFolder = new Map<string, number[]>();
  for (const r of rows) {
    const d = r.file.includes('/') ? r.file.slice(0, r.file.lastIndexOf('/')) : '.';
    (byFolder.get(d) ?? byFolder.set(d, []).get(d)!).push(r.integrated);
  }
  const pad = Math.min(60, Math.max(...rows.map(r => r.file.length)));
  for (const r of rows) console.log(`${r.file.padEnd(pad)}  ${fmt(r.integrated)} LUFS  LRA ${fmt(r.range)}  peak ${fmt(r.truePeak)} dBTP  gain ${r.gainDb >= 0 ? '+' : ''}${r.gainDb} dB`);
  console.log('');
  for (const [d, xs] of [...byFolder].sort()) console.log(`${d.padEnd(pad)}  median ${fmt(median(xs))} LUFS over ${xs.length} files`);
  if (values.json) {
    await mkdir(dirname(resolve(values.json)), { recursive: true });
    await writeFile(resolve(values.json), JSON.stringify({ target, files: rows, folders: Object.fromEntries([...byFolder].map(([d, xs]) => [d, median(xs)])) }, null, 1) + '\n');
  }
}

function fmt(x: number): string { return Number.isFinite(x) ? x.toFixed(1).padStart(6) : '  -inf'; }

export const loudnessCommand: AudioCommand = {
  usage: '<dir | files…> [--target=-16] [--json report.json] [--root <dir>] [--concurrency 6]',
  run,
};

await runAudioScript('loudness', import.meta.url, loudnessCommand);

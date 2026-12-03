// Loudness envelopes for dialogue lines (jaw animation), computed with the
// same function the runtime uses (src/audio/envelope.ts computeRms).
//
//   node tools/audio/envelope.ts <dir | files…> --out <envelopes.json> [--rate 100] [--root <prefix>] [--encoding u8|f32]
//
// Output: { "rate": 100, "files": { "vo/guide/talk_r1a.mp3": { "duration": 3.69, "peak": 0.21, "values": "u8:…" } } }
// Keys are paths relative to --root (default: the common input directory).
// 'u8' stores each value as one byte relative to the line's peak (compact, enough
// for a jaw); 'f32' stores base64 float32 RMS. Either goes into a line's
// `envelope` field as { rate, values } and envelopeFromData() reads it.
//
// The tool reads its inputs and writes only --out.

import { readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { runAudioScript, type AudioCommand } from './command.ts';
import { computeRms } from '../../src/audio/envelope.ts';
import { decodePcm } from './ffmpeg.ts';

const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.opus', '.webm', '.m4a', '.flac']);
const DECODE_RATE = 48000;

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

/** Encodes RMS values: 'u8:' + hex bytes relative to the peak, or base64 float32. */
export function encodeEnvelope(values: Float32Array, peak: number, encoding: 'u8' | 'f32'): string {
  if (encoding === 'f32') return Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString('base64');
  let hex = 'u8:';
  for (let i = 0; i < values.length; i++) {
    const b = peak > 0 ? Math.round((values[i] / peak) * 255) : 0;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

async function run(args: string[]): Promise<void | 2> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { out: { type: 'string' }, rate: { type: 'string', default: '100' }, root: { type: 'string' }, encoding: { type: 'string', default: 'u8' } },
  });
  if (!values.out || positionals.length === 0) return 2;
  const rate = Number(values.rate);
  const encoding = values.encoding === 'f32' ? 'f32' : 'u8';
  const files: string[] = [];
  for (const p of positionals) await walk(resolve(p), files);
  const root = resolve(values.root ?? (positionals.length === 1 && (await stat(positionals[0])).isDirectory() ? positionals[0] : dirname(files[0])));
  const outFiles: Record<string, { duration: number; peak: number; values: string }> = {};
  for (const f of files) {
    const pcm = await decodePcm(f, DECODE_RATE, 1);
    const env = computeRms(pcm, pcm[0].length, DECODE_RATE, rate);
    const key = relative(root, f).split(sep).join('/');
    outFiles[key] = { duration: Math.round((pcm[0].length / DECODE_RATE) * 1000) / 1000, peak: Math.round(env.peak * 1e5) / 1e5, values: encodeEnvelope(env.values, env.peak, encoding) };
  }
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(resolve(values.out), JSON.stringify({ rate, encoding, files: outFiles }) + '\n');
  console.log(JSON.stringify({ out: resolve(values.out), files: files.length, rate, encoding }));
}

export const envelopeCommand: AudioCommand = {
  usage: '<dir | files…> --out <envelopes.json> [--rate 100] [--root <dir>] [--encoding u8|f32]',
  run,
};

await runAudioScript('envelope', import.meta.url, envelopeCommand);

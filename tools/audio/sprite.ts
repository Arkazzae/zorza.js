// Builds an audio sprite (one file, many clips) and its definition.
//
//   node tools/audio/sprite.ts <dir | files…> --out <path/base> [--formats webm,mp3]
//     [--rate 48000] [--channels 2] [--gap 0.25] [--loop name,name] [--bitrate 128k] [--align 128]
//
// Writes <base>.<fmt> for each format and <base>.json:
//   { "version": 1, "src": ["base.webm", "base.mp3"], "sampleRate": 48000, "gap": 0.25,
//     "sprite": { "open_01": [offsetMs, durationMs], "hum": [offsetMs, durationMs, true] } }
// which is Howler's sprite format; the engine reads it with audio.defineSprite()
// and groups name_01, name_02… into variant sounds.
//
// Clips start on a sample-frame boundary (a multiple of --align frames) and are
// separated by --gap seconds of silence, so a decoder that misplaces a few
// frames cannot bleed one clip into the next. Looping regions need exact
// boundaries. Measured in Chrome (examples/audio ?sprite=): WAV and MP3 (the
// LAME gapless header ffmpeg writes is honoured) land on the exact frames;
// WebM/Opus decodes a constant 24 frames (0.5 ms at 48 kHz) earlier than
// ffmpeg does. So keep looped regions in WAV or MP3 sprites (or their own
// files). --verify decodes each output back with ffmpeg and reports the offset
// error of every clip (ffmpeg's decoder, not a browser's).
//
// The tool reads its inputs and writes only the --out files.

import { readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runAudioScript, type AudioCommand } from './command.ts';
import { decodePcm, encodePcm } from './ffmpeg.ts';

const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.opus', '.webm', '.m4a', '.flac', '.aac']);

export interface LayoutClip { name: string; frames: number; loop: boolean }
export interface LayoutEntry { name: string; start: number; frames: number; loop: boolean }

/** Places clips one after another: each start aligned to `align` frames, `gap` frames of silence between. */
export function layoutSprite(clips: readonly LayoutClip[], gapFrames: number, align = 1): { entries: LayoutEntry[]; total: number } {
  const entries: LayoutEntry[] = [];
  let at = 0;
  for (const c of clips) {
    const start = Math.ceil(at / align) * align;
    entries.push({ name: c.name, start, frames: c.frames, loop: c.loop });
    at = start + c.frames + gapFrames;
  }
  return { entries, total: Math.max(0, at - gapFrames) + gapFrames };
}

/** Howler-format sprite JSON (milliseconds, 3 decimals: one frame at 48 kHz is 0.021 ms). */
export function spriteJson(entries: readonly LayoutEntry[], rate: number, src: string[], gapSeconds: number): Record<string, unknown> {
  const ms = (frames: number): number => Math.round((frames / rate) * 1e6) / 1e3;
  const sprite: Record<string, [number, number] | [number, number, boolean]> = {};
  for (const e of entries) sprite[e.name] = e.loop ? [ms(e.start), ms(e.frames), true] : [ms(e.start), ms(e.frames)];
  return { version: 1, src, sampleRate: rate, gap: gapSeconds, sprite };
}

async function listInputs(inputs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const i of inputs) {
    const st = await stat(i);
    if (st.isDirectory()) {
      for (const f of (await readdir(i)).sort()) if (AUDIO_EXT.has(extname(f).toLowerCase())) out.push(join(i, f));
    } else out.push(i);
  }
  return out;
}

/**
 * Offset error (frames) of `clip` placed at `expected` inside `whole`: the lag
 * with the best normalised cross-correlation of the clip's loudest window.
 */
export function locate(whole: Float32Array, clip: Float32Array, expected: number, search: number): number {
  const n = Math.min(clip.length, 2048);
  // Loudest window of the clip (a quiet lead-in would correlate with anything).
  let from = 0, best = -1;
  for (let o = 0; o + n <= clip.length; o += 256) {
    let e = 0;
    for (let i = 0; i < n; i++) e += clip[o + i] * clip[o + i];
    if (e > best) { best = e; from = o; }
  }
  let ee = 0;
  for (let i = 0; i < n; i++) ee += clip[from + i] ** 2;
  if (ee === 0) return 0;
  let lag = 0, score = -Infinity;
  for (let d = -search; d <= search; d++) {
    const o = expected + from + d;
    if (o < 0 || o + n > whole.length) continue;
    let xy = 0, yy = 0;
    for (let i = 0; i < n; i++) { const y = whole[o + i]; xy += y * clip[from + i]; yy += y * y; }
    const c = yy > 0 ? xy / Math.sqrt(ee * yy) : -1;
    if (c > score) { score = c; lag = d; }
  }
  return lag;
}

async function run(args: string[]): Promise<void | 2> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      out: { type: 'string' }, formats: { type: 'string', default: 'webm,mp3' }, rate: { type: 'string', default: '48000' },
      channels: { type: 'string', default: '2' }, gap: { type: 'string', default: '0.25' }, loop: { type: 'string', default: '' },
      bitrate: { type: 'string' }, align: { type: 'string', default: '128' }, verify: { type: 'boolean', default: false },
    },
  });
  if (!values.out || positionals.length === 0) return 2;
  const rate = Number(values.rate), channels = Number(values.channels), gap = Number(values.gap), align = Math.max(1, Number(values.align));
  const loops = new Set(values.loop.split(',').filter(Boolean));
  const files = await listInputs(positionals);
  if (files.length === 0) throw new Error('no audio files in the inputs');
  const decoded: { name: string; pcm: Float32Array[] }[] = [];
  const names = new Set<string>();
  for (const f of files) {
    const name = basename(f, extname(f));
    if (names.has(name)) throw new Error(`two inputs are named '${name}'`);
    names.add(name);
    decoded.push({ name, pcm: await decodePcm(f, rate, channels) });
  }
  const { entries, total } = layoutSprite(decoded.map(d => ({ name: d.name, frames: d.pcm[0].length, loop: loops.has(d.name) })), Math.round(gap * rate), align);
  const pcm = Array.from({ length: channels }, () => new Float32Array(total));
  entries.forEach((e, i) => { for (let c = 0; c < channels; c++) pcm[c].set(decoded[i].pcm[c], e.start); });
  const base = resolve(values.out);
  await mkdir(dirname(base), { recursive: true });
  const formats = values.formats.split(',').filter(Boolean);
  const src: string[] = [];
  for (const fmt of formats) {
    const out = `${base}.${fmt}`;
    await encodePcm(pcm, out, { rate, channels, bitrate: values.bitrate });
    src.push(basename(out));
  }
  const json = spriteJson(entries, rate, src, gap);
  await writeFile(`${base}.json`, JSON.stringify(json, null, 1) + '\n');
  const report: Record<string, unknown> = { out: `${base}.json`, clips: entries.length, seconds: Math.round((total / rate) * 1000) / 1000, formats: src };
  if (values.verify) {
    const errors: Record<string, Record<string, number>> = {};
    for (const fmt of formats) {
      const back = await decodePcm(`${base}.${fmt}`, rate, 1);
      const mono = (i: number): Float32Array => { const m = new Float32Array(decoded[i].pcm[0].length); for (let c = 0; c < channels; c++) { const d = decoded[i].pcm[c]; for (let k = 0; k < m.length; k++) m[k] += d[k] / channels; } return m; };
      errors[fmt] = {};
      entries.forEach((e, i) => { errors[fmt][e.name] = locate(back[0], mono(i), e.start, 600); });
    }
    report.offsetErrorFrames = errors;
  }
  console.log(JSON.stringify(report, null, 1));
}

export const spriteCommand: AudioCommand = {
  usage: '<dir | files…> --out <path/base> [--formats webm,mp3] [--rate 48000] [--channels 2] [--gap 0.25] [--loop a,b] [--bitrate 128k] [--align 128] [--verify]',
  run,
};

await runAudioScript('sprite', import.meta.url, spriteCommand);

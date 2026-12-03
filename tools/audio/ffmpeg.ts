// Thin wrappers around the installed ffmpeg/ffprobe for the audio tools.
// They read their inputs and write only where they are told to.

import { spawn } from 'node:child_process';

export const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
export const FFPROBE = process.env.FFPROBE ?? 'ffprobe';

export interface RunResult { code: number; stdout: Buffer; stderr: string }

export function run(cmd: string, args: string[], input?: Buffer): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = input
      ? spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => out.push(d));
    // setEncoding decodes across reads, so a character split between two reads survives.
    p.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; if (err.length > 4e6) err = err.slice(-2e6); });
    p.on('error', (error: NodeJS.ErrnoException) => {
      const message = error.code === 'ENOENT'
        ? `FFmpeg executable '${cmd}' was not found. Install FFmpeg and add ffmpeg to PATH, or set FFMPEG to its path.`
        : `Could not launch '${cmd}': ${error.message}`;
      reject(new Error(message, { cause: error }));
    });
    p.on('close', code => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err }));
    if (input && p.stdin) {
      // A child that exits before reading its input reports its own failure on close.
      p.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') reject(error);
      });
      p.stdin.end(input);
    }
  });
}

/** Decodes any file to planar float32 channels at `rate` Hz. */
export async function decodePcm(file: string, rate: number, channels: number): Promise<Float32Array[]> {
  const r = await run(FFMPEG, ['-v', 'error', '-i', file, '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', String(channels), '-ar', String(rate), '-']);
  if (r.code !== 0) throw new Error(`ffmpeg could not decode ${file}: ${r.stderr.trim()}`);
  const all = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength >> 2);
  const frames = Math.floor(all.length / channels);
  const out: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    const ch = new Float32Array(frames);
    for (let i = 0; i < frames; i++) ch[i] = all[i * channels + c];
    out.push(ch);
  }
  return out;
}

/** Interleaves planar channels into little-endian float32 bytes. */
export function interleave(channels: Float32Array[]): Buffer {
  const n = channels[0].length, nc = channels.length;
  const buf = Buffer.alloc(n * nc * 4);
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) buf.writeFloatLE(channels[c][i], (i * nc + c) * 4);
  return buf;
}

export interface EncodeOptions { rate: number; channels: number; bitrate?: string; vorbis?: 'lib' | 'native' }

let encoders: string | null = null;
/** Which Vorbis encoder this ffmpeg build has. */
export async function vorbisEncoder(): Promise<'lib' | 'native'> {
  if (encoders === null) encoders = (await run(FFMPEG, ['-hide_banner', '-encoders'])).stdout.toString();
  return /\blibvorbis\b/.test(encoders) ? 'lib' : 'native';
}

/** Codec arguments per output extension. */
export function codecArgs(ext: string, o: EncodeOptions): string[] {
  const br = o.bitrate ? ['-b:a', o.bitrate] : [];
  switch (ext) {
    case 'mp3': return ['-c:a', 'libmp3lame', ...(br.length ? br : ['-q:a', '2'])];
    case 'opus': return ['-c:a', 'libopus', ...(br.length ? br : ['-b:a', '96k']), '-f', 'ogg'];
    case 'webm': return ['-c:a', 'libopus', ...(br.length ? br : ['-b:a', '96k']), '-f', 'webm'];
    // libvorbis when the build has it, else ffmpeg's own (experimental) encoder.
    case 'ogg': return o.vorbis === 'native' ? ['-c:a', 'vorbis', '-strict', '-2', '-q:a', '5', '-ac', '2'] : ['-c:a', 'libvorbis', '-q:a', '5'];
    case 'm4a': return ['-c:a', 'aac', ...(br.length ? br : ['-b:a', '128k']), '-movflags', '+faststart'];
    case 'flac': return ['-c:a', 'flac'];
    case 'wav': return ['-c:a', 'pcm_s16le'];
    default: throw new Error(`unsupported output format '${ext}'`);
  }
}

/** Encodes planar PCM to `out` (format from its extension). */
export async function encodePcm(channels: Float32Array[], out: string, o: EncodeOptions): Promise<void> {
  const ext = out.slice(out.lastIndexOf('.') + 1).toLowerCase();
  const opts = ext === 'ogg' && !o.vorbis ? { ...o, vorbis: await vorbisEncoder() } : o;
  const args = ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(o.rate), '-ac', String(channels.length), '-i', '-', ...codecArgs(ext, opts), out];
  const r = await run(FFMPEG, args, interleave(channels));
  if (r.code !== 0) throw new Error(`ffmpeg could not encode ${out}: ${r.stderr.trim()}`);
}

export interface Loudness {
  /** Integrated loudness, LUFS. */
  integrated: number;
  /** Loudness range, LU. */
  range: number;
  /** True peak, dBTP. */
  truePeak: number;
}

/** Parses the summary ffmpeg's ebur128 filter prints at the end. */
export function parseEbur128(stderr: string): Loudness {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const num = (re: RegExp): number => { const m = re.exec(summary); return m ? Number(m[1]) : NaN; };
  return {
    integrated: num(/I:\s+(-?[\d.]+|-inf)\s+LUFS/),
    range: num(/LRA:\s+(-?[\d.]+)\s+LU/),
    truePeak: num(/Peak:\s+(-?[\d.]+|-inf)\s+dBFS/),
  };
}

export async function measureLoudness(file: string): Promise<Loudness> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  if (r.code !== 0) throw new Error(`ffmpeg could not measure ${file}: ${r.stderr.slice(-500)}`);
  return parseEbur128(r.stderr);
}

// ASTC encoding time and quality on the P45 corpus: our encoder (this checkout's src/pack/astc.ts) against KTX-Software
// 4.4.2 at the preset that matches our PSNR, against another revision of our own encoder, and where its time goes.
//
//   node bench/texture/astc-time.ts ktx    --inputs <corpus> --ktx <ktx 4.4.2> [--footprint 4x4,6x6] [--names a,b] [--medium] [--also fast]
//   node bench/texture/astc-time.ts ab     --inputs <corpus> --base <dir with src/> [--footprint …] [--names …] [--noise]
//   node bench/texture/astc-time.ts check  --inputs <corpus> [--base <dir>] [--ktx <ktx>] [--footprint …] [--names …] [--held-out]
//   node bench/texture/astc-time.ts phases --inputs <corpus> [--footprint …] [--names …]
//   node bench/texture/astc-time.ts etc2   --inputs <corpus>
//
// The corpus is a directory with inputs.json and inputs/: 20 PNGs, each profile one of them at 4 × 4, 6 × 6 or 8 × 8 in
// its historical crop, sRGB colour or a linear normal map (channels 'rg'). Every file and its decoded RGBA are checked
// against the manifest's digests before anything runs.
//
// Timing (ktx, ab). Each side runs in a loop until it has taken at least --min seconds (0.25 by default) of CPU time;
// a pair is one loop of each side, the order alternating from pair to pair (and starting the other way round for
// alternate profiles); the result is the median over --pairs (9) of the per-pair ratio. Our time is the CPU time of
// this process (user + system) around encodeAstc alone. KTX's is the CPU time of its child processes (getrusage,
// through bash's `times`), one thread, less its start: the same loop on a 4 × 4 PNG, at the same repetition count, and
// the repetition count is chosen so that the time net of the start reaches --min too.
// The matched preset is the first of medium, thorough and exhaustive whose PSNR is at least ours less 0.15 dB, the rule
// of the 0.7.2 gate; if none reaches it the profile has no verdict. The gate is ours / KTX at most 3. The rule's floor
// is medium: KTX's fastest and fast presets are not matched, even where they reach our PSNR (check records whether
// they do; --also times another preset beside the matched one, outside the verdict).
//
// check: bytes and PSNR per profile, with the base's bytes when --base is given, and with KTX's own decoder (our blocks
// in the container KTX wrote for the same image, extracted to PNG) when --ktx is given, beside the PSNR of KTX's
// fastest, fast and medium presets and whether each reaches ours less 0.15 dB. phases: where the time of one
// encode goes, from the V8 sampling profiler, by the encoder's stages; and how many blocks are one colour or repeat an
// earlier block of the same level. etc2: the seven ETC2/EAC rows against BC7/BC5 by the 0.7.2 gate's own method (strips
// of 32 rows, each encoded 16384 / (width × 32) times per round, six rounds of which the first is a warm-up, the
// median of the five ratios), limit 3.
//
// Writes one JSON object per line to stdout (and to --out when given). Run it on an idle machine: it measures time.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { cpus, hostname, loadavg, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';
import { decodeAstc } from '../../src/pack/astc-decode.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { heldOutImages } from './held-out.ts';

type Encode = (rgba: Uint8Array, width: number, height: number, options: {
  block: [number, number]; srgb: boolean; channels: 'rgba' | 'rg';
}) => Uint8Array;

const CORPUS = 'b92e2c1c29bfc1dac158904ccd46b40692741c8a6a70f9f0edbb90443fc6c824';
const PRESETS = ['medium', 'thorough', 'exhaustive'] as const;
const MATCH_DB = 0.15, LIMIT = 3;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    inputs: { type: 'string' }, ktx: { type: 'string' }, base: { type: 'string' }, out: { type: 'string' },
    footprint: { type: 'string' }, names: { type: 'string' }, pairs: { type: 'string' }, min: { type: 'string' },
    medium: { type: 'boolean' }, also: { type: 'string' }, interval: { type: 'string' }, noise: { type: 'boolean' }, 'held-out': { type: 'boolean' },
  },
});
const mode = positionals[0];
if (!['ktx', 'ab', 'check', 'phases', 'etc2'].includes(mode) || !values.inputs || (mode === 'ktx' && !values.ktx) || (mode === 'ab' && !values.base)) {
  throw new Error('usage: astc-time.ts ktx|ab|check|phases --inputs <corpus> [--ktx <ktx>] [--base <dir>] [--footprint 4x4,…] [--names …] [--pairs 9] [--min 0.25] [--medium] [--also <presets>] [--out <file>]');
}
const PAIRS = Number(values.pairs ?? 9), MIN = Number(values.min ?? 0.25);
if (!Number.isInteger(PAIRS) || PAIRS < 1 || PAIRS % 2 !== 1 || !(MIN > 0)) throw new Error('--pairs must be odd and --min positive');

const emit = (row: Record<string, unknown>): void => {
  const line = JSON.stringify(row, (_k, v) => (v === Infinity ? 'inf' : v)) + '\n';
  process.stdout.write(line);
  if (values.out) appendFileSync(values.out, line);
};
const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1];

// ---------------------------------------------------------------------------
// Corpus and profiles

interface Asset { name: string; crop: string; file: string; width: number; height: number; sha256: string; rgbaSha256: string; rg: boolean }
const root = resolve(values.inputs);
const manifest = readFileSync(join(root, 'inputs.json'));
if (sha(manifest) !== CORPUS) throw new Error('P45 manifest digest mismatch');
const corpus = JSON.parse(manifest.toString()) as {
  astc: Asset[]; tiny: { file: string; sha256: string };
  etc2: { name: string; width: number; height: number; kind: 'rgb' | 'rgba' | 'rg11'; file: string; sha256: string }[];
};
const verified = (file: string, digest: string): Uint8Array => {
  const bytes = readFileSync(join(root, 'inputs', file));
  if (sha(bytes) !== digest) throw new Error(`P45 input digest mismatch: ${file}`);
  return bytes;
};
verified(corpus.tiny.file, corpus.tiny.sha256);

interface Profile { key: string; asset: Asset; block: number; rgba: Uint8Array; options: { block: [number, number]; srgb: boolean; channels: 'rgba' | 'rg' } }
const footprints = (values.footprint ?? '4x4,6x6,8x8').split(',').map((f) => {
  const m = /^(\d+)x\1$/.exec(f);
  if (!m || !['4', '6', '8'].includes(m[1])) throw new Error(`unknown footprint ${f}`);
  return Number(m[1]);
});
const names = values.names ? new Set(values.names.split(',')) : null;
const profiles: Profile[] = [];
for (const block of footprints) {
  for (const asset of corpus.astc) {
    if (asset.crop !== (block === 6 ? 'm6' : 'p2') || (names && !names.has(asset.name))) continue;
    const png = decodePngPixels(verified(asset.file, asset.sha256), (bytes, maxOutputLength) => inflateSync(bytes, { maxOutputLength }));
    if (png.width !== asset.width || png.height !== asset.height || sha(png.rgba) !== asset.rgbaSha256) throw new Error(`decoded pixels differ: ${asset.file}`);
    profiles.push({
      key: `${block}x${block}/${asset.name}`, asset, block, rgba: png.rgba,
      options: { block: [block, block], srgb: !asset.rg, channels: asset.rg ? 'rg' : 'rgba' },
    });
  }
}

// --held-out takes the images of bench/texture/held-out.ts instead of the corpus (sRGB colour, or a linear normal map),
// for accepting on images the encoder was not tuned on: with check and ab, against --base.
if (values['held-out']) {
  profiles.length = 0;
  for (const block of footprints) {
    for (const image of heldOutImages()) {
      if (names && !names.has(image.name)) continue;
      const asset: Asset = { name: image.name, crop: '', file: '', width: 512, height: 512, sha256: '', rgbaSha256: sha(image.rgba), rg: image.rg };
      profiles.push({ key: `${block}x${block}/${image.name}`, asset, block, rgba: image.rgba, options: { block: [block, block], srgb: !image.rg, channels: image.rg ? 'rg' : 'rgba' } });
    }
  }
}

// --noise adds a 512 × 512 image of uniform noise (sRGB, every byte random) per footprint: no two blocks alike, the
// worst case for reusing repeated blocks. Not part of the P45 corpus, so not in the ktx gate.
if (values.noise) {
  for (const block of footprints) {
    let s = 0x2545f491;
    const rgba = new Uint8Array(512 * 512 * 4);
    for (let i = 0; i < rgba.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; rgba[i] = s & 255; }
    const asset: Asset = { name: 'noise', crop: '', file: '', width: 512, height: 512, sha256: '', rgbaSha256: sha(rgba), rg: false };
    profiles.push({ key: `${block}x${block}/noise`, asset, block, rgba, options: { block: [block, block], srgb: true, channels: 'rgba' } });
  }
}

// ---------------------------------------------------------------------------
// Quality: PSNR over the colour channels (R and G for a normal map) and over alpha, 8-bit units; a linear texture's
// UNORM16 decode is compared / 257, as the 0.7.2 gate did.

function psnr(source: Uint8Array, decoded: ArrayLike<number>, channels: readonly number[], scale: number): number {
  let total = 0;
  for (let i = 0; i < source.length; i += 4) for (const c of channels) { const d = source[i + c] - decoded[i + c] * scale; total += d * d; }
  return total === 0 ? Infinity : 10 * Math.log10((255 * 255) / (total / ((source.length / 4) * channels.length)));
}
function quality(p: Profile, decoded: ArrayLike<number>, scale: number): { db: number; alphaDb: number | null } {
  return { db: psnr(p.rgba, decoded, p.asset.rg ? [0, 1] : [0, 1, 2], scale), alphaDb: p.asset.rg ? null : psnr(p.rgba, decoded, [3], scale) };
}
const ourDecode = (p: Profile, blocks: Uint8Array) =>
  quality(p, decodeAstc(blocks, p.asset.width, p.asset.height, p.block, p.block, p.options.srgb), p.options.srgb ? 1 : 1 / 257);

// ---------------------------------------------------------------------------
// Encoders

const ours = await import('../../src/pack/astc.ts'), candidate = ours.encodeAstc as Encode;
const base = values.base ? (await import(pathToFileURL(join(resolve(values.base), 'src/pack/astc.ts')).href)).encodeAstc as Encode : null;
const encodeWith = (encode: Encode, p: Profile): Uint8Array => encode(p.rgba, p.asset.width, p.asset.height, p.options);

/** CPU seconds (user + system) of this process for `reps` encodes, and wall seconds. */
function ourLoop(encode: Encode, p: Profile, reps: number): { cpu: number; wall: number } {
  const t0 = performance.now(), c0 = process.cpuUsage();
  for (let r = 0; r < reps; r++) encodeWith(encode, p);
  const c = process.cpuUsage(c0), wall = (performance.now() - t0) / 1000;
  return { cpu: (c.user + c.system) / 1e6, wall };
}
/** Repetitions for at least MIN seconds, from one encode (after a warm-up). */
function ourReps(encode: Encode, p: Profile): number {
  encodeWith(encode, p);
  const one = ourLoop(encode, p, 1).cpu;
  return Math.max(1, Math.ceil((MIN * 1.1) / Math.max(one, 1e-4)));
}

// ---------------------------------------------------------------------------
// KTX

const ktx = values.ktx ? resolve(values.ktx) : null;
let ktxInfo: Record<string, string> | null = null;
if (ktx) {
  const version = spawnSync(ktx, ['--version'], { encoding: 'utf8' }).stdout.trim();
  if (!/\bv?4\.4\.2\b/.test(version)) throw new Error(`KTX 4.4.2 required, got ${version}`);
  ktxInfo = { path: ktx, version, sha256: sha(readFileSync(ktx)) };
}
const work = mkdtempSync(join(tmpdir(), 'astc-time-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

function ktxArgs(block: number, srgb: boolean, preset: string, input: string, output: string): string[] {
  return ['create', '--format', `ASTC_${block}x${block}_${srgb ? 'SRGB' : 'UNORM'}_BLOCK`, '--assign-tf', srgb ? 'srgb' : 'linear',
    '--astc-quality', preset, '--threads', '1', input, output];
}
function run(command: string, args: string[]): string {
  const r = spawnSync(command, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.error || r.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')}: ${r.error ?? r.stderr}`);
  return r.stdout;
}
/** CPU seconds of `reps` runs of KTX with these arguments: the children's user + system time (bash `times`). */
function ktxLoop(args: string[], reps: number): number {
  const script = 'n=$1; shift; i=0; while [ "$i" -lt "$n" ]; do "$@" >/dev/null || exit $?; i=$((i + 1)); done; times';
  const out = run('bash', ['-c', script, 'ktx-loop', String(reps), ktx!, ...args]).trim().split('\n');
  const m = /^(\d+)m([\d.]+)s\s+(\d+)m([\d.]+)s$/.exec(out[out.length - 1]);
  if (!m) throw new Error(`cannot read bash times: ${out.join(' | ')}`);
  return Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) * 60 + Number(m[4]);
}
/** The level of an unsupercompressed KTX2 file KTX wrote, and where it starts. */
function ktxLevel(file: Uint8Array, expected: number): { at: number; bytes: Uint8Array } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.length < 104 || Buffer.from(file.subarray(0, 12)).toString('hex') !== 'ab4b5458203230bb0d0a1a0a' || view.getUint32(44, true) !== 0) {
    throw new Error('expected an unsupercompressed KTX2 file');
  }
  const at = Number(view.getBigUint64(80, true)), length = Number(view.getBigUint64(88, true));
  if (length !== expected || at + length > file.length) throw new Error('KTX2 level length mismatch');
  return { at, bytes: file.subarray(at, at + length) };
}
const inputOf = (p: Profile): string => join(root, 'inputs', p.asset.file);
const levelBytes = (p: Profile): number => Math.ceil(p.asset.width / p.block) * Math.ceil(p.asset.height / p.block) * 16;

/** KTX's blocks at a preset, and the container it wrote them in. */
function ktxEncode(p: Profile, preset: string): Uint8Array {
  const output = join(work, 'texture.ktx2');
  run(ktx!, ktxArgs(p.block, p.options.srgb, preset, inputOf(p), output));
  return readFileSync(output);
}
/** Our blocks decoded by KTX: put in KTX's own container for the same image, extracted to PNG. */
function ktxDecode(p: Profile, container: Uint8Array, blocks: Uint8Array): { db: number; alphaDb: number | null } {
  const file = Uint8Array.from(container), { at } = ktxLevel(file, blocks.length), source = join(work, 'ours.ktx2'), png = join(work, 'ours.png');
  file.set(blocks, at);
  writeFileSync(source, file);
  rmSync(png, { force: true });
  run(ktx!, ['extract', source, png]);
  const back = decodePngPixels(readFileSync(png), (bytes, maxOutputLength) => inflateSync(bytes, { maxOutputLength }));
  if (back.width !== p.asset.width || back.height !== p.asset.height) throw new Error('KTX extract size mismatch');
  // A 16-bit PNG (UNORM) comes back as bytes already: decodePngPixels keeps the high byte.
  return quality(p, back.rgba, 1);
}

// ---------------------------------------------------------------------------
// Modes

const meta = {
  type: 'meta', mode, node: process.version, v8: process.versions.v8, host: hostname(), os: process.platform, release: release(),
  cpu: cpus()[0]?.model, load: loadavg(), date: new Date().toISOString(), manifestSha256: CORPUS, pairs: PAIRS, min: MIN,
  runnerSha256: sha(readFileSync(new URL(import.meta.url))), ktx: ktxInfo, base: values.base ?? null,
};
emit(meta);

if (mode === 'check') {
  for (const p of profiles) {
    const blocks = encodeWith(candidate, p), row: Record<string, unknown> = { type: 'check', key: p.key, sha256: sha(blocks), quality: ourDecode(p, blocks) };
    // The table of repeats: slots visited in all and in the longest lookup (its bound, TABLE_PROBES, is chosen from these).
    row.probes = ours.astcTableProbes();
    if (base) { const b = encodeWith(base, p); row.baseSha256 = sha(b); row.same = Buffer.from(b).equals(blocks); row.baseQuality = ourDecode(p, b); }
    if (ktx) {
      const presets: Record<string, { db: number; alphaDb: number | null; reaches: boolean }> = {};
      let medium: Uint8Array | null = null;
      for (const pr of ['fastest', 'fast', 'medium']) {
        const file = ktxEncode(p, pr), q = ourDecode(p, ktxLevel(file, levelBytes(p)).bytes);
        presets[pr] = { ...q, reaches: q.db >= (row.quality as { db: number }).db - MATCH_DB };
        if (pr === 'medium') medium = file;
      }
      row.ktxDecoded = ktxDecode(p, medium!, blocks);
      row.ktxPresets = presets;
    }
    emit(row);
  }
} else if (mode === 'ab') {
  for (const [index, p] of profiles.entries()) {
    const a = encodeWith(base!, p), b = encodeWith(candidate, p);
    const reps = Math.max(ourReps(base!, p), ourReps(candidate, p));
    // Wall time beside CPU time: a pair whose wall time runs past its CPU time was disturbed.
    const pairs: { base: number; candidate: number; baseWall: number; candidateWall: number; ratio: number }[] = [];
    for (let i = 0; i < PAIRS; i++) {
      let tb: { cpu: number; wall: number }, tc: { cpu: number; wall: number };
      if ((i + index) % 2 === 0) { tb = ourLoop(base!, p, reps); tc = ourLoop(candidate, p, reps); }
      else { tc = ourLoop(candidate, p, reps); tb = ourLoop(base!, p, reps); }
      pairs.push({ base: tb.cpu / reps, candidate: tc.cpu / reps, baseWall: tb.wall / reps, candidateWall: tc.wall / reps, ratio: tc.cpu / tb.cpu });
    }
    const ratio = median(pairs.map((x) => x.ratio));
    emit({
      type: 'ab', key: p.key, reps, same: Buffer.from(a).equals(b), ratio, wins: pairs.filter((x) => x.ratio < 1).length,
      baseS: median(pairs.map((x) => x.base)), candidateS: median(pairs.map((x) => x.candidate)),
      baseQuality: ourDecode(p, a), quality: ourDecode(p, b), pairs, load: loadavg(),
    });
  }
} else if (mode === 'ktx') {
  const tinyArgs = ktxArgs(4, true, 'medium', join(root, 'inputs', corpus.tiny.file), join(work, 'tiny.ktx2'));
  for (const [index, p] of profiles.entries()) {
    const ours = encodeWith(candidate, p), q = ourDecode(p, ours), expected = levelBytes(p);
    const refQuality: Record<string, { db: number; alphaDb: number | null }> = {};
    let preset: string | null = null, container: Uint8Array | null = null;
    for (const pr of PRESETS) {
      const file = ktxEncode(p, pr);
      refQuality[pr] = ourDecode(p, ktxLevel(file, expected).bytes);
      container ??= file;
      if (refQuality[pr].db >= q.db - MATCH_DB) { preset = pr; break; }
    }
    const timed = [...new Set([...(preset ? [preset] : []), ...(values.medium ? ['medium'] : []), ...(values.also ? values.also.split(',') : [])])];
    const result: Record<string, unknown> = {};
    for (const pr of timed) {
      const args = ktxArgs(p.block, p.options.srgb, pr, inputOf(p), join(work, 'texture.ktx2'));
      // Calibrate: one run each (after a warm-up), then repetitions for MIN seconds net of the start.
      ktxLoop(args, 1); ktxLoop(tinyArgs, 1);
      const start1 = Math.min(ktxLoop(tinyArgs, 3) / 3, ktxLoop(tinyArgs, 3) / 3), total1 = ktxLoop(args, 1);
      const ktxReps = Math.max(1, Math.ceil((MIN * 1.1) / Math.max(total1 - start1, 1e-4)));
      const reps = ourReps(candidate, p);
      const pairs: { ours: number; ktx: number; start: number; ratio: number }[] = [];
      for (let i = 0; i < PAIRS; i++) {
        let o: number, total: number, start: number;
        if ((i + index) % 2 === 0) { o = ourLoop(candidate, p, reps).cpu / reps; total = ktxLoop(args, ktxReps) / ktxReps; start = ktxLoop(tinyArgs, ktxReps) / ktxReps; }
        else { start = ktxLoop(tinyArgs, ktxReps) / ktxReps; total = ktxLoop(args, ktxReps) / ktxReps; o = ourLoop(candidate, p, reps).cpu / reps; }
        const net = total - start;
        pairs.push({ ours: o, ktx: net, start, ratio: net > 0 ? o / net : Infinity });
      }
      const ratio = median(pairs.map((x) => x.ratio));
      result[pr] = {
        ratio, gate: ratio <= LIMIT ? 'pass' : 'fail', oursS: median(pairs.map((x) => x.ours)), ktxS: median(pairs.map((x) => x.ktx)),
        startS: median(pairs.map((x) => x.start)), reps, ktxReps, pairs,
      };
    }
    emit({
      type: 'ktx', key: p.key, width: p.asset.width, height: p.asset.height, channels: p.options.channels, srgb: p.options.srgb,
      sha256: sha(ours), quality: q, ktxDecoded: container ? ktxDecode(p, container, ours) : null, preset,
      margin: preset ? refQuality[preset].db - (q.db - MATCH_DB) : null, refQuality, timed: result,
      ratio: preset ? (result[preset] as { ratio: number }).ratio : null,
      gate: preset ? (result[preset] as { gate: string }).gate : 'no verdict', load: loadavg(),
    });
  }
} else if (mode === 'etc2') {
  const etc2 = await import('../../src/pack/etc2.ts'), etc2d = await import('../../src/pack/etc2-decode.ts');
  const bc = await import('../../src/pack/bc.ts'), bcd = await import('../../src/pack/bc-decode.ts');
  const cpuUs = (fn: () => void): number => { const c0 = process.cpuUsage(); fn(); const c = process.cpuUsage(c0); return c.user + c.system; };
  for (const a of corpus.etc2) {
    const rgba = verified(a.file, a.sha256), { width, height, kind } = a, rg = kind === 'rg11';
    const encode = kind === 'rgb' ? etc2.encodeEtc2Rgb : kind === 'rgba' ? etc2.encodeEtc2Rgba : etc2.encodeEacRg11;
    const base = rg ? bc.encodeBc5 : bc.encodeBc7;
    const rows = Math.min(height, 32), strips: Uint8Array[] = [];
    for (let y = 0; y < height; y += rows) strips.push(rgba.subarray(y * width * 4, (y + rows) * width * 4));
    const reps = Math.max(1, Math.round(16384 / (width * rows))), ratios: number[] = [];
    for (let round = 0; round <= 5; round++) {
      let bcUs = 0, ourUs = 0;
      for (const strip of strips) {
        bcUs += cpuUs(() => { for (let j = 0; j < reps; j++) base(strip, width, rows); });
        ourUs += cpuUs(() => { for (let j = 0; j < reps; j++) encode(strip, width, rows); });
      }
      if (round) ratios.push(ourUs / bcUs);
    }
    const ours = encode(rgba, width, height), back = kind === 'rgb' ? etc2d.decodeEtc2Rgb(ours, width, height)
      : kind === 'rgba' ? etc2d.decodeEtc2Rgba(ours, width, height) : etc2d.decodeEacRg11(ours, width, height);
    let se = 0;
    for (let t = 0; t < width * height; t++) {
      for (const c of rg ? [0, 1] : [0, 1, 2]) { const d = rgba[t * 4 + c] - (rg ? (back[t * 2 + c] * 255) / 2047 : back[t * 4 + c]); se += d * d; }
    }
    const ratio = median(ratios);
    emit({ type: 'etc2', name: a.name, kind, base: rg ? 'BC5' : 'BC7', ratios, ratio, gate: ratio <= LIMIT ? 'pass' : 'fail',
      db: 10 * Math.log10((255 * 255) / (se / (width * height * (rg ? 2 : 3)))), sha256: sha(ours), load: loadavg() });
  }
} else {
  // phases
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: Number(values.interval ?? 50) });
  for (const p of profiles) {
    const counts = blockCounts(p);
    encodeWith(candidate, p);
    const reps = Math.max(1, Math.ceil(1 / Math.max(ourLoop(candidate, p, 1).cpu, 1e-3)));
    await session.post('Profiler.start');
    const cpu = ourLoop(candidate, p, reps).cpu / reps;
    const { profile } = await session.post('Profiler.stop');
    emit({ type: 'phases', key: p.key, cpuS: cpu, reps, ...counts, shares: phaseShares(profile as CpuProfile), self: selfShares(profile as CpuProfile) });
  }
  session.disconnect();
}

// ---------------------------------------------------------------------------
// Phase attribution and block counts

interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string }; children?: number[] }[];
  samples: number[];
  timeDeltas: number[];
}

/**
 * Time by stage: each sample goes to the first stage below whose function is on its stack (in the encoder's file).
 * encodeCandidate under refineBest is refinement; under anything else, candidate encoding.
 */
function phaseShares(profile: CpuProfile): Record<string, number> {
  const parent = new Map<number, number>(), byId = new Map(profile.nodes.map((n) => [n.id, n]));
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const rules: [string, (fns: Set<string>) => boolean][] = [
    ['refinement', (f) => f.has('refineBest')],
    ['candidates', (f) => f.has('encodeCandidate')],
    ['ranking', (f) => f.has('rank')],
    ['second plane', (f) => f.has('secondPlane') || f.has('fitPlane2')],
    ['partition search', (f) => f.has('addPartitionedGroups')],
    ['one-partition lines', (f) => f.has('addGroups')],
    ['gather', (f) => f.has('gather')],
    ['block other', (f) => f.has('encodeBlock')],
    ['encoder other', (f) => f.size > 0],
  ];
  const time = new Map<string, number>(), memo = new Map<number, string>();
  let total = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i], dt = profile.timeDeltas[i] ?? 0;
    let phase = memo.get(id);
    if (phase === undefined) {
      const fns = new Set<string>();
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
        const n = byId.get(at)!;
        if (n.callFrame.url.endsWith('/src/pack/astc.ts')) fns.add(n.callFrame.functionName);
      }
      phase = rules.find(([, test]) => test(fns))?.[0] ?? 'outside';
      memo.set(id, phase);
    }
    time.set(phase, (time.get(phase) ?? 0) + dt);
    total += dt;
  }
  return Object.fromEntries([...time].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v / total]));
}

/** The 16 functions with the most samples of their own, as shares of the total. */
function selfShares(profile: CpuProfile): Record<string, number> {
  const byId = new Map(profile.nodes.map((n) => [n.id, n])), time = new Map<string, number>();
  let total = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const n = byId.get(profile.samples[i])!, dt = profile.timeDeltas[i] ?? 0, name = n.callFrame.functionName || '(anonymous)';
    time.set(name, (time.get(name) ?? 0) + dt);
    total += dt;
  }
  return Object.fromEntries([...time].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([k, v]) => [k, Math.round((1000 * v) / total) / 1000]));
}

/** Blocks of one colour, and blocks whose texels (as the encoder gathers them) repeat an earlier block's. */
function blockCounts(p: Profile): { blocks: number; flat: number; repeats: number } {
  const { width, height } = p.asset, b = p.block, nx = Math.ceil(width / b), ny = Math.ceil(height / b), seen = new Set<string>();
  const texels = new Uint8Array(b * b * 4);
  let flat = 0, repeats = 0;
  for (let by = 0; by < ny; by++) {
    for (let bx = 0; bx < nx; bx++) {
      const w = Math.min(b, width - bx * b), h = Math.min(b, height - by * b);
      for (let y = 0; y < b; y++) {
        for (let x = 0; x < b; x++) {
          const s = ((by * b + (y % h)) * width + bx * b + (x % w)) * 4, d = (y * b + x) * 4;
          texels[d] = p.rgba[s]; texels[d + 1] = p.rgba[s + 1];
          texels[d + 2] = p.asset.rg ? 0 : p.rgba[s + 2]; texels[d + 3] = p.asset.rg ? 255 : p.rgba[s + 3];
        }
      }
      let one = true;
      for (let i = 4; i < texels.length && one; i++) if (texels[i] !== texels[i & 3]) one = false;
      if (one) { flat++; continue; }
      const key = Buffer.from(texels).toString('latin1');
      if (seen.has(key)) repeats++; else seen.add(key);
    }
  }
  return { blocks: nx * ny, flat, repeats };
}

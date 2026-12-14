// Decompression bounded by what its caller expects (src/pack/codecs.ts): small hostile files whose compressed data
// floods far beyond their own headers (test/pack/hostile-inputs.ts) are refused, with the packer's own codecs and
// with Node's, before the flood costs memory or time.
//   - Each case is packed in a fresh process that reports the error or warning, the time and the rise of its peak
//     resident memory: a 256 MiB flood behind an 8 × 8 PNG (BuildOptions.compress, an impostor's base colour, a PNG
//     density sheet) or behind a 16-byte KTX2 level (zlib, Zstandard). Before the limits these took 1 to 4 s and
//     340 to 540 MiB each; now they must stay under 64 MiB and 1 s of CPU time.
//   - In this process, a codec that records its largest output shows how much each path lets it produce: at most the
//     size the header gives, never the flood (the review's cases, a 64 MiB flood behind a 4 × 4 PNG or level).

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildPack } from '../../src/pack/build.ts';
import { resolveCodecs, type Inflate } from '../../src/pack/codecs.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { inflate } from '../../src/pack/inflate.ts';
import { readKtx2 } from '../../src/pack/ktx2.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { cpuMs, ktx2With, pngWith, quadWith, zlibFlood, type CaseRun } from './hostile-inputs.ts';

const SCRIPT = fileURLToPath(new URL('./hostile-inputs.ts', import.meta.url));
const PEAK_MIB = 64, CPU_MS = 1000;

/**
 * Each case once per codec set, in a process of its own; a case's two processes run side by side and the cases one
 * after another, so that a tree without the limits does not flood more than about 1 GB at once.
 */
const runs = new Map<string, Promise<CaseRun>>();
let previous: Promise<unknown> = Promise.resolve();
for (const name of ['png', 'png-impostor', 'png-volume', 'ktx2-zlib', 'ktx2-zstd']) {
  const pair = previous.then(() => Promise.all((['own', 'node'] as const).map(async (codecs) => {
    const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, name, codecs], { encoding: 'utf8', maxBuffer: 1 << 20 });
    return [codecs, JSON.parse(stdout) as CaseRun] as const;
  })));
  previous = pair.catch(() => undefined);
  for (const codecs of ['own', 'node'] as const) runs.set(`${name} ${codecs}`, pair.then((both) => both.find(([c]) => c === codecs)![1]));
}
const run = (name: string, codecs: 'own' | 'node'): Promise<CaseRun> => runs.get(`${name} ${codecs}`)!;

function withinBounds(result: CaseRun, what: string): void {
  assert.ok(result.peakRiseMiB < PEAK_MIB, `${what}: the peak resident memory rose ${result.peakRiseMiB} MiB`);
  assert.ok(result.cpuMs < CPU_MS, `${what}: took ${result.cpuMs} ms of CPU time`);
}

/** What our inflate and Node's say when data would give more than the limit. */
const tooMuch = (limit: number): string => `(inflate: the data inflates to more than the ${limit} bytes expected|Cannot create a Buffer larger than ${limit} bytes)`;
/** The PNG reader's refusal of the flood behind an 8 × 8 RGBA image (8 rows of 33 bytes). */
const pngRefusal = `png: its image data \\(\\d+ bytes\\) for 8 × 8 texels does not inflate to the 264 bytes they take \\(${tooMuch(264)}\\)`;

for (const codecs of ['own', 'node'] as const) {
  const label = codecs === 'own' ? 'the packer\'s own codecs' : 'Node\'s codecs';

  test(`a PNG texture that floods is refused for its BC7 variant, quickly and in little memory, with ${label}`, async () => {
    const result = await run('png', codecs);
    assert.equal(result.error, null);
    assert.match(result.warnings[0] ?? '', new RegExp(`^image 'flood': no bc7-rgba-unorm-srgb variant \\(${pngRefusal}\\); its image is stored and loads in its place$`));
    withinBounds(result, 'png');
  });

  test(`an impostor's PNG base colour that floods is refused, quickly and in little memory, with ${label}`, async () => {
    const result = await run('png-impostor', codecs);
    assert.equal(result.error, null);
    assert.match(result.warnings[0] ?? '', new RegExp(`^quad\\.glb: impostor: image 'flood' could not be decoded \\(${pngRefusal}\\); baked with its material's factor$`));
    withinBounds(result, 'png-impostor');
  });

  test(`a PNG density sheet that floods is refused, quickly and in little memory, with ${label}`, async () => {
    const result = await run('png-volume', codecs);
    assert.equal(result.error?.name, 'GlbError');
    assert.match(result.error?.message ?? '', new RegExp(`^fog\\.png: ${pngRefusal}$`));
    withinBounds(result, 'png-volume');
  });

  test(`a zlib-supercompressed KTX2 level that floods is refused, quickly and in little memory, with ${label}`, async () => {
    const result = await run('ktx2-zlib', codecs);
    assert.equal(result.error?.name, 'GlbError');
    assert.match(result.error?.message ?? '',
      new RegExp(`^quad\\.glb: texture variant flood\\.ktx2: level 0 \\(\\d+ bytes of zlib data\\) does not decompress to its 16 bytes \\(${tooMuch(16)}\\)$`));
    withinBounds(result, 'ktx2-zlib');
  });

  // The packer has a Zstandard decoder of its own once the Basis lane's is merged; until then only a caller's runs.
  const zstd = codecs === 'node' ? nodeCodecs.zstdDecompress : resolveCodecs().zstdDecompress;
  test(`a Zstandard-supercompressed KTX2 level that floods is refused, quickly and in little memory, with ${label}`,
    { skip: zstd === undefined && 'no Zstandard decoder here' }, async () => {
      const result = await run('ktx2-zstd', codecs);
      assert.equal(result.error?.name, 'GlbError');
      assert.match(result.error?.message ?? '',
        new RegExp(`^quad\\.glb: texture variant flood\\.ktx2: level 0 \\(\\d+ bytes of Zstandard data\\) does not decompress to its 16 bytes \\(.+\\)$`));
      withinBounds(result, 'ktx2-zstd');
    });
}

// The review's cases: a 64 MiB flood behind a 4 × 4 PNG (4 rows of 17 bytes) or a 4 × 4 level (16 bytes), and an
// inflate that records the largest output it gave.
const FLOOD = zlibFlood(64 * 1024 * 1024);
const OUTPUT_BOUND = 1024, CPU_BOUND_MS = 300;

/** A 4 × 4 RGBA PNG with `idat` as its image data: pngWith's 8 × 8 header made 4 × 4. */
function png4(idat: Uint8Array): Uint8Array {
  const png = pngWith(idat), dv = new DataView(png.buffer);
  dv.setUint32(16, 4);
  dv.setUint32(20, 4);
  return png;
}

function recording(base: Inflate): { inflate: Inflate; largest: () => number } {
  let largest = 0;
  return {
    inflate: (bytes, maxBytes) => { const out = base(bytes, maxBytes); largest = Math.max(largest, out.length); return out; },
    largest: () => largest,
  };
}

/** Runs `pack`, which may refuse with a GlbError, and returns the CPU time it took. */
function timed(pack: () => unknown): number {
  const started = cpuMs();
  try { pack(); } catch (e) { if (!(e instanceof GlbError)) throw e; }
  return cpuMs() - started;
}

for (const [label, base] of [['the packer\'s inflate', inflate], ['Node\'s', nodeCodecs.inflate]] as const) {
  const quad = (): Uint8Array => quadWith(png4(FLOOD));
  const cases: [string, (codec: Inflate) => unknown][] = [
    ['decodePngPixels', (codec) => decodePngPixels(png4(FLOOD), codec)],
    ['buildPack with compress bc', (codec) => buildPack([{ file: 'bomb.glb', bytes: quad() }], { compress: ['bc'], codecs: { inflate: codec } })],
    ['buildPack with an impostor', (codec) => buildPack([{ file: 'bomb.glb', bytes: quad(), impostor: { grid: 2, tile: 8 } }], { codecs: { inflate: codec } })],
    ['buildPack with a PNG density sheet', (codec) => buildPack([{
      file: 'x.glb', bytes: quadWith(pngWith(new Uint8Array(0))), volumes: [{ name: 'fog', file: 'fog.png', bytes: png4(FLOOD), width: 4, height: 4, depth: 1 }],
    }], { codecs: { inflate: codec } })],
    ['readKtx2 with a zlib level', (codec) => readKtx2(ktx2With(FLOOD, 3), 'bomb.ktx2', { inflate: codec })],
  ];
  for (const [what, pack] of cases) {
    test(`${what} lets ${label} produce no more than the header gives`, () => {
      const codec = recording(base);
      const ms = timed(() => pack(codec.inflate));
      assert.ok(codec.largest() <= OUTPUT_BOUND, `inflated ${codec.largest()} bytes`);
      assert.ok(ms < CPU_BOUND_MS, `took ${ms.toFixed(0)} ms of CPU time`);
    });
  }
}

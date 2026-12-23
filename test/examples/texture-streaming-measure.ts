// Runs the comparison of examples/texture-streaming-experiment in Chrome and prints one line a run.
//
//   node tools/build.ts && node test/examples/texture-streaming-measure.ts --data <dir> [--set checks|times|diff]
//     [--backend webgpu|webgl2] [--runs 3] [--only <part of a name>] [--out <file.jsonl>]
//
// <dir> comes from texture-streaming-generate.ts. CHROME, CHROME_BIN, CHROME_HEADLESS and CHROME_FLAGS as for
// tools/shot.ts. `checks` is pass/fail (cancellation, eviction, faults, the final picture); `times` needs the graphics
// card to itself; `diff` records the picture difference over time.

import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { decodePackHeader, tocEndOf } from '../../src/asset/pack-codec.ts';
import { parsePackToc } from '../../src/asset/pack-format.ts';
import { startDataServer } from './texture-streaming-server.ts';

const { values } = parseArgs({
  options: {
    data: { type: 'string' }, set: { type: 'string', default: 'checks' }, backend: { type: 'string', default: 'webgpu' },
    runs: { type: 'string', default: '3' }, out: { type: 'string' }, only: { type: 'string' },
  },
});
if (values.data === undefined) throw new Error('--data <dir> is required');
const data = values.data;

/** ?corrupt and ?missing over the largest level of two textures. */
function faults(): string {
  const bytes = readFileSync(join(data, 'corridor.bin'));
  const header = decodePackHeader(bytes);
  const end = tocEndOf(header);
  const toc = parsePackToc(bytes.subarray(header.tocOffset, end), end);
  const [a, b] = [3, 6].map((i) => {
    const v = toc.textures[i].variants![0];
    return toc.sections[v.section].offset + v.levels[0].offset;
  });
  return `corrupt=${a + 100}&missing=${b}-${b + 1000}&faults=2`;
}

const slow = await startDataServer(data, 0, 100, 30);
const fast = await startDataServer(data, 0, 0, 0);

function shot(params: string, port: number): Promise<{ figures: Record<string, unknown>; error: string | null }> {
  const all = `data=http://127.0.0.1:${port}&backend=${values.backend}&${params}`;
  const child = spawn(process.execPath, [
    'tools/shot.ts', '--page', 'examples/texture-streaming-experiment/index.html', '--mode', 'plain', '--url-params', all,
    '--frames', '2', '--timeout', '90',
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  return new Promise((done) => child.on('close', (code) => {
    let report: { stats?: unknown; error?: string; errors?: unknown } = {};
    try { report = JSON.parse(out); } catch { /* reported below */ }
    const stats = typeof report.stats === 'string' ? JSON.parse(report.stats) : report.stats;
    done({
      figures: (stats as { figures?: Record<string, unknown> } | undefined)?.figures ?? {},
      error: code === 0 ? null : `exit ${code}: ${report.error ?? JSON.stringify(report.errors ?? out.slice(0, 800))}`,
    });
  }));
}

type Run = readonly [name: string, params: string, port: number];
const sets: Record<string, Run[]> = {
  checks: [
    ['full', 'mode=full', fast.port], ['stream', 'mode=stream', fast.port],
    ['images-full', 'mode=images-full', fast.port], ['images-stream', 'mode=images-stream', fast.port],
    ['evict', 'mode=stream&scenario=evict&cap=24', fast.port],
    ['cancel', 'mode=stream&scenario=cancel', slow.port], ['cancel-images', 'mode=images-stream&scenario=cancel', slow.port],
    ['fault', `mode=stream&scenario=fault&${faults()}`, fast.port],
  ],
  times: [[slow.port, 'slow'], [fast.port, 'fast']].flatMap(([port, link]): Run[] => [
    [`${link}-full-plain`, 'mode=full&editable=0', port as number],
    [`${link}-full-plain-again`, 'mode=full&editable=0', port as number],
    [`${link}-full-editable`, 'mode=full', port as number],
    [`${link}-full-raw`, 'mode=full&editable=0&pack=corridor', port as number],
    [`${link}-stream`, 'mode=stream', port as number],
    [`${link}-stream-budget2`, 'mode=stream&budget=2', port as number],
    [`${link}-stream-screen`, 'mode=stream&want=screen', port as number],
    [`${link}-images-full`, 'mode=images-full&editable=0', port as number],
    [`${link}-images-stream`, 'mode=images-stream', port as number],
  ]),
  diff: [
    ['diff-full', 'mode=full&editable=0&capture=1', slow.port], ['diff-stream', 'mode=stream&capture=1', slow.port],
  ],
};

const only = sets[values.set]?.filter((r) => values.only === undefined || r[0].includes(values.only));
if (only === undefined) throw new Error(`--set is one of ${Object.keys(sets).join(', ')}`);
let failed = 0;
// Runs alternate through the list, so that drift of the machine falls on every arm.
for (let n = 0; n < (values.set === 'times' ? Number(values.runs) : 1); n++) {
  for (const [name, params, port] of only) {
    const result = await shot(params, port);
    if (result.error !== null) failed++;
    const line = JSON.stringify({ name, run: n, ...result.figures, error: result.error });
    console.log(line);
    if (values.out !== undefined) appendFileSync(values.out, `${line}\n`);
  }
}
slow.close();
fast.close();
process.exitCode = failed > 0 ? 1 : 0;

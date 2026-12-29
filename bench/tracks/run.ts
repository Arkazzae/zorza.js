// Runs the measuring tracks in Chrome (CHROME, CHROME_FLAGS, CHROME_HEADLESS as for tools/shot.ts) and prints one
// JSON report per track.
//
//   node bench/tracks/run.ts [--track city100k,interior | all] [--mode check|capture|timed|replay|occlusion]
//     [--backend webgpu|webgl2] [--size 1] [--width 1920 --height 1080] [--loops 3] [--occlusion 1|counters]
//     [--fault stale|limit] [--variant hooks|edits|mirror|cutoff|fade] [--control 1] [--burst 1] [--shadows 1] [--out .shots/tracks] [--timeout 600]
//     [--msaa 1|4] [--scale 2/3] [--upscaler 1] [--paced 1 [--short 1]]   (timed: settings.ts)
//     [--series all|native,flat,tree,visible,scaled,scaled-visible,upscaled,combined,repeat] (timed or replay)
//   node bench/tracks/run.ts --mode occlusion --msaa 1 --track all
//   node bench/tracks/run.ts --write-manifests
//
// --paced 1 holds each frame of a timed run until the card has finished all but the one before (tools/bench/pace.ts),
// so that nearly every WebGPU frame has a timing and a run lasts seconds. The report says `paced: true`.
// --short 1 uses at least 700 ms and three full passes for cards that downclock on sustained light workloads.
// Check the card's clock throughout each recording. Keep these runs separate from the default three-second runs.
//
// --mode capture also writes, per captured frame, raw little-endian arrays (rows top to bottom) with PNG previews and
// a capture.json naming their types and sizes.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PACE_SCRIPT } from '../../tools/bench/pace.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { build } from '../../tools/build.ts';
import { removeProfile, startChrome, stopChrome } from '../../tools/cdp.ts';
import { ADAPTER_PROBE, CHROME, CHROME_FLAGS, CHROME_HEADLESS, UNCAPPED_FLAGS } from '../../tools/chrome.ts';
import { startServer } from '../../tools/serve.ts';
import { createManifest, serializeManifest } from './manifest.ts';
import { TRACKS, type TrackName } from './scenes.ts';
import { recording, timedSettings } from './settings.ts';
import { trackCase, trackSeries } from './series.ts';

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = resolve(HERE, '../..');

const TYPES = { final: ['rgba8', 4], preResolve: ['rgba32float', 16], engineDepth: ['r32float', 4], depth: ['r32float', 4], id: ['r32uint', 4] } as const;

function preview(channel: keyof typeof TYPES, raw: Buffer, width: number, height: number): Buffer {
  const n = width * height, rgb = new Uint8Array(n * 3);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const srgb = (v: number): number => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      let v: number;
      if (channel === 'final') v = raw[i * 4 + k];
      else if (channel === 'preResolve') v = srgb(Math.min(Math.max(view.getFloat32(i * 16 + k * 4, true), 0), 1));
      else if (channel === 'id') {
        const id = view.getUint32(i * 4, true);
        v = id === 0 ? 0 : (Math.imul(id, 0x9e3779b1) >>> (8 * k)) & 255;
      } else {
        // Near is bright, on a logarithmic scale up to 1 km; nothing is black.
        const d = view.getFloat32(i * 4, true);
        v = d > 0 ? Math.round(255 * Math.max(0.05, 1 - Math.log(1 + d) / Math.log(1001))) : 0;
      }
      rgb[i * 3 + k] = v;
    }
  }
  return encodePng({ width, height, rgb });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      track: { type: 'string', default: 'all' }, mode: { type: 'string', default: 'check' }, backend: { type: 'string', default: 'webgpu' },
      size: { type: 'string', default: '1' }, width: { type: 'string' }, height: { type: 'string' }, loops: { type: 'string' },
      msaa: { type: 'string' }, scale: { type: 'string' }, upscaler: { type: 'string' }, paced: { type: 'string' }, series: { type: 'string' }, short: { type: 'string' },
      occlusion: { type: 'string' }, fault: { type: 'string' }, variant: { type: 'string' }, control: { type: 'string' }, burst: { type: 'string' }, shadows: { type: 'string' },
      out: { type: 'string', default: join(ROOT, '.shots', 'tracks') }, timeout: { type: 'string', default: '600' },
      'write-manifests': { type: 'boolean', default: false },
    },
  });
  if (values['write-manifests']) {
    await mkdir(join(HERE, 'manifests'), { recursive: true });
    for (const name of TRACKS) await writeFile(join(HERE, 'manifests', `${name}.json`), serializeManifest(createManifest(name)));
    return 0;
  }
  const names = values.track === 'all' ? [...TRACKS] : values.track.split(',') as TrackName[];
  for (const n of names) if (!TRACKS.includes(n)) throw new Error(`unknown track ${n}: ${TRACKS.join(', ')}`);
  if (!['check', 'capture', 'timed', 'replay', 'occlusion'].includes(values.mode)) throw new Error('--mode is check, capture, timed, replay or occlusion');
  timedSettings(values, values.mode, values.backend);
  const protocol = recording(values, values.mode, values.backend);
  for (const k of ['width', 'height', 'loops', 'burst', 'timeout'] as const) {
    if (values[k] !== undefined && !(Number.isSafeInteger(Number(values[k])) && Number(values[k]) > 0)) throw new Error(`--${k} needs a positive integer`);
  }
  if (!(Number(values.size) > 0 && Number(values.size) <= 1)) throw new Error('--size must be above 0 and at most 1');
  if (values.paced !== undefined && !['0', '1'].includes(values.paced)) throw new Error('--paced is 0 or 1');
  if (values.series !== undefined && (!['timed', 'replay'].includes(values.mode) || [values.msaa, values.scale, values.upscaler, values.occlusion, values.variant].some(v => v !== undefined))) {
    throw new Error('--series is for --mode timed or replay and sets MSAA, scale, upscaler, occlusion and variant');
  }
  const series = values.series === undefined ? [null] : trackSeries(values.series, values.backend);
  const paced = values.paced === '1';
  if (paced && values.mode !== 'timed') throw new Error('--paced is for --mode timed');

  const out = resolve(values.out), dist = join(out, 'dist');
  const built = await build({
    root: ROOT, outDir: dist,
    dirs: ['src', 'shaders', 'examples/shared', 'examples/lifecycle', 'bench/adapters', 'bench/quality', 'bench/shared', 'bench/tracks'],
  });
  // The adapters and shared scenes reach into suites this page never loads; only the page's own files matter.
  for (const warning of built.warnings) if (/^bench\/tracks\/(?!run)/.test(warning)) process.stderr.write(`tracks: ${warning}\n`);
  const server = await startServer({ root: dist, mode: 'plain', port: 0, ranges: 'all' });
  const profile = await mkdtemp(join(tmpdir(), 'zorza-tracks-'));
  const args = [
    ...(CHROME_HEADLESS ? ['--headless=new'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', ...CHROME_FLAGS,
    ...(values.mode === 'timed' ? UNCAPPED_FLAGS : []), 'about:blank',
  ];
  const chrome = await startChrome(() => spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] }), profile).catch(async error => {
    await server.close();
    await removeProfile(profile);
    throw error;
  });
  let failed = 0;
  try {
    const { cdp } = chrome;
    const browser = (await cdp.send('Browser.getVersion')).product as string;
    for (const name of names) for (const entry of series) {
      const query = new URLSearchParams({ track: name, mode: values.mode, backend: values.backend, size: values.size });
      if (protocol.short) { query.set('short', '1'); query.set('paced', '1'); }
      if (entry !== null) for (const [k, v] of Object.entries(trackCase(entry))) query.set(k, v);
      for (const k of ['width', 'height', 'loops', 'occlusion', 'fault', 'variant', 'control', 'burst', 'shadows', 'msaa', 'scale', 'upscaler'] as const) if (values[k]) query.set(k, values[k]);
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const session = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId as string;
      const evaluate = async (expression: string): Promise<any> => {
        const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session, 120_000);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      };
      const off = cdp.on(event => {
        if (event.sessionId !== session) return;
        if (event.method === 'Runtime.exceptionThrown') {
          process.stderr.write(`tracks: ${String(event.params?.exceptionDetails?.exception?.description ?? event.params?.exceptionDetails?.text)}\n`);
        } else if (event.method === 'Log.entryAdded' && event.params.entry.level === 'error') {
          process.stderr.write(`tracks: ${String(event.params.entry.text)} ${String(event.params.entry.url ?? '')}\n`);
        } else if (event.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(String(event.params?.type))) {
          process.stderr.write(`tracks: ${(event.params?.args as { value?: unknown; description?: string }[]).map(a => a.value ?? a.description).join(' ')}\n`);
        }
      });
      await cdp.send('Runtime.enable', {}, session);
      await cdp.send('Log.enable', {}, session);
      await cdp.send('Page.enable', {}, session);
      if (paced) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PACE_SCRIPT }, session);
      await cdp.send('Page.navigate', { url: server.pageUrl('bench/tracks/index.html', query.toString()) }, session);
      const started = Date.now();
      let reported = started;
      while (!(await evaluate('globalThis.__zorza?.ready === true'))) {
        if (Date.now() - reported > 15_000) {
          reported = Date.now();
          process.stderr.write(`tracks: ${name}: frame ${await evaluate('globalThis.__zorza?.frame')} after ${Math.round((reported - started) / 1000)} s\n`);
        }
        if (Date.now() - started > Number(values.timeout) * 1000) throw new Error(`${name}: timed out`);
        await new Promise(r => setTimeout(r, 500));
      }
      const state = await evaluate('({ error: __zorza.error, stats: __zorza.stats })') as { error: string | null; stats: Record<string, unknown> };
      const adapter: unknown = values.backend === 'webgpu' ? await evaluate(ADAPTER_PROBE) : null;
      if (state.error) failed++;
      console.log(JSON.stringify({ error: state.error, browser, adapter, ...(entry ? { case: entry } : {}),
        ...(values.mode === 'timed' ? { uncapped: true } : {}), ...(paced ? { paced: true } : {}), ...state.stats }));
      if (values.mode === 'capture' && !state.error) {
        const directory = join(out, name, values.backend);
        await mkdir(directory, { recursive: true });
        const index: unknown[] = [];
        const count = await evaluate('__captures.length') as number;
        for (let i = 0; i < count; i++) {
          const meta = await evaluate(`(({ frame, width, height }) => ({ frame, width, height }))(__captures[${i}])`) as { frame: number; width: number; height: number };
          const files: Record<string, { file: string; type: string }> = {};
          for (const [channel, [type]] of Object.entries(TYPES) as [keyof typeof TYPES, readonly [string, number]][]) {
            const base64 = await evaluate(`(async () => { const a = __captures[${i}].${channel}; if (a === null) return null;
              const url = await new Promise(done => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsDataURL(new Blob([a])); });
              return url.slice(url.indexOf(',') + 1); })()`) as string | null;
            if (base64 === null) continue;
            const raw = Buffer.from(base64, 'base64'), stem = `frame${String(meta.frame).padStart(3, '0')}.${channel}`;
            await writeFile(join(directory, `${stem}.${type}`), raw);
            await writeFile(join(directory, `${stem}.png`), preview(channel, raw, meta.width, meta.height));
            files[channel] = { file: `${stem}.${type}`, type };
          }
          index.push({ ...meta, files });
        }
        await writeFile(join(directory, 'capture.json'), JSON.stringify({ track: name, backend: values.backend, size: Number(values.size), frames: index }, null, 1));
      }
      off();
      await cdp.send('Target.closeTarget', { targetId });
    }
  } finally {
    await stopChrome(chrome.proc, profile, chrome.cdp);
    await removeProfile(profile);
    await server.close();
  }
  return failed ? 1 : 0;
}

process.exitCode = await main();

// Consecutive heap windows in one page (plan-0.8.0 section 11, "Heap windows"): for each scene and backend it opens the
// render benchmark page of a built checkout (tools/bench.ts --build-only), runs five windows of 900 capped frames one
// after the other and reads the JS heap plus ArrayBuffer backing stores after a forced collection before the first
// window and after each window. Each case runs in three fresh browsers (identical repeats). With --snapshots the
// launch also writes heap snapshots after the first and the last window and records which classes grew and what
// retains the new objects. The driver is this checkout's; the page, engine and adapters are the built checkout's.
//
//   node tools/bench/heap-windows.ts run --root <checkout> --out <dir> [--scenes a,b] [--engines zorza,zorza-webgl2]
//        [--launches 3] [--windows 5] [--frames 900] [--snapshots] [--webgl-profile h3]
//   node tools/bench/heap-windows.ts judge --out <dir>
//
// Judging (judgeCase): window growth is the retained size after window k less that after window k - 1. The first
// window carries warm-up, so the plan's rule takes the growth from the end of window 1 to the end of window 5
// (windows 2 to 5). A case passes on two conditions: the smallest growth of the repeats is not above zero, and the
// median growth is no larger than the largest single step of windows 3 to 5 in any repeat, in absolute value. A steady
// leak adds up over four windows and fails the second; noise that goes up and down passes both. Any other complete
// case is "look", not a failure: it runs again with --snapshots, and the record names what retains the memory. Only a
// leak named in engine code fails (plan-0.8.0 section 11). A case whose every repeat grew in each of windows 2 to 5 is
// marked as growing.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, hostname, loadavg, release, tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectToChrome, stopChrome, type Cdp } from '../cdp.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../chrome.ts';
import { chromeFlagsFor, isGlEngine, WEBGL_RENDERER_PROBE, zorzaBackendParams } from './engines.ts';
import { resolveWebGlFlags } from './webgl-angle.ts';

export const DEFAULT_SCENES = ['static10k', 'instances100k', 'skinned200', 'lights500', 'static10k:merge=0'];
export const DEFAULT_ENGINES = ['zorza', 'zorza-webgl2'];

export interface Usage { used: number; backing: number }
export interface Window { frames: number; afterGc: Usage; endNoGc: Usage; ms: number; health: unknown }
export interface Launch {
  engine: string; scene: string; launch: number; ok: boolean; error?: string; startedAt: string;
  chrome?: string; flags?: string[]; glRenderer?: string | null; adapter?: unknown; loadBefore: number[]; loadAfter?: number[];
  start?: Usage; windows: Window[]; snapshots?: SnapshotDiff | null;
}

const total = (u: Usage): number => u.used + u.backing;

/** Retained size after each window, less that after the one before (the first against the start). */
export function windowSteps(l: Pick<Launch, 'start' | 'windows'>): number[] {
  const sizes = [total(l.start!), ...l.windows.map(w => total(w.afterGc))];
  return sizes.slice(1).map((s, i) => s - sizes[i]);
}

export interface CaseVerdict {
  engine: string; scene: string; launches: number;
  growth: number[]; smallest: number; median: number; largestLateStep: number; steps: number[][];
  verdict: 'pass' | 'look' | 'incomplete'; growing: boolean;
}

/** The rule for one scene and engine (see the header). */
export function judgeCase(launches: readonly Launch[], windows = 5, repeats = 3): CaseVerdict {
  const ok = launches.filter(l => l.ok && l.start && l.windows.length === windows);
  const steps = ok.map(windowSteps);
  // Growth from the end of window 1 to the end of the last window: steps 2 … n.
  const growth = steps.map(s => s.slice(1).reduce((a, b) => a + b, 0));
  const smallest = growth.length ? Math.min(...growth) : NaN;
  const sorted = [...growth].sort((a, b) => a - b);
  const median = !sorted.length ? NaN : sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const largestLateStep = steps.length ? Math.max(...steps.map(s => Math.max(...s.slice(2).map(Math.abs)))) : NaN;
  const complete = ok.length >= repeats && new Set(ok.map(l => l.launch)).size === ok.length
    && ok.every(l => l.windows.every(w => w.frames === ok[0].windows[0].frames));
  return {
    engine: launches[0]?.engine ?? '', scene: launches[0]?.scene ?? '', launches: ok.length, growth, smallest, median, largestLateStep, steps,
    verdict: !complete ? 'incomplete' : smallest <= 0 && median <= largestLateStep ? 'pass' : 'look',
    growing: complete && steps.every(s => s.slice(1).every(d => d > 0)),
  };
}

// ---------------------------------------------------------------------------
// Heap snapshots: classes that grew between two snapshots, and what retains the new objects

export interface SnapshotDiff {
  first: string; last: string;
  grew: { type: string; name: string; countDelta: number; bytesDelta: number }[];
  retainers: { name: string; newObjects: number; newBytes: number; by: { retainer: string; edge: string; count: number }[] }[];
}

interface Snapshot { snapshot: { meta: { node_fields: string[]; node_types: [string[]]; edge_fields: string[]; edge_types: [string[]] } };
  nodes: number[]; edges: number[]; strings: string[] }

/** Classes by (type, name) with counts and self sizes, and the node ids of the snapshot. */
export function classify(s: Snapshot) {
  const nf = s.snapshot.meta.node_fields, width = nf.length;
  const [iType, iName, iId, iSize] = ['type', 'name', 'id', 'self_size'].map(f => nf.indexOf(f));
  const types = s.snapshot.meta.node_types[0];
  const classes = new Map<string, { type: string; name: string; count: number; bytes: number }>();
  for (let i = 0; i < s.nodes.length; i += width) {
    const type = types[s.nodes[i + iType]], name = s.strings[s.nodes[i + iName]];
    const key = `${type}\u0000${name}`;
    const c = classes.get(key) ?? { type, name, count: 0, bytes: 0 };
    c.count++; c.bytes += s.nodes[i + iSize];
    classes.set(key, c);
  }
  return { classes, ids: (i: number) => s.nodes[i * width + iId], width };
}

export function diffSnapshots(first: Snapshot, last: Snapshot, names: { first: string; last: string }, top = 15): SnapshotDiff {
  const a = classify(first), b = classify(last);
  const grew = [...b.classes].map(([key, c]) => {
    const before = a.classes.get(key);
    return { type: c.type, name: c.name, countDelta: c.count - (before?.count ?? 0), bytesDelta: c.bytes - (before?.bytes ?? 0) };
  }).filter(c => c.bytesDelta > 0 || c.countDelta > 0).sort((x, y) => y.bytesDelta - x.bytesDelta).slice(0, top);
  // New objects of the classes that grew most, and the retaining edges that point at them in the last snapshot.
  const oldIds = new Set<number>();
  for (let i = 0; i < first.nodes.length / a.width; i++) oldIds.add(a.ids(i));
  const nf = last.snapshot.meta.node_fields, width = nf.length;
  const [iType, iName, iSize, iEdges] = ['type', 'name', 'self_size', 'edge_count'].map(f => nf.indexOf(f));
  const ef = last.snapshot.meta.edge_fields, ew = ef.length;
  const [eType, eName, eTo] = ['type', 'name_or_index', 'to_node'].map(f => ef.indexOf(f));
  const nodeTypes = last.snapshot.meta.node_types[0], edgeTypes = last.snapshot.meta.edge_types[0];
  const wanted = new Set(grew.slice(0, 5).map(g => `${g.type}\u0000${g.name}`));
  const label = (n: number) => `${nodeTypes[last.nodes[n + iType]]}:${last.strings[last.nodes[n + iName]]}`;
  const found = new Map<string, { newObjects: number; newBytes: number; by: Map<string, number> }>();
  const isNew = new Uint8Array(last.nodes.length / width);
  for (let n = 0, k = 0; n < last.nodes.length; n += width, k++) {
    const key = `${nodeTypes[last.nodes[n + iType]]}\u0000${last.strings[last.nodes[n + iName]]}`;
    if (!wanted.has(key) || oldIds.has(b.ids(k))) continue;
    isNew[k] = 1;
    const f = found.get(key) ?? { newObjects: 0, newBytes: 0, by: new Map() };
    f.newObjects++; f.newBytes += last.nodes[n + iSize];
    found.set(key, f);
  }
  for (let n = 0, e = 0; n < last.nodes.length; n += width) {
    for (let j = 0; j < last.nodes[n + iEdges]; j++, e += ew) {
      const to = last.edges[e + eTo];
      if (!isNew[to / width]) continue;
      const type = edgeTypes[last.edges[e + eType]];
      if (type === 'weak') continue;
      const edge = type === 'element' || type === 'hidden' ? `[${type}]` : String(last.strings[last.edges[e + eName]]);
      const target = `${nodeTypes[last.nodes[to + iType]]}\u0000${last.strings[last.nodes[to + iName]]}`;
      const by = found.get(target)!.by, retainer = `${label(n)} .${edge}`;
      by.set(retainer, (by.get(retainer) ?? 0) + 1);
    }
  }
  return {
    ...names, grew,
    retainers: [...found].map(([key, f]) => ({
      name: key.replace('\u0000', ':'), newObjects: f.newObjects, newBytes: f.newBytes,
      by: [...f.by].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, count]) => {
        const split = k.lastIndexOf(' .');
        return { retainer: k.slice(0, split), edge: k.slice(split + 2), count };
      }),
    })).sort((x, y) => y.newBytes - x.newBytes),
  };
}

// ---------------------------------------------------------------------------
// The browser side

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream', '.png': 'image/png', '.ktx2': 'image/ktx2' };

/** bench/.out of the checkout at /, its generated scene data at /data/, cross-origin isolated as tools/bench.ts serves them. */
async function serveBench(root: string) {
  const out = join(root, 'bench/.out'), data = join(root, 'bench/.data');
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const [base, rel] = path.startsWith('/data/') ? [data, path.slice(6)] : [out, path.slice(1)];
    const file = resolve(base, rel);
    const info = file.startsWith(base + sep) ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) { res.writeHead(path === '/favicon.ico' ? 204 : 404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': String(info.size), 'Cache-Control': 'no-store',
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', () => ok()));
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>(ok => { server.closeAllConnections(); server.close(() => ok()); }) };
}

/** The page URL of one row, as tools/bench.ts builds it (engine, backend parameter, scene and its parameters). */
export function pageQuery(engine: string, scene: string, width: number, height: number): string {
  const [base, ep = ''] = engine.split(':');
  const [name, sp = ''] = scene.split(':');
  const build = base === 'zorza-webgl2' ? 'zorza' : base;
  return [`engine=${build}`, zorzaBackendParams(base), `scene=${name}`, ep, sp, `w=${width}`, `h=${height}`].filter(Boolean).join('&');
}

async function launchCase(o: { root: string; port: number; engine: string; scene: string; launch: number; windows: number; frames: number;
  snapshots: string | null; webgl: readonly string[] | undefined }): Promise<Launch> {
  const width = 1920, height = 1080;
  const record: Launch = { engine: o.engine, scene: o.scene, launch: o.launch, ok: false, startedAt: new Date().toISOString(), loadBefore: loadavg(), windows: [] };
  const profile = await mkdtemp(join(tmpdir(), 'zorza-heap-'));
  const flags = [...(CHROME_HEADLESS ? ['--headless=new'] : []), `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--hide-scrollbars',
    '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ...chromeFlagsFor(o.engine, CHROME_FLAGS, o.webgl)];
  const proc = spawn(CHROME, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--password-store=basic',
    '--use-mock-keychain', ...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: Cdp | undefined;
  try {
    ({ cdp } = await connectToChrome(proc, profile));
    proc.once('exit', () => proc.stderr?.destroy());
    record.chrome = (await cdp.send('Browser.getVersion')).product as string;
    record.flags = flags;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const session = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId as string;
    const errors: string[] = [];
    const chunks: string[] = [];
    cdp.on(m => {
      if (m.sessionId !== session) return;
      if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 800));
      if (m.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(m.params.chunk);
    });
    const send = (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) => cdp!.send(method, params, session, timeoutMs);
    const evaluate = async <T>(expression: string, timeoutMs = 600_000): Promise<T> => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value as T;
    };
    await send('Page.enable'); await send('Runtime.enable'); await send('HeapProfiler.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${o.port}/bench/pages/index.html?${pageQuery(o.engine, o.scene, width, height)}` });
    const t0 = Date.now();
    for (;;) {
      const s = await evaluate<{ ready: boolean; error: string | null } | null>('globalThis.__bench ? { ready: __bench.ready, error: __bench.error } : null', 10_000).catch(() => null);
      if (s?.error) throw new Error(`page error: ${s.error}`);
      if (s?.ready) break;
      if (Date.now() - t0 > 180_000) throw new Error(`not ready after 180 s${errors.length ? `: ${errors.join(' | ')}` : ''}`);
      await sleep(200);
    }
    record.adapter = await evaluate('__bench.adapterInfo ? __bench.adapterInfo() : __bench.info').catch(() => null);
    if (o.engine.includes('webgl')) record.glRenderer = await evaluate<string | null>(WEBGL_RENDERER_PROBE);
    const usage = async (gc: boolean): Promise<Usage> => {
      if (gc) await send('HeapProfiler.collectGarbage');
      const h = await send('Runtime.getHeapUsage');
      return { used: h.usedSize, backing: h.backingStorageSize ?? 0 };
    };
    const snapshot = async (name: string): Promise<string> => {
      chunks.length = 0;
      await send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false }, 600_000);
      const file = join(o.snapshots!, name);
      await writeFile(file, chunks.join(''));
      chunks.length = 0;
      return file;
    };
    record.start = await usage(true);
    const names = { first: '', last: '' };
    for (let w = 1; w <= o.windows; w++) {
      const t = performance.now();
      await evaluate(`__bench.run(${o.frames}, { summary: true }).then(() => 0)`);
      const endNoGc = await usage(false), afterGc = await usage(true);
      const health = await evaluate<Record<string, unknown>>('__bench.health()');
      record.windows.push({ frames: o.frames, endNoGc, afterGc, ms: Math.round(performance.now() - t), health });
      if (health.deviceLost || health.contextLost || Number(health.gpuErrors) > 0) throw new Error(`GPU health after window ${w}: ${JSON.stringify(health)}`);
      if (errors.length) throw new Error(`page errors in window ${w}: ${errors.join(' | ')}`);
      // A snapshot collects garbage itself; the next window starts after it, as the others start after a collection.
      if (o.snapshots && w === 1) names.first = await snapshot(`${slug(o)}-w1.heapsnapshot`);
      if (o.snapshots && w === o.windows) names.last = await snapshot(`${slug(o)}-w${w}.heapsnapshot`);
    }
    if (o.snapshots) {
      const [a, b] = await Promise.all([names.first, names.last].map(async f => JSON.parse(await readFile(f, 'utf8')) as Snapshot));
      record.snapshots = diffSnapshots(a, b, names);
    }
    record.ok = true;
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
  } finally {
    record.loadAfter = loadavg();
    await stopChrome(proc, profile, cdp);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
  return record;
}

const slug = (o: { engine: string; scene: string; launch: number }) => `${o.engine}-${o.scene}-${o.launch}`.replace(/[^A-Za-z0-9.-]/g, '_');

/** One JSON line per launch; a resumed run starts only the launches it lacks, in the same order. */
export async function readLaunches(out: string): Promise<Launch[]> {
  const file = join(out, 'launches.jsonl');
  return existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l) as Launch) : [];
}

export function judgeAll(launches: readonly Launch[], windows = 5, repeats = 3): CaseVerdict[] {
  const keys = [...new Set(launches.map(l => `${l.engine}|${l.scene}`))];
  return keys.map(k => judgeCase(launches.filter(l => `${l.engine}|${l.scene}` === k), windows, repeats));
}

export function markdown(verdicts: readonly CaseVerdict[]): string {
  const kb = (n: number) => (Number.isFinite(n) ? (n / 1000).toFixed(1) : '–');
  return ['| Engine | Scene | Launches | Growth, windows 2–5 (kB) | Median (kB) | Largest step, windows 3–5 (kB) | Verdict | Grows every window |',
    '|---|---|---:|---|---:|---:|---|---|',
    ...verdicts.map(v => `| ${v.engine} | ${v.scene} | ${v.launches} | ${v.growth.map(kb).join(', ')} | ${kb(v.median)} | ${kb(v.largestLateStep)} | ${v.verdict === 'look' ? 'look: run again with --snapshots' : v.verdict} | ${v.growing ? 'yes' : 'no'} |`),
  ].join('\n') + '\n';
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({ args: rest, options: {
    root: { type: 'string' }, out: { type: 'string' }, scenes: { type: 'string' }, engines: { type: 'string' },
    launches: { type: 'string', default: '3' }, windows: { type: 'string', default: '5' }, frames: { type: 'string', default: '900' },
    snapshots: { type: 'boolean', default: false }, 'webgl-profile': { type: 'string', default: 'hardware' },
  } });
  if (!values.out) throw new Error('heap-windows: --out <dir> is required');
  const out = resolve(values.out), windows = Number(values.windows), repeats = Number(values.launches);
  await mkdir(out, { recursive: true });
  if (command === 'run') {
    if (!values.root) throw new Error('heap-windows run: --root <checkout with a built bench/.out> is required');
    const root = resolve(values.root);
    if (!existsSync(join(root, 'bench/.out/bench/pages/index.html'))) throw new Error(`no built bench page in ${root}/bench/.out (tools/bench.ts --build-only)`);
    const scenes = values.scenes ? values.scenes.split(',') : DEFAULT_SCENES, engines = values.engines ? values.engines.split(',') : DEFAULT_ENGINES;
    const frames = Number(values.frames);
    const config = { root, scenes, engines, launches: repeats, windows, frames, snapshots: values.snapshots, webglProfile: values['webgl-profile'] };
    // A WebGL row keeps the given ANGLE flags while they make a WebGL 2 context (tools/bench/webgl-angle.ts); h3 never falls back.
    const webgl = engines.some(isGlEngine) ? (await resolveWebGlFlags(CHROME_FLAGS, values['webgl-profile'] !== 'h3')).flags : undefined;
    await writeFile(join(out, `config-${Date.now()}.json`), JSON.stringify({ ...config, host: hostname(), os: release(), cpu: cpus()[0]?.model, node: process.version,
      chromeFlags: CHROME_FLAGS, webglFlags: webgl ?? null }, null, 2));
    const done = await readLaunches(out);
    for (const l of done) {
      if (!l.ok || !scenes.includes(l.scene) || !engines.includes(l.engine)) continue;
      if (l.windows.length !== windows || l.windows.some(w => w.frames !== frames) || !!l.snapshots !== values.snapshots) {
        throw new Error('Heap window settings differ from saved launches. Use a separate --out directory.');
      }
    }
    const server = await serveBench(root);
    const snapshots = values.snapshots ? join(out, 'snapshots') : null;
    if (snapshots) await mkdir(snapshots, { recursive: true });
    try {
      // Repeats go round the cases, so the three launches of a case are spread over the run.
      for (let launch = 1; launch <= repeats; launch++) for (const scene of scenes) for (const engine of engines) {
        if (done.some(l => l.engine === engine && l.scene === scene && l.launch === launch && l.ok)) continue;
        const record = await launchCase({ root, port: server.port, engine, scene, launch, windows, frames, snapshots,
          webgl });
        await writeFile(join(out, 'launches.jsonl'), JSON.stringify(record) + '\n', { flag: 'a' });
        const steps = record.ok ? windowSteps(record).map(s => Math.round(s / 1000)) : [];
        console.log(`${engine} ${scene} #${launch}: ${record.ok ? `steps ${steps.join(', ')} kB` : `FAILED ${record.error}`}`);
      }
    } finally { await server.close(); }
  } else if (command !== 'judge') {
    throw new Error('usage: node tools/bench/heap-windows.ts run|judge --out <dir> …');
  }
  const verdicts = judgeAll(await readLaunches(out), windows, repeats);
  await writeFile(join(out, 'verdicts.json'), JSON.stringify(verdicts, null, 2) + '\n');
  await writeFile(join(out, 'verdicts.md'), markdown(verdicts));
  process.stdout.write(markdown(verdicts));
}

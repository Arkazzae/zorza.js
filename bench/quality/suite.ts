// Quality suite driver (Node only), called by tools/bench.ts --suite quality.
//
// For every model of models.ts (fetched by bench/fetch-models.sh):
//  1. scene: camera, lights and animation time from the GLB itself (fit.ts);
//  2. pack: tools/pack.ts on the GLB, as a user runs it; its warnings and, when
//     it refuses the file, its error are part of the result;
//  3. pictures: one Chrome launch per engine (Zorza on the pack, three.js and
//     Babylon.js on the GLB) under that scene. Every launch proves it rendered:
//     no lost device, no page error, a lit frame, and the same picture when the
//     moment is drawn and photographed again; a failed launch is retried;
//  4. comparison: full-resolution metrics and a difference image per pair
//     (metrics.ts), only between launches that gave a picture.
// Then the tolerance from the references' own differences on the calibration
// models, a verdict per model (verdict.ts), and the report (report.ts):
// bench/results/<name>-quality.json and .md, pictures in bench/.shots/<name>-quality/.
//
// Nothing is timed, so machine load only makes a run slower.

import { spawnSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ASSETS_COMMIT, ASSETS_REPO, MODELS, type ModelSpec } from './models.ts';
import { DEFAULT_TIME, DEFAULT_VIEW, fitScene, readGlb, type SceneSpec } from './fit.ts';
import { comparePictures, differenceImage, pictureStats, type Picture } from './metrics.ts';
import { deriveTolerance, distanceOf, judge, summarise, type Tolerance } from './verdict.ts';
import { formatReport, pairKey, type EngineOutcome, type Licence, type ModelResult, type QualityResult } from './report.ts';

/** Zorza, then the two references. */
export const QUALITY_ENGINES = ['zorza', 'three-webgpu', 'babylon-webgpu'];

/** Fewer lit pixels than this share of the frame is a blank frame (the camera is fitted to the model, so a drawn one covers far more). */
const MIN_LIT = 0.002;
/** A moment drawn twice must give the same picture: no channel of any pixel further apart than this. */
const SAME_MAX = 2;
/** Pictures taken before a launch is given up as unstable (a texture still uploading settles within one). */
const CAPTURES = 4;

interface PageHandle {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  evaluate<T = any>(expr: string, timeoutMs?: number): Promise<T>;
  errors: string[];
}

export interface QualityHelpers {
  startServer(): Promise<{ port: number; close(): Promise<void> }>;
  launchChrome(w: number, h: number, uncapped: boolean): Promise<any>;
  closeChrome(b: any): Promise<void>;
  openPage(b: any, url: string, w: number, h: number): Promise<PageHandle>;
  decodePng(png: Buffer): Picture;
  encodePng(image: Picture): Buffer;
  vendorVersions(): Promise<Record<string, string>>;
  /** Expression that resolves to the page's WebGPU adapter (tools/chrome.ts). */
  adapterProbe: string;
}

export interface QualityOptions {
  name: string;
  /** Model names to run; default all of models.ts. */
  models?: string[];
  width: number;
  height: number;
  /** Launches after a failed one (default 2). */
  retries: number;
  /** Take the tolerance from this earlier run's report instead of this run's calibration models. */
  toleranceFrom?: string;
  /** Shell command every browser launch waits for (until it exits 0): for a GPU shared with other work. */
  launchWhen?: string;
  /** Hash of the tree being measured (src/, shaders/, tools/pack/), from the caller that built it. */
  engineHash: string;
  engineRoot: string;
  benchDir: string;
  helpers: QualityHelpers;
}

class InvalidRun extends Error {
  kind: string;
  constructor(kind: string, message: string) { super(message); this.kind = kind; }
}

function failureKind(message: string): string {
  if (/DevTools connection closed|Target closed|cannot connect|did not start/.test(message)) return 'browser-crash';
  if (/timed out|not ready after/.test(message)) return 'timeout';
  return 'error';
}

/** Warnings and the error of one tools/pack.ts run, from what it printed. */
export function parsePackOutput(status: number | null, stdout: string, stderr: string): { ok: boolean; error?: string; warnings: string[] } {
  const lines = `${stderr}\n${stdout}`.split('\n').map((l) => l.trim()).filter(Boolean);
  const warnings = lines.filter((l) => l.startsWith('warning: ')).map((l) => l.slice(9));
  if (status === 0) return { ok: true, warnings };
  // tools/pack.ts reports every failure it catches as one "error:" line; anything else is a crash, whose last lines stand in.
  const error = lines.find((l) => l.startsWith('error: '))?.slice(7) ?? lines.filter((l) => !l.startsWith('warning: ')).slice(-3).join(' ');
  return { ok: false, error: error || `exit status ${status}`, warnings };
}

export async function runQualitySuite(o: QualityOptions): Promise<QualityResult> {
  const h = o.helpers;
  const { width, height } = o;
  const modelsDir = join(o.benchDir, '.models');
  const packDir = join(o.benchDir, '.data', 'quality');
  const shotsDir = join(o.benchDir, '.shots', `${o.name}-quality`);
  const rawDir = join(o.benchDir, 'results', 'raw', `${o.name}-quality`);
  const rel = (p: string): string => relative(o.engineRoot, p).split('\\').join('/');

  const wanted = o.models ?? MODELS.map((m) => m.name);
  const unknown = wanted.filter((n) => !MODELS.some((m) => m.name === n));
  if (unknown.length) throw new Error(`quality: no model ${unknown.join(', ')} in bench/quality/models.ts`);
  const list = MODELS.filter((m) => wanted.includes(m.name));
  const fetched = (await readFile(join(modelsDir, 'commit.txt'), 'utf8').catch(() => '')).trim();
  if (fetched !== ASSETS_COMMIT) throw new Error(`quality: bench/.models ${fetched ? `holds commit ${fetched}, not ${ASSETS_COMMIT}` : 'is missing'}: run sh bench/fetch-models.sh`);
  for (const m of list) {
    if (!(await stat(join(modelsDir, m.name, `${m.name}.glb`)).catch(() => null))) throw new Error(`quality: bench/.models/${m.name}/${m.name}.glb is missing: run sh bench/fetch-models.sh`);
  }
  await mkdir(packDir, { recursive: true });
  await mkdir(rawDir, { recursive: true });
  console.log(`quality: ${list.length} model(s) × ${QUALITY_ENGINES.join(', ')} at ${width}x${height}`);

  let waited = false;
  const gate = async (): Promise<void> => {
    if (!o.launchWhen) return;
    for (let t = 0; spawnSync('sh', ['-c', o.launchWhen], { stdio: 'ignore' }).status !== 0; t++) {
      if (t % 12 === 0) console.log(`quality:   waiting to launch (${o.launchWhen})`);
      waited = true;
      await sleep(5000);
    }
  };

  const server = await h.startServer();
  const seen: { chrome: string; flags: string[]; gpu: QualityResult['meta']['machine']['gpu'] } = { chrome: '?', flags: [], gpu: null };
  const pageUrl = (engine: string): string => `http://127.0.0.1:${server.port}/bench/pages/quality.html?engine=${engine}&w=${width}&h=${height}`;

  /** One launch: the model in one engine, photographed until two pictures in a row are the same. */
  const launch = async (engine: string, file: string, scene: SceneSpec, shotFile: string): Promise<EngineOutcome> => {
    await gate();
    const b = await h.launchChrome(width, height, false);
    try {
      seen.chrome = b.version; seen.flags = b.flags;
      const p = await h.openPage(b, pageUrl(engine), width, height);
      for (const t0 = Date.now(); ;) {
        const s = await p.evaluate<{ ready: boolean; error: string | null } | null>('globalThis.__quality ? { ready: __quality.ready, error: __quality.error } : null', 10000).catch(() => null);
        if (s?.error) throw new InvalidRun('page-error', `page error: ${s.error.split('\n')[0]}`);
        if (s?.ready) break;
        if (Date.now() - t0 > 120000) throw new Error('not ready after 120 s');
        await sleep(100);
      }
      const state = await p.evaluate<{ canvas: { width: number; height: number }; version: string }>('({ canvas: __quality.canvas, version: __quality.version })');
      if (state.canvas.width !== width || state.canvas.height !== height) throw new Error(`canvas is ${state.canvas.width}x${state.canvas.height}, not ${width}x${height}`);
      seen.gpu ??= await p.evaluate(h.adapterProbe, 30000).catch(() => null);
      const check = async (where: string): Promise<void> => {
        const health = await p.evaluate<{ deviceLost: string | null }>('__quality.health()', 30000);
        if (health.deviceLost) throw new InvalidRun('device-lost', `GPU device lost ${where}: ${health.deviceLost}`);
        if (p.errors.length) throw new InvalidRun('page-error', `page error ${where}: ${p.errors[0].split('\n')[0].slice(0, 400)}`);
      };
      await p.evaluate(`__quality.load(${JSON.stringify(file)}, ${JSON.stringify(scene)}).then(() => 0)`, 180000)
        .catch((e: Error) => { throw new InvalidRun(failureKind(e.message) === 'error' ? 'page-error' : failureKind(e.message), `load failed: ${e.message.split('\n')[0].slice(0, 400)}`); });
      await check('after loading');
      const time = scene.animation?.time ?? 0;
      let previous: Picture | null = null, png: Buffer | null = null, picture: Picture | null = null;
      for (let i = 0; i < CAPTURES && !picture; i++) {
        await p.evaluate(`__quality.renderAt(${time})`, 60000);
        const shot = await p.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: false });
        await check('while drawing');
        png = Buffer.from(shot.data, 'base64');
        const current = h.decodePng(png);
        if (previous && comparePictures(previous, current).max <= SAME_MAX) picture = current;
        previous = current;
      }
      if (!picture || !png) throw new InvalidRun('unstable', `the same moment drawn ${CAPTURES} times never gave the same picture twice in a row`);
      const stats = pictureStats(picture);
      if (stats.litFraction < MIN_LIT) throw new InvalidRun('blank', `blank frame: ${(stats.litFraction * 100).toFixed(2)} % of pixels lit`);
      const info = await p.evaluate<{ warnings: string[]; notes: string[] } & Record<string, unknown>>('__quality.info()');
      await mkdir(join(shotFile, '..'), { recursive: true });
      await writeFile(shotFile, png);
      const { warnings, notes, ...rest } = info;
      return { ok: true, shot: rel(shotFile), meanLuma: stats.meanLuma, litFraction: stats.litFraction, version: state.version, warnings, notes, attempts: 1, info: rest };
    } finally {
      await h.closeChrome(b);
    }
  };

  /** A launch with the bench's retry rule: a failed one is retried, the same failure twice in a row is the engine's answer. */
  const cell = async (engine: string, file: string, scene: SceneSpec, shotFile: string): Promise<EngineOutcome> => {
    let last: { failure: string; error: string } | null = null;
    for (let attempt = 0; attempt <= o.retries; attempt++) {
      try {
        const r = await launch(engine, file, scene, shotFile);
        return { ...r, attempts: attempt + 1 };
      } catch (e) {
        const error = (e as Error).message.slice(0, 2000);
        const failure = e instanceof InvalidRun ? e.kind : failureKind(error);
        const repeated = last !== null && last.failure === failure && last.error.slice(0, 80) === error.slice(0, 80);
        last = { failure, error };
        const crash = failure === 'browser-crash' || failure === 'device-lost';
        const again = attempt < o.retries && (!repeated || crash);
        console.log(`quality:   ${engine}: launch failed (${failure}): ${error.split('\n')[0].slice(0, 200)}${again ? '; retrying' : ''}`);
        if (!again) return { ok: false, failure, error, warnings: [], notes: [], attempts: attempt + 1 };
        // Give a crashed GPU process time to go away before the next launch.
        if (crash) await sleep(3000);
      }
    }
    return { ok: false, failure: last?.failure ?? 'error', error: last?.error ?? '', warnings: [], notes: [], attempts: o.retries + 1 };
  };

  const [zorza, ...references] = QUALITY_ENGINES;
  const results: ModelResult[] = [];
  try {
    for (const [index, spec] of list.entries()) {
      const dir = join(modelsDir, spec.name), glb = join(dir, `${spec.name}.glb`);
      const metadata = JSON.parse(await readFile(join(dir, 'metadata.json'), 'utf8').catch(() => '{}'));
      const licences: Licence[] = (Array.isArray(metadata.legal) ? metadata.legal : []).map((l: any) => ({ spdx: String(l.spdx ?? l.license ?? '?'), artist: l.artist, owner: l.owner, what: l.what }));
      const result: ModelResult = {
        name: spec.name, feature: spec.feature, reason: spec.reason, calibration: spec.calibration === true, licences,
        pack: { ok: false, warnings: [] }, scene: null, engines: {}, comparisons: {},
        verdict: { overall: 'not judged', perReference: {}, note: '' },
      };
      results.push(result);
      try {
        const { bounds: _bounds, ...scene } = fitScene(readGlb(new Uint8Array(await readFile(glb))), width / height, spec.view ?? DEFAULT_VIEW, spec.animation ?? 0, spec.time ?? DEFAULT_TIME);
        result.scene = scene;
      } catch (e) {
        result.sceneError = (e as Error).message;
      }
      // The pack is made again in every run: the packer is under test as much as the renderer.
      const packFile = join(packDir, `${spec.name}.bin`);
      const packed = spawnSync(process.execPath, [join(o.engineRoot, 'tools', 'pack.ts'), glb, '--out', packFile], { encoding: 'utf8', maxBuffer: 1 << 26 });
      result.pack = parsePackOutput(packed.status, packed.stdout ?? '', packed.stderr ?? '');
      if (result.pack.ok) result.pack.bytes = (await stat(packFile)).size;
      const progress = `[${index + 1}/${list.length}] ${spec.name}`;
      console.log(`quality: ${progress}: ${result.pack.ok ? `packed, ${result.pack.warnings.length} warning(s)` : `NOT PACKED: ${result.pack.error}`}`);

      const pictures = new Map<string, Picture>();
      for (const engine of QUALITY_ENGINES) {
        let outcome: EngineOutcome;
        if (!result.scene) outcome = { ok: false, failure: 'no-scene', error: result.sceneError ?? '', warnings: [], notes: [], attempts: 0 };
        else if (engine === zorza && !result.pack.ok) outcome = { ok: false, failure: 'no-pack', error: 'the packer rejected the file', warnings: [], notes: [], attempts: 0 };
        else {
          const file = engine === zorza ? `/data/quality/${spec.name}.bin` : `/models/${spec.name}/${spec.name}.glb`;
          outcome = await cell(engine, file, result.scene, join(shotsDir, spec.name, `${engine}.png`));
        }
        result.engines[engine] = outcome;
        if (outcome.ok) {
          pictures.set(engine, h.decodePng(await readFile(join(o.engineRoot, outcome.shot as string))));
          console.log(`quality: ${progress} ${engine}: ${(outcome.litFraction! * 100).toFixed(1)} % lit${outcome.attempts > 1 ? ` (after ${outcome.attempts - 1} failed launch(es))` : ''}${outcome.warnings.length ? `, ${outcome.warnings.length} warning(s)` : ''}`);
        } else if (outcome.attempts > 0) console.log(`quality: ${progress} ${engine}: NO PICTURE (${outcome.failure})`);
      }
      const pairs: [string, string][] = [...references.map((r): [string, string] => [zorza, r]), [references[0], references[1]]];
      for (const [a, b] of pairs) {
        const pa = pictures.get(a), pb = pictures.get(b);
        if (!pa || !pb) continue;
        const image = join(shotsDir, spec.name, `diff-${a}-${b}.png`);
        await writeFile(image, h.encodePng(differenceImage(pa, pb)));
        result.comparisons[pairKey(a, b)] = { ...comparePictures(pa, pb), image: rel(image) };
      }
      await writeFile(join(rawDir, 'models.json'), JSON.stringify(results, null, 1));
    }
  } finally {
    await server.close();
  }

  // Tolerance: the references' own differences on the calibration models, or an earlier run's.
  let tolerance: Tolerance | null;
  if (o.toleranceFrom) {
    const earlier = JSON.parse(await readFile(join(o.benchDir, 'results', `${o.toleranceFrom}-quality.json`), 'utf8')) as QualityResult;
    if (!earlier.tolerance) throw new Error(`quality: run ${o.toleranceFrom} has no tolerance`);
    if (earlier.meta.size.width !== width || earlier.meta.size.height !== height) throw new Error(`quality: run ${o.toleranceFrom} was ${earlier.meta.size.width}x${earlier.meta.size.height}; its tolerance does not apply at ${width}x${height}`);
    tolerance = { ...earlier.tolerance, source: o.toleranceFrom };
  } else {
    const sample = results.filter((m) => m.calibration && m.comparisons[pairKey(references[0], references[1])])
      .map((m) => ({ model: m.name, ...distanceOf(m.comparisons[pairKey(references[0], references[1])]) }));
    tolerance = deriveTolerance(sample);
  }
  for (const m of results) {
    const against = Object.fromEntries(references.map((r) => [r, m.comparisons[pairKey(zorza, r)] ? distanceOf(m.comparisons[pairKey(zorza, r)]) : null]));
    const between = m.comparisons[pairKey(references[0], references[1])];
    const leftOut = m.pack.warnings.length + (m.engines[zorza]?.warnings.length ?? 0);
    m.verdict = judge({ packed: m.pack.ok, zorza: m.engines[zorza]?.ok === true, against, references: between ? distanceOf(between) : null, leftOut }, tolerance);
  }

  const versions = await h.vendorVersions();
  const result: QualityResult = {
    meta: {
      date: new Date().toISOString().replace(/[:]/g, '-').replace(/\..*$/, ''), name: o.name,
      machine: { cpu: cpus()[0]?.model ?? '?', cores: cpus().length, memory: totalmem(), platform: process.platform, node: process.version, gpu: seen.gpu },
      chrome: seen.chrome, chromeFlags: seen.flags, engineHash: o.engineHash,
      versions: Object.fromEntries(['three', '@babylonjs/core', '@babylonjs/loaders', 'esbuild'].filter((k) => versions[k]).map((k) => [k, versions[k]])),
      assets: { repo: ASSETS_REPO, commit: ASSETS_COMMIT }, size: { width, height }, engines: QUALITY_ENGINES, reportDir: rel(join(o.benchDir, 'results')),
    },
    tolerance,
    models: results,
    summary: summarise(results.map((m) => ({ name: m.name, feature: m.feature, overall: m.verdict.overall, qualified: m.verdict.qualified }))),
  };
  if (seen.gpu?.fallback) console.warn(`quality: the WebGPU adapter is a software one (${seen.gpu.description || seen.gpu.architecture}): the pictures come from the CPU rasteriser, not this machine's GPU`);
  const resultsDir = join(o.benchDir, 'results');
  await mkdir(resultsDir, { recursive: true });
  await writeFile(join(resultsDir, `${o.name}-quality.json`), JSON.stringify(result, null, 1));
  await writeFile(join(resultsDir, `${o.name}-quality.md`), formatReport(result));
  if (tolerance) console.log(`quality: tolerance mean ${tolerance.mean.toFixed(2)}, local ${tolerance.local.toFixed(2)} (${tolerance.source}, ${tolerance.sample.length} calibration models)`);
  else console.log('quality: no tolerance (too few calibration models); nothing was judged');
  for (const m of results) console.log(`quality: ${m.name.padEnd(32)} ${m.verdict.overall}${m.verdict.note ? ` (${m.verdict.note})` : ''}`);
  if (waited) console.log('quality: some launches waited for --launch-when');
  console.log(`quality: wrote ${rel(join(resultsDir, `${o.name}-quality.json`))} and .md; pictures in ${rel(shotsDir)}`);
  return result;
}

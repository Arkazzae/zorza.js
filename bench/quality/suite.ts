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
// A reference engine marked unsteady for a model (models.ts) is launched
// UNSTEADY_LAUNCHES times for it, and every pair of pictures is compared.
// Then the tolerance from the references' own differences on the calibration
// models, a verdict per model (verdict.ts judge, with judgeWhole's verdict
// beside it), the reference pictures that changed since the run given with
// --previous, and the report (report.ts) under bench/.runs/<name>/quality/, with pictures
// in shots/ and per-tile sums in raw/models.json.
//
// Nothing is timed, so machine load only makes a run slower.

import { readRunInput, runDirectory } from '../../tools/bench/paths.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ASSETS_COMMIT, ASSETS_REPO, FIXTURES, MODELS, UNSTEADY_LAUNCHES, fileOf, pictureExtensions, type ModelSpec } from './models.ts';
import { buildCoatGlassGlb } from '../gen/coat-glass-glb.ts';
import { makeEnvironmentSky } from '../gen/environment-sky.ts';
import { SKY_FILE } from '../shared/lighting.ts';
import { isolateLightingMaterials, withBenchmarkLighting } from './lighting.ts';
import { DEFAULT_TIME, DEFAULT_VIEW, fitScene, readGlb, type SceneSpec } from './fit.ts';
import { comparePictures, differenceImage, pictureStats, type Picture } from './metrics.ts';
import { deriveTolerance, distanceOf, judge, judgeWhole, summarise, type JudgeInput, type Measured, type Tolerance } from './verdict.ts';
import {
  formatReport, pairKey, pictureIds, type Comparison, type EngineOutcome, type Licence, type ModelResult, type PreviousRun, type QualityResult,
} from './report.ts';

/** Zorza, then the two references. */
export const QUALITY_ENGINES = ['zorza', 'three-webgpu', 'babylon-webgpu'];
/**
 * Engines the quality page can also draw, for a measurement with --references (not references of
 * the suite): three.js's WebGLRenderer, which mixes fog after tone mapping (bench/README.md, Fog).
 */
export const OTHER_QUALITY_ENGINES = ['three-webgl'];

/** The backends Zorza can be drawn with (--zorza-backend). The references always draw on WebGPU. */
export const ZORZA_BACKENDS = ['webgpu', 'webgl2'] as const;
export type ZorzaBackend = (typeof ZORZA_BACKENDS)[number];

/** --zorza-backend: WebGPU when it is not given; anything but webgpu or webgl2 is refused. */
export function zorzaBackend(value?: string): ZorzaBackend {
  if (value === undefined) return 'webgpu';
  const known: readonly string[] = ZORZA_BACKENDS;
  if (!known.includes(value)) throw new Error(`quality: --zorza-backend expects ${ZORZA_BACKENDS.join(' or ')}, not ${value}`);
  return value as ZorzaBackend;
}

/** The quality page for one engine; Zorza's names the backend it must start (bench/quality/adapters/zorza.ts). */
export function qualityPageUrl(port: number, engine: string, width: number, height: number, backend: ZorzaBackend): string {
  return `http://127.0.0.1:${port}/bench/pages/quality.html?engine=${engine}&w=${width}&h=${height}${engine === QUALITY_ENGINES[0] ? `&backend=${backend}` : ''}`;
}

/** Zorza and the two engines a run compares it with: the suite's references, or two the run names (--references). */
export function qualityEngines(references?: readonly string[]): string[] {
  const engines = [QUALITY_ENGINES[0], ...(references ?? QUALITY_ENGINES.slice(1))];
  const known = [...QUALITY_ENGINES.slice(1), ...OTHER_QUALITY_ENGINES];
  if (engines.length !== 3 || new Set(engines).size !== 3 || !engines.slice(1).every((e) => known.includes(e))) {
    throw new Error(`quality: --references must name two different engines of ${known.join(', ')}, not ${engines.slice(1).join(', ')}`);
  }
  return engines;
}

/** The SHA-256 of a picture's RGB bytes: equal pictures, equal hashes, whatever their PNG encoding. */
export const pictureHash = (p: Picture): string => createHash('sha256').update(p.rgb).digest('hex');

/** The versions --previous requires to be the same: a reference picture can only be expected to repeat under the same code. */
const REFERENCE_VERSIONS = ['three', '@babylonjs/core', '@babylonjs/loaders'];

/**
 * The reference pictures of `now` that differ from those of `then`: per model and reference, the
 * set of picture hashes each run had. Compared only when both runs drew the same models' commit,
 * with the same reference versions, at the same size; Zorza's pictures change with the engine and
 * are not compared. `hashesThen` gives an earlier run's hashes, read again from its pictures when
 * its record has none (runs made before hashes were recorded).
 */
export async function comparePrevious(now: QualityResult, then: QualityResult, hashesThen: (m: ModelResult, engine: string) => Promise<string[]>): Promise<PreviousRun> {
  const [, ...references] = now.meta.engines;
  const differences: string[] = [];
  if (then.meta.assets.commit !== now.meta.assets.commit) differences.push(`models' commit ${then.meta.assets.commit}, not ${now.meta.assets.commit}`);
  for (const k of REFERENCE_VERSIONS) if (then.meta.versions[k] !== now.meta.versions[k]) differences.push(`${k} ${then.meta.versions[k] ?? 'absent'}, not ${now.meta.versions[k] ?? 'absent'}`);
  if (then.meta.size.width !== now.meta.size.width || then.meta.size.height !== now.meta.size.height) differences.push(`size ${then.meta.size.width}x${then.meta.size.height}, not ${now.meta.size.width}x${now.meta.size.height}`);
  const also: string[] = [];
  if (then.meta.chrome !== now.meta.chrome) also.push(`browser ${then.meta.chrome}, not ${now.meta.chrome}`);
  const gpu = (r: QualityResult): string => r.meta.machine.gpu?.description || `${r.meta.machine.gpu?.vendor ?? '?'} ${r.meta.machine.gpu?.architecture ?? ''}`.trim();
  if (gpu(then) !== gpu(now)) also.push(`GPU adapter ${gpu(then)}, not ${gpu(now)}`);
  const out: PreviousRun = { run: then.meta.name, date: then.meta.date, comparable: differences.length === 0, differences, also, compared: 0, changed: [] };
  if (!out.comparable) return out;
  for (const m of now.models) {
    const earlier = then.models.find((e) => e.name === m.name);
    if (!earlier) continue;
    for (const r of references) {
      const o = m.engines[r];
      const after = o?.ok ? [o.hash, ...(o.more ?? []).map((x) => x.hash)].filter((h): h is string => typeof h === 'string') : [];
      const before = earlier.engines[r]?.ok ? await hashesThen(earlier, r) : [];
      if (!after.length || !before.length) continue;
      out.compared++;
      const a = [...new Set(after)].sort(), b = [...new Set(before)].sort();
      if (a.join() !== b.join()) out.changed.push({ model: m.name, engine: r, before: b, after: a });
    }
  }
  return out;
}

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
  /** Name the reference pictures that differ from this earlier run's (comparePrevious). */
  previous?: string;
  /**
   * The two engines Zorza is compared with, and with each other (default the suite's references,
   * QUALITY_ENGINES). For a measurement between other engines of the page (OTHER_QUALITY_ENGINES).
   */
  references?: string[];
  /** The backend Zorza is forced to (default webgpu): the run stops if the engine starts another. */
  zorzaBackend?: ZorzaBackend;
  /** Hash of the tree being measured (src/ with the packer's src/pack/, shaders/, tools/pack.ts, tools/pack/), from the caller that built it. */
  engineHash: string;
  engineRoot: string;
  benchDir: string;
  helpers: QualityHelpers;
}

/** Zorza started a backend other than the forced one: the run's pictures would be mislabelled, so it stops. */
class WrongBackend extends Error {}

class InvalidRun extends Error {
  kind: string;
  constructor(kind: string, message: string) { super(message); this.kind = kind; }
}

function failureKind(message: string): string {
  if (/DevTools connection closed|Target closed|cannot connect|did not start/.test(message)) return 'browser-crash';
  if (/timed out|not ready after/.test(message)) return 'timeout';
  return 'error';
}

/** The file of an engine's picture: `<engine>.png` for its first launch, `<engine>-<k>.png` for its k-th. */
const shotName = (engine: string, k: number): string => (k === 0 ? `${engine}.png` : `${engine}-${k + 1}.png`);
/** A picture id as part of a file name (report.ts pictureIds): no '#', which a link would read as a fragment. */
const fileId = (id: string): string => id.replace('#', '-');

/** Warnings and the error of one tools/pack.ts run, from what it printed. */
export function parsePackOutput(status: number | null, stdout: string, stderr: string): { ok: boolean; error?: string; warnings: string[] } {
  const lines = `${stderr}\n${stdout}`.split('\n').map((l) => l.trim()).filter(Boolean);
  const warnings = lines.filter((l) => l.startsWith('warning: ')).map((l) => l.slice(9));
  if (status === 0) return { ok: true, warnings };
  // tools/pack.ts reports every failure it catches as one "error:" line; anything else is a crash, whose last lines stand in.
  const error = lines.find((l) => l.startsWith('error: '))?.slice(7) ?? lines.filter((l) => !l.startsWith('warning: ')).slice(-3).join(' ');
  return { ok: false, error: error || `exit status ${status}`, warnings };
}

/** Use the first picture of each reference on each calibration model, across all chunks of one backend. */
export function qualityTolerance(results: readonly ModelResult[], engines: readonly string[]): Tolerance | null {
  const [, ...references] = engines;
  const sample = results.filter((m) => m.calibration && m.comparisons[pairKey(references[0], references[1])])
    .map((m) => ({ model: m.name, ...distanceOf(m.comparisons[pairKey(references[0], references[1])]) }));
  return deriveTolerance(sample);
}

/** Give both the live suite and a replay the same picture pairs, warnings and loader capabilities. */
export function qualityInput(m: ModelResult, engines: readonly string[]): JudgeInput {
  const [zorza, ...references] = engines;
  const leftOut = m.pack.warnings.length + (m.engines[zorza]?.warnings.length ?? 0);
  const packed = m.pack.ok, zorzaOk = m.engines[zorza]?.ok === true;
  const ids = (engine: string): string[] => pictureIds(engine, m.engines[engine]?.ok ? 1 + (m.engines[engine].more?.length ?? 0) : 0);
  /** The comparisons of every picture pair, or null when one is missing. */
  const every = (keys: string[]): Measured[] | null => {
    const list = keys.map((k) => m.comparisons[k]);
    return list.length > 0 && list.every((c): c is Comparison & Measured => c?.tiles !== undefined) ? list : null;
  };
  return {
    packed, zorza: zorzaOk, leftOut,
    against: Object.fromEntries(references.map((r) => [r, every(ids(r).map((b) => pairKey(zorza, b)))])),
    references: every(ids(references[0]).flatMap((a) => ids(references[1]).map((b) => pairKey(a, b)))),
    extensions: pictureExtensions(m.extensionsUsed),
    handles: Object.fromEntries(references.map((r) => {
      const list = m.engines[r]?.info?.extensions;
      return [r, Array.isArray(list) ? list.map(String) : null];
    })),
  };
}

export async function runQualitySuite(o: QualityOptions): Promise<QualityResult> {
  const h = o.helpers;
  const { width, height } = o;
  const modelsDir = join(o.benchDir, '.models');
  const packDir = join(o.benchDir, '.data', 'quality');
  const resultsDir = runDirectory(o.benchDir, o.name, 'quality');
  const shotsDir = join(resultsDir, 'shots');
  const rawDir = join(resultsDir, 'raw');
  const rel = (p: string): string => relative(o.engineRoot, p).split('\\').join('/');

  const wanted = o.models ?? MODELS.map((m) => m.name);
  const known = [...MODELS, ...FIXTURES];
  const unknown = wanted.filter((n) => !known.some((m) => m.name === n));
  if (unknown.length) throw new Error(`quality: no model ${unknown.join(', ')} in bench/quality/models.ts`);
  const list = known.filter((m) => wanted.includes(m.name));
  const fetched = (await readFile(join(modelsDir, 'commit.txt'), 'utf8').catch(() => '')).trim();
  if (fetched !== ASSETS_COMMIT) throw new Error(`quality: bench/.models ${fetched ? `holds commit ${fetched}, not ${ASSETS_COMMIT}` : 'is missing'}: run sh bench/fetch-models.sh`);
  for (const m of list) {
    if (m.generated) continue;
    const file = fileOf(m);
    if (!(await stat(join(modelsDir, file, `${file}.glb`)).catch(() => null))) throw new Error(`quality: bench/.models/${file}/${file}.glb is missing: run sh bench/fetch-models.sh`);
  }
  await mkdir(packDir, { recursive: true });
  if (list.some(m => m.lighting && m.lighting !== 'hemisphere')) await writeFile(join(packDir, SKY_FILE), makeEnvironmentSky());
  await mkdir(rawDir, { recursive: true });
  const engines = qualityEngines(o.references);
  console.log(`quality: ${list.length} model(s) × ${engines.join(', ')} at ${width}x${height}`);

  const server = await h.startServer();
  const seen: { chrome: string; flags: string[]; gpu: QualityResult['meta']['machine']['gpu'] } = { chrome: '?', flags: [], gpu: null };
  const backend = o.zorzaBackend ?? 'webgpu';
  const pageUrl = (engine: string): string => qualityPageUrl(server.port, engine, width, height, backend);

  /** One launch: the model in one engine, photographed until two pictures in a row are the same. */
  const launch = async (engine: string, file: string, scene: SceneSpec, shotFile: string): Promise<EngineOutcome> => {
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
      if (engine === QUALITY_ENGINES[0]) {
        const started = await p.evaluate<unknown>('__quality.info()?.backend');
        if (started !== backend) throw new WrongBackend(`quality: Zorza started ${String(started)}, not the forced ${backend}`);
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
      return { ok: true, shot: rel(shotFile), hash: pictureHash(picture), meanLuma: stats.meanLuma, litFraction: stats.litFraction, version: state.version, warnings, notes, attempts: 1, info: rest };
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
        if (e instanceof WrongBackend) throw e;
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

  const [zorza, ...references] = engines;
  const results: ModelResult[] = [];
  try {
    for (const [index, spec] of list.entries()) {
      const file = fileOf(spec), dir = join(modelsDir, file);
      const source = spec.generated ? join(packDir, `${spec.name}.glb`) : join(dir, `${file}.glb`);
      if (spec.generated === 'coat-glass') await writeFile(source, buildCoatGlassGlb());
      const glb = spec.lighting && spec.lighting !== 'mixed' ? join(packDir, `${spec.name}.glb`) : source;
      const metadata = JSON.parse(await readFile(join(dir, 'metadata.json'), 'utf8').catch(() => '{}'));
      const licences: Licence[] = (Array.isArray(metadata.legal) ? metadata.legal : []).map((l: any) => ({ spdx: String(l.spdx ?? l.license ?? '?'), artist: l.artist, owner: l.owner, what: l.what }));
      const result: ModelResult = {
        name: spec.name, feature: spec.feature, reason: spec.reason, calibration: spec.calibration === true, licences,
        pack: { ok: false, warnings: [] }, scene: null, engines: {}, comparisons: {},
        verdict: { overall: 'not judged', perReference: {}, note: '' },
      };
      if (spec.model) result.model = spec.model;
      if (spec.unsteady?.length) result.unsteady = spec.unsteady.map((u) => ({ ...u }));
      results.push(result);
      try {
        let bytes = new Uint8Array(await readFile(source));
        if (spec.lighting && spec.lighting !== 'mixed') {
          bytes = new Uint8Array(isolateLightingMaterials(bytes, spec.lighting));
          await writeFile(glb, bytes);
        }
        const doc = readGlb(bytes);
        result.extensionsUsed = Array.isArray(doc.json.extensionsUsed) ? doc.json.extensionsUsed.map(String) : [];
        const { bounds: _bounds, ...scene } = fitScene(doc, width / height, spec.view ?? DEFAULT_VIEW, spec.animation ?? 0, spec.time ?? DEFAULT_TIME, spec.copies);
        result.scene = spec.fog ? { ...scene, fog: { ...spec.fog, color: [...spec.fog.color], ...(spec.fog.exempt ? { exempt: [...spec.fog.exempt] } : {}) } } : scene;
        if (spec.lighting) result.scene = withBenchmarkLighting(result.scene, spec.lighting);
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

      // Pictures by id: the engine's name for its first, `name#k` for its k-th launch when it is unsteady.
      const pictures = new Map<string, Picture>();
      const unsteady = new Set((spec.unsteady ?? []).map((u) => u.engine));
      for (const engine of engines) {
        let outcome: EngineOutcome;
        if (!result.scene) outcome = { ok: false, failure: 'no-scene', error: result.sceneError ?? '', warnings: [], notes: [], attempts: 0 };
        else if (engine === zorza && !result.pack.ok) outcome = { ok: false, failure: 'no-pack', error: 'the packer rejected the file', warnings: [], notes: [], attempts: 0 };
        else {
          const referenceUrl = glb === source && !spec.generated ? `/models/${file}/${file}.glb` : `/data/quality/${spec.name}.glb`;
          const url = engine === zorza ? `/data/quality/${spec.name}.bin` : referenceUrl;
          const launches = unsteady.has(engine) ? UNSTEADY_LAUNCHES : 1;
          outcome = await cell(engine, url, result.scene, join(shotsDir, spec.name, shotName(engine, 0)));
          // Each further launch proves it rendered as the first did; one that gives no picture leaves the engine
          // with none, since a verdict on fewer pictures would leave a choice open in Zorza's favour.
          for (let k = 1; outcome.ok && k < launches; k++) {
            const again = await cell(engine, url, result.scene, join(shotsDir, spec.name, shotName(engine, k)));
            if (!again.ok) {
              outcome = { ...again, error: `launch ${k + 1} of ${launches}: ${again.error ?? ''}`, attempts: outcome.attempts + again.attempts };
              break;
            }
            (outcome.more ??= []).push({ shot: again.shot as string, hash: again.hash as string, meanLuma: again.meanLuma as number, litFraction: again.litFraction as number, attempts: again.attempts, info: again.info });
          }
        }
        result.engines[engine] = outcome;
        if (outcome.ok) {
          const shots = [outcome.shot as string, ...(outcome.more ?? []).map((x) => x.shot)];
          for (const [k, shot] of shots.entries()) pictures.set(pictureIds(engine, shots.length)[k], h.decodePng(await readFile(join(o.engineRoot, shot))));
          const hashes = [outcome.hash, ...(outcome.more ?? []).map((x) => x.hash)];
          console.log(`quality: ${progress} ${engine}: ${(outcome.litFraction! * 100).toFixed(1)} % lit${outcome.attempts > 1 ? ` (after ${outcome.attempts - 1} failed launch(es))` : ''}${outcome.warnings.length ? `, ${outcome.warnings.length} warning(s)` : ''}` +
            `${shots.length > 1 ? `; ${shots.length} launches, ${new Set(hashes).size} distinct picture(s): ${hashes.map((x) => x?.slice(0, 12)).join(' ')}` : ''}`);
        } else if (outcome.attempts > 0) console.log(`quality: ${progress} ${engine}: NO PICTURE (${outcome.failure})`);
      }
      const ids = (engine: string): string[] => pictureIds(engine, result.engines[engine]?.ok ? 1 + (result.engines[engine].more?.length ?? 0) : 0);
      const pairs: [string, string][] = [
        ...references.flatMap((r) => ids(r).map((b): [string, string] => [zorza, b])),
        ...ids(references[0]).flatMap((a) => ids(references[1]).map((b): [string, string] => [a, b])),
      ];
      for (const [a, b] of pairs) {
        const pa = pictures.get(a), pb = pictures.get(b);
        if (!pa || !pb) continue;
        const image = join(shotsDir, spec.name, `diff-${fileId(a)}-${fileId(b)}.png`);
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
    const earlier = JSON.parse(await readRunInput(o.benchDir, o.toleranceFrom, 'quality', 'report.json')) as QualityResult;
    if (!earlier.tolerance) throw new Error(`quality: run ${o.toleranceFrom} has no tolerance`);
    if (earlier.meta.size.width !== width || earlier.meta.size.height !== height) throw new Error(`quality: run ${o.toleranceFrom} was ${earlier.meta.size.width}x${earlier.meta.size.height}; its tolerance does not apply at ${width}x${height}`);
    tolerance = { ...earlier.tolerance, source: o.toleranceFrom };
  } else {
    tolerance = qualityTolerance(results, engines);
  }
  for (const m of results) {
    const input = qualityInput(m, engines);
    m.verdict = judge(input, tolerance);
    const { packed, zorza: zorzaOk, leftOut } = input;
    // The rule before, on the first picture of each engine, for the report's "before → after".
    const first = (a: string, b: string): ReturnType<typeof distanceOf> | null => (m.comparisons[pairKey(a, b)] ? distanceOf(m.comparisons[pairKey(a, b)]) : null);
    m.before = judgeWhole({
      packed, zorza: zorzaOk, leftOut,
      against: Object.fromEntries(references.map((r) => [r, first(zorza, r)])),
      references: first(references[0], references[1]),
    }, tolerance);
  }
  await writeFile(join(rawDir, 'models.json'), JSON.stringify(results, null, 1));

  const versions = await h.vendorVersions();
  const result: QualityResult = {
    meta: {
      date: new Date().toISOString().replace(/[:]/g, '-').replace(/\..*$/, ''), name: o.name,
      machine: { cpu: cpus()[0]?.model ?? '?', cores: cpus().length, memory: totalmem(), platform: process.platform, node: process.version, gpu: seen.gpu },
      chrome: seen.chrome, chromeFlags: seen.flags, engineHash: o.engineHash,
      versions: Object.fromEntries(['three', '@babylonjs/core', '@babylonjs/loaders', 'esbuild'].filter((k) => versions[k]).map((k) => [k, versions[k]])),
      assets: { repo: ASSETS_REPO, commit: ASSETS_COMMIT }, size: { width, height }, engines, zorzaBackend: backend, reportDir: rel(resultsDir),
    },
    tolerance,
    models: results,
    summary: summarise(results.map((m) => ({ name: m.name, feature: m.feature, overall: m.verdict.overall, qualified: m.verdict.qualified, throughGroups: m.verdict.throughGroups }))),
  };
  if (o.previous) {
    const then = JSON.parse(await readRunInput(o.benchDir, o.previous, 'quality', 'report.json')) as QualityResult;
    result.previous = await comparePrevious(result, then, async (m, engine) => {
      const e = m.engines[engine];
      const recorded = [e.hash, ...(e.more ?? []).map((x) => x.hash)].filter((x): x is string => typeof x === 'string');
      if (recorded.length) return recorded;
      // A run made before hashes were recorded: its picture, if it is still on disk.
      const png = e.shot ? await readFile(join(o.engineRoot, e.shot)).catch(() => null) : null;
      return png ? [pictureHash(h.decodePng(png))] : [];
    });
  }
  if (seen.gpu?.fallback) console.warn(`quality: the WebGPU adapter is a software one (${seen.gpu.description || seen.gpu.architecture}): the pictures come from the CPU rasteriser, not this machine's GPU`);
  // The tile sums stay in the raw record; the result keeps the groups.
  await writeFile(join(resultsDir, 'report.json'), JSON.stringify(result, (k, v) => (k === 'tiles' && v && !Array.isArray(v) ? undefined : v), 1));
  await writeFile(join(resultsDir, 'report.md'), formatReport(result));
  if (tolerance) console.log(`quality: tolerance mean ${tolerance.mean.toFixed(2)}, local ${tolerance.local.toFixed(2)} (${tolerance.source}, ${tolerance.sample.length} calibration models)`);
  else console.log('quality: no tolerance (too few calibration models); nothing was judged');
  for (const m of results) {
    const change = m.before && (m.before.overall !== m.verdict.overall || m.verdict.throughGroups) ? ` [rule before: ${m.before.overall}]` : '';
    console.log(`quality: ${m.name.padEnd(32)} ${m.verdict.overall}${m.verdict.throughGroups ? '†' : ''}${change}${m.verdict.note ? ` (${m.verdict.note})` : ''}`);
  }
  const p = result.previous;
  if (p && !p.comparable) console.log(`quality: reference pictures not compared with run ${p.run}: ${p.differences.join('; ')}`);
  else if (p) console.log(`quality: ${p.changed.length} of ${p.compared} reference picture(s) differ from run ${p.run}${p.changed.length ? `: ${p.changed.map((c) => `${c.model} ${c.engine}`).join(', ')}` : ''}`);
  console.log(`quality: wrote ${rel(join(resultsDir, 'report.json'))} and .md; pictures in ${rel(shotsDir)}`);
  return result;
}

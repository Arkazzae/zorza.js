// The suite paths tools/bench.ts dispatches to: a merge of earlier raw runs, the look-parity comparison, the physics
// and quality suites, a probe of one engine and scene, and the measured render suite (bundle sizes, frame windows and
// cold loads) with its checkpoint, quiet reference and re-queue of dirty launches.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { cpus, hostname, release } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ADAPTER_PROBE, CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../chrome.ts';
import { browserFlags, closeChrome, launchChrome, openPage, screenshot, waitReady, type Browser } from './chrome.ts';
import { calMedian, CLEAN, dirtyReasons, newBest, StopRun, updateBest, waitForDirtyRetry, waitForQuiet, type Best } from './clean-runs.ts';
import { backendOf, glRendererProblem } from '../bench/cross-engine.ts';
import { WEBGL_RENDERER_PROBE } from '../bench/engines.ts';
import { isLoadScene } from '../bench/gate.ts';
import { backgroundLoad, hashTree } from './hash-and-load.ts';
import { loadFile, prepareLoadData, prepareLoadVariant, prepareTreeLoadData, type LoadCells } from './load-data.ts';
import { hasMacLoadTelemetry, workingSmClocks, type SmClocks } from '../bench/machine.ts';
import { measuredInputs } from '../bench/measured-inputs.ts';
import type { BenchOptions } from './options.ts';
import { readRunInput } from '../bench/paths.ts';
import { decodePng, encodePng } from '../bench/png.ts';
import { verifyReleaseVendors } from '../bench/release-070-vendors.ts';
import { completeFrameMetrics, hashArtifact, hashServedTree, openRenderCheckpoint, type RenderCell } from '../bench/render-checkpoint.ts';
import { writeReport } from './render-report.ts';
import { get, isDirty, type Run } from '../bench/report.ts';
import {
  checkHealth, collectQuietReference, gpuAdapter, referenceCalibration, referenceThumbs, runCell, runLoadCell, setRunGpu,
  type LoadSpec, type RunSpec,
} from './run-cell.ts';
import { startBenchServer } from './server.ts';
import { median, round } from '../bench/stats.ts';
import { measureBundles, vendorVersions } from './suite-build.ts';
import {
  ALL_ENGINES, BENCH, benchPageUrl, currentBuild, DATA, ENGINE_ROOT, engineBuild, engineTrees, launchOptions, OUT,
  treeOf, VENDOR,
} from './suite-paths.ts';

export async function runMerge(options: BenchOptions): Promise<void> {
  const { values, webglProfile, name, gate } = options;
  // One report from earlier raw runs, without building. For each (engine, scene) the last listed
  // source that has it wins; the runs it replaces stay in the report as `engine@source` rows, so
  // a zorza-only re-run shows next to the interleaved zorza numbers and both null drift
  // controls stay visible.
  const sources = values.merge!.split(',');
  const chosen = new Map<string, Run[]>();
  const replaced: Run[] = [];
  for (const src of sources) {
    const list = (JSON.parse(await readRunInput(BENCH, src, 'render', 'raw/runs.json')) as Run[]).map((r): Run => ({ ...r, source: src }));
    if (webglProfile) for (const r of list) {
      if (!r.ok || r.scene === 'bundle' || backendOf(r.engine) !== 'webgl2') continue;
      const problem = glRendererProblem(r.infoAtStart?.glRenderer, webglProfile);
      if (problem) throw new StopRun(`${src} ${r.engine} ${r.scene}: ${problem}`);
    }
    for (const key of new Set(list.map(r => `${r.engine}|${r.scene}`))) {
      const prev = chosen.get(key);
      if (prev) replaced.push(...prev.map(r => ({ ...r, engine: `${r.engine}@${r.source}` })));
      chosen.set(key, list.filter(r => `${r.engine}|${r.scene}` === key));
    }
  }
  const runs = [...[...chosen.values()].flat(), ...replaced];
  await writeReport(name, runs, { quick: values.quick, reps: Math.max(...runs.map(r => r.rep + 1)), sources, gate, strictMerge: values.strict });
}

export async function runLookParity(options: BenchOptions, engineHash: string): Promise<void> {
  const { values, resolutions, doLoad, doKtx2, frameScenes, loadScenes, name, retries } = options;
  const { runRenderParity } = await import(pathToFileURL(join(BENCH, 'quality', 'render-suite.ts')).href);
  const { width, height } = values.res ? resolutions[0] : { width: 1920, height: 1080 };
  const candidates = [...new Set((values['look-engine'] ?? 'zorza').split(','))];
  const candidateHashes: Record<string, string> = {};
  for (const candidate of candidates) {
    const base = candidate.split(':')[0];
    if (candidate === 'three-webgpu' || candidate === 'babylon-webgpu' || base === 'null' || (!ALL_ENGINES.includes(base) && !engineTrees.has(base))) {
      throw new Error('--look-engine expects render engines or variants distinct from the two reference rows');
    }
    candidateHashes[candidate] = treeOf(candidate)?.build?.engineHash ?? engineHash;
  }
  const data = doLoad ? await prepareLoadData() : null;
  if (doKtx2 && data) await prepareLoadVariant([...candidates, 'three-webgpu', 'babylon-webgpu'], data);
  const alternatePacks = new Map<string, string>();
  if (data && engineTrees.size) for (const candidate of candidates) {
    const base = candidate.split(':')[0];
    const tree = treeOf(candidate) ?? (engineBuild(base) === 'zorza' ? { name: 'zorza', root: ENGINE_ROOT } : null);
    if (tree && !alternatePacks.has(base)) alternatePacks.set(base, await prepareTreeLoadData(tree));
  }
  const pageUrl = (engine: string, scene: string, port: number): string => {
    const path = benchPageUrl(port, engine, scene, width, height);
    if (!isLoadScene(scene) || !data) return path + '&parity=1';
    const file = loadFile(scene, engine, data, alternatePacks.get(engine.split(':')[0]));
    return `${path}&parity=1&file=${encodeURIComponent(file)}`;
  };
  const result = await runRenderParity({
    name, root: ENGINE_ROOT, benchDir: BENCH, width, height, retries, candidateHashes,
    candidates, versions: await vendorVersions(),
    scenes: [...frameScenes, ...loadScenes],
    helpers: {
      startServer: startBenchServer, closeChrome, openPage, waitReady, checkHealth, decodePng, pageUrl,
      launchChrome: (w: number, h: number, uncapped: boolean, engine?: string) => launchChrome(w, h, uncapped, undefined, engine),
    },
  });
  if (!result.passed) throw new StopRun(`--look-parity: at least one of ${result.cells} frames failed the comparison`);
}

export async function runPhysics(options: BenchOptions): Promise<void> {
  const { values, name } = options;
  const { runPhysicsSuite, PHYSICS_ENGINES, PHYSICS_SCENE_LIST } = await import(pathToFileURL(join(BENCH, 'physics', 'suite.ts')).href);
  let physicsEngines: string[] = values['physics-engines'] ? values['physics-engines'].split(',') : PHYSICS_ENGINES;
  // The engine's own physics module may not be in this tree yet: then only the competitors run.
  if (physicsEngines.includes('engine') && !(await stat(join(ENGINE_ROOT, 'src', 'physics', 'index.ts')).catch(() => null))) {
    console.warn("physics: the engine's physics module (src/physics) is not present in this tree, so it is not measured; running the competitors only");
    physicsEngines = physicsEngines.filter(e => e !== 'engine');
  }
  if (physicsEngines.length === 0) { console.warn('physics: no engine left to run'); return; }
  await runPhysicsSuite({
    name,
    reps: Number(values.reps ?? (values.quick ? 1 : 3)),
    engines: physicsEngines,
    scenes: values['physics-scenes'] ? values['physics-scenes'].split(',') : PHYSICS_SCENE_LIST,
    browser: !values['no-browser'], phases: values['physics-phases']?.split(','),
    seeds: values.seeds ? Number(values.seeds) : undefined, seedTiming: values['seed-timing'] ? Number(values['seed-timing']) : undefined, jobs: values['physics-jobs'] ? Number(values['physics-jobs']) : undefined,
    engineRoot: ENGINE_ROOT, benchDir: BENCH, outDir: OUT, vendorDir: join(VENDOR, 'node_modules'),
    helpers: { startServer: startBenchServer, launchChrome, closeChrome, openPage, backgroundLoad },
  });
}

export async function runQuality(options: BenchOptions): Promise<void> {
  const { values, resolutions, name, retries } = options;
  // Pictures, not timings (bench/quality/suite.ts); not part of `all`, which is the timing suites.
  const { runQualitySuite, zorzaBackend } = await import(pathToFileURL(join(BENCH, 'quality', 'suite.ts')).href);
  // The packer is under test here too, so its sources are part of the hash; it always runs from the tree: its core
  // is src/pack/ (in src), and the CLI is tools/pack.ts with Node's codecs in tools/pack/.
  const tree = await hashTree(['src', 'shaders', 'tools/pack.ts', 'tools/pack']);
  await runQualitySuite({
    name, models: values.models?.split(','), retries,
    ...(values.res ? resolutions[0] : { width: 1280, height: 960 }),
    toleranceFrom: values['tolerance-from'], previous: values.previous,
    references: values.references?.split(','),
    zorzaBackend: zorzaBackend(values['zorza-backend']),
    engineHash: values['skip-build'] ? `unknown (browser code reused from an earlier build; current tree ${tree})` : tree,
    engineRoot: ENGINE_ROOT, benchDir: BENCH,
    helpers: { startServer: startBenchServer, launchChrome, closeChrome, openPage, decodePng, encodePng, vendorVersions, adapterProbe: ADAPTER_PROBE },
  });
}

export async function runProbe(options: BenchOptions): Promise<void> {
  const { values, resolutions, webglProfile, shotsDir } = options;
  // Development aid: open one engine × scene, render a few frames, evaluate expressions in the page.
  const [engine, scene] = values.probe!.split(',');
  const { width, height } = resolutions[0];
  const server = await startBenchServer();
  let b: Browser | undefined;
  try {
    b = await launchChrome(width, height, false, undefined, engine);
    const p = await openPage(b, `${benchPageUrl(server.port, engine, scene, width, height)}${values.params ? '&' + values.params : ''}`, width, height);
    await waitReady(p, 300000);
    if (webglProfile && backendOf(engine) === 'webgl2') {
      const renderer = await p.evaluate(WEBGL_RENDERER_PROBE);
      console.log(`bench: WebGL renderer: ${renderer ?? ''}`);
      const problem = glRendererProblem(renderer, webglProfile);
      if (problem) throw new StopRun(problem);
    }
    await p.evaluate('__bench.run(30).then(() => 0)');
    for (const e of values.eval ?? []) console.log(`${e} =>`, JSON.stringify(await p.evaluate(e).catch((err: Error) => `ERROR ${err.message}`), null, 1)?.slice(0, 4000));
    await p.evaluate('__bench.run(5).then(() => 0)');
    await screenshot(p, width, height, join(shotsDir, 'probe', `${scene}-${engine}.png`));
    console.log('errors:', p.errors);
  } finally { if (b) await closeChrome(b); await server.close(); }
}

/**
 * The `bundle` scene's sizes, and the raw record of the render suite (raw/runs.json) every later launch is added to.
 * Null when the bundle scene was all there was to measure: its report is written.
 */
export async function measureBundleRuns(options: BenchOptions): Promise<{ runs: Run[]; writeRawRuns(): Promise<void> } | null> {
  const { doBundles, engines, renderDir, frameScenes, doLoad, name, quick, reps, gate, suite } = options;
  const runs: Run[] = doBundles ? await measureBundles(engines) : [];
  const rawDir = join(renderDir, 'raw');
  await mkdir(rawDir, { recursive: true });
  const writeRawRuns = async (): Promise<void> => {
    const tmp = join(rawDir, `runs.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify(runs, null, 1));
    await rename(tmp, join(rawDir, 'runs.json'));
  };
  if (doBundles) await writeRawRuns();
  if (doBundles && !frameScenes.length && !doLoad) {
    await writeReport(name, runs, { quick, reps, sources: [name], gate });
    if (suite === 'all') await runPhysics(options);
    return null;
  }
  return { runs, writeRawRuns };
}

/** The measured repetitions, frame windows first, then cold loads; in each repetition the rows rotate by one. */
function planMeasuredGroups(options: BenchOptions, { loadEngines, loadCells }: { loadEngines: string[]; loadCells: LoadCells }) {
  const {
    reps, frameScenes, selectedFrames, frameResolutions, values, everyResolution, shotsDir, fullGate, gateCensus, doLoad,
    loadReps, loadResolutions,
  } = options;
  const frameGroups = Array.from({ length: reps }, (_, rep) => {
    const cells: RunSpec[] = [];
    for (const scene of frameScenes) {
      const rows = selectedFrames(scene);
      const order = rows.map((_, i) => rows[(i + rep) % rows.length]);
      for (const [ri, res] of frameResolutions(scene).entries()) {
        const modes: ('capped' | 'uncapped')[] = values['capped-only'] ? ['capped']
          : values['uncapped-only'] || (ri > 0 && !everyResolution) ? ['uncapped'] : ['capped', 'uncapped'];
        for (const mode of modes) for (const engine of order) {
          const shotFile = rep === 0 && (mode === 'capped' || ri > 0)
            ? join(shotsDir, `${scene}-${res.width}x${res.height}-${engine}.png`.replace(/[:=&]/g, '_')) : null;
          const heap = mode === 'capped' && !values['no-heap'] && (ri === 0 || everyResolution || fullGate === true);
          cells.push({ engine, scene, ...res, mode, rep, heap, censusEnabled: values.census || (mode === 'capped' && gateCensus), shotFile });
        }
      }
    }
    return { phase: 'frame' as const, rep, cells };
  }).filter(group => group.cells.length);
  const coldGroups = Array.from({ length: doLoad ? loadReps : 0 }, (_, rep) => {
    const cells: LoadSpec[] = [];
    const order = loadEngines.map((_, i) => loadEngines[(i + rep) % loadEngines.length]);
    for (const [scene, files] of loadCells) for (const { width, height } of loadResolutions) {
      for (const engine of order) {
        const shotFile = join(shotsDir, `${scene}-${width}x${height}-${engine}-rep${rep}.png`.replace(/[:=&]/g, '_'));
        cells.push({ ...files.get(engine)!, scene, engine, rep, width, height, shotFile });
      }
    }
    return { phase: 'cold' as const, rep, cells };
  });
  return { frameGroups, coldGroups };
}

/**
 * Measures the render suite's frame and cold-load cells into `runs` and writes its report: the adapter check, the
 * quiet reference and checkpoint under --strict, and the re-queue of dirty launches.
 */
export async function runRenderMeasurements(options: BenchOptions, engineHash: string,
  { runs, writeRawRuns }: { runs: Run[]; writeRawRuns(): Promise<void> }, load: { loadEngines: string[]; loadCells: LoadCells },
): Promise<void> {
  const { values, checkpointPath, frames, retries, webglProfile, quietWait, name, quick, reps, gate } = options;
  const { frameGroups, coldGroups } = planMeasuredGroups(options, load);
  const plan = [...frameGroups, ...coldGroups];
  const checkpoint = checkpointPath ? await openRenderCheckpoint(checkpointPath, await checkpointPins(), plan) : null;

  async function checkpointPins() {
    function command(exe: string, args: string[], cwd = ENGINE_ROOT): string {
      const result = spawnSync(exe, args, { cwd, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
      return result.stdout.trim();
    }
    function revision(root: string): string {
      if (command('git', ['status', '--porcelain', '--', 'src', 'shaders', 'bench', 'tools', 'test', 'examples', 'package.json',
        'package-lock.json', ':(exclude)bench/.models', ':(exclude)bench/.vendor', ':(exclude)bench/.runs', ':(exclude)bench/.out'], root)) throw new Error(`Checkpoint requires a clean checkout: ${root}`);
      return command('git', ['rev-parse', 'HEAD'], root);
    }
    verifyReleaseVendors(VENDOR);
    const files = [...new Set(coldGroups.flatMap(group => group.cells.flatMap(cell => cell.file.split(','))))].sort();
    const sky = '/data/quality/environment-sky.hdr';
    return {
      // The candidate is pinned by its measured trees, not HEAD, so a documentation commit keeps the completed repetitions.
      queue: values['checkpoint-queue-pin'], candidate: measuredInputs(ENGINE_ROOT), engineHash,
      trees: [...engineTrees.values()].map(tree => ({ name: tree.name, revision: revision(tree.root), engineHash: tree.build?.engineHash })),
      host: hostname(), platform: process.platform, os: release(), node: process.version, arch: process.arch, cpu: cpus()[0]?.model,
      frames, retries, requeue: values.requeue, headless: CHROME_HEADLESS, chromeFlags: CHROME_FLAGS, cpuList: values.cpus, webglProfile,
      chrome: { path: CHROME, version: command(CHROME, ['--version']),
        binary: await hashArtifact(CHROME.includes(sep) ? CHROME : command('which', [CHROME])) },
      vendorLock: await hashArtifact(join(VENDOR, 'package-lock.json')),
      vendorVersions: await hashArtifact(join(VENDOR, 'versions.json')),
      output: await hashServedTree(OUT),
      assets: await Promise.all([...files, sky].map(async url => {
        const path = join(DATA, url.slice('/data/'.length));
        return [url, url === sky && !existsSync(path) ? null : await hashArtifact(path)];
      })),
    };
  }
  function checkpointLaunch(run: Run, cell: RenderCell, ref: { chrome: { version: string } }, clean: boolean): boolean {
    const board = treeOf(cell.engine)?.build ?? currentBuild;
    const m = run.machine;
    if (run.engineHash !== board.engineHash || run.chrome?.version !== ref.chrome.version || run.chrome.cpuList !== values.cpus ||
      JSON.stringify(run.chrome.flags) !== JSON.stringify(browserFlags(cell.width, cell.height, cell.mode === 'uncapped', cell.engine)) ||
      m?.platform !== 'darwin' || m.linux) return false;
    const profile = launchOptions.webglProfile;
    if (profile && backendOf(cell.engine) === 'webgl2' &&
        (run.webglProfile !== profile || glRendererProblem(run.infoAtStart?.glRenderer, profile))) return false;
    // Superseded attempts can still seed visual repeatability and the update floor, so pin their identity too.
    if (!clean) return true;
    if (m.limits !== null || !hasMacLoadTelemetry(m.idleGpuPercent, m.foreignCpu?.cores) ||
      m.idleGpuPercent > CLEAN.idleGpu || m.foreignCpu.cores > CLEAN.foreignCores) return false;
    if (isLoadScene(cell.scene)) {
      return Number.isFinite(run.firstFrameMs) && run.firstFrameMs > 0 && run.load != null && run.heapAfterLoad != null;
    }
    const gpu = cell.engine !== 'null' && backendOf(cell.engine) === 'webgpu';
    const calibrationPresent = [run.calibrationStart, run.calibrationEnd].every(sample =>
      Number.isFinite(calMedian(sample, 'cpuMs')) && calMedian(sample, 'cpuMs') > 0 &&
      (!gpu || Number.isFinite(calMedian(sample, 'gpuMs')) && calMedian(sample, 'gpuMs') > 0));
    return calibrationPresent && completeFrameMetrics(run, gpu, (cell as RunSpec).heap, Boolean((cell as RunSpec).censusEnabled));
  }

  // Strict: refuse to start on a machine that is not quiet, and take the quiet calibration reference.
  const best: Best = newBest();
  const server = await startBenchServer();
  let referenceSmMHz: SmClocks | undefined;
  let resume: Awaited<ReturnType<NonNullable<typeof checkpoint>['begin']>> | undefined;
  try {
    let referenceDeadline = 0;
    const note = (message: string): void => console.log(`bench: ${message}`);
    const gpu = setRunGpu(await gpuAdapter(server.port, values.strict ? async () => {
      referenceDeadline = performance.now() + quietWait * 1000;
      const m = await waitForQuiet(quietWait, 3, note, values['stop-file'] ? checkStop : undefined);
      console.log(`bench: strict mode: quiet (other processes ${m.foreignCores} cores, GPU ${m.idleGpu ?? '?'} % busy)`);
    } : undefined));
    if (!gpu) console.log('bench: no WebGPU adapter: only WebGL engines can run');
    else if (gpu.fallback) throw new Error(`the WebGPU adapter is a software one (${gpu.description || gpu.architecture}): its timings say nothing about this machine. See tools/chrome.ts for the Chrome set-up this platform needs`);
    else console.log(`bench: GPU adapter: ${gpu.description || `${gpu.vendor} ${gpu.architecture}`}`);
    if (values.strict) {
      const ref = await collectQuietReference(() => referenceCalibration(server.port), referenceDeadline, async (reason, remaining) => {
        note(`${reason}. Discarded before the first measured launch.`);
        await waitForQuiet(remaining, 3, note, values['stop-file'] ? checkStop : undefined);
      });
      checkStop();
      best.cpu = ref.best.cpu; best.gpu = ref.best.gpu; referenceSmMHz = ref.smMHz;
      if (checkpoint) {
        if (!ref.chrome || !ref.machine || !gpu) throw new Error('Missing checkpoint calibration metadata');
        resume = await checkpoint.begin({ cpu: best.cpu, gpu: best.gpu, chrome: ref.chrome, machine: ref.machine, adapter: gpu },
          checkpointLaunch, CLEAN);
        best.cpu = resume.anchor.cpu; best.gpu = resume.anchor.gpu;
        for (const group of resume.groups) for (const run of group) {
          if (run.ok) updateBest(best, run, false);
          if (run.ok && run.mode && run.engine !== 'null' && Array.isArray(run.shot?.thumb)) {
            const key = `${run.engine}|${run.scene}|${run.width}x${run.height}`;
            if (!referenceThumbs.has(key)) referenceThumbs.set(key, run.shot.thumb);
          }
          runs.push(run);
        }
        await writeRawRuns();
        await checkCheckpointPrefix();
        console.log(`bench: reused ${resume.groups.length}/${plan.length} complete checkpoint groups`);
      }
      console.log(`bench: quiet reference: CPU ${round(best.cpu, 3)} ms, GPU ${round(best.gpu, 3)} ms`);
    }
  } catch (error) {
    await server.close();
    throw error;
  }
  const requeueBudget = Number(values.requeue);
  let total = plan.reduce((count, group) => count + group.cells.length, 0);
  let done = resume ? runs.filter(run => !run.superseded).length : 0;
  const log = (r: Run): void => {
    done++;
    const gpuBusy = get(r, 'gpu.busy.p50');
    const gpuLabel = Number.isFinite(gpuBusy) ? `GPU busy ${gpuBusy} ms` : 'GPU busy n/a';
    const brief = isLoadScene(r.scene) ? `first frame ${r.firstFrameMs} ms` : r.mode === 'capped'
      ? `cpu ${round(get(r, 'cpu.engine.mean'), 3)} ms, p99 ${get(r, 'intervals.p99')} ms, ${gpuLabel}${r.heap ? `, alloc ${get(r, 'heap.allocatedBytesPerFrame')} B/f` : ''}${r.shot ? `, lit ${r.shot.litFraction}` : ''}`
      : `${get(r, 'intervals.fps')} fps, ${gpuLabel}`;
    const cal = (c: any): string => c ? `${round(median(c.cpuMs), 2)}/${c.gpuMs ? round(median(c.gpuMs), 2) : '–'}` : '?';
    const env = isLoadScene(r.scene) ? '' : ` | cal cpu/gpu ms ${cal(r.calibrationStart)} → ${cal(r.calibrationEnd)}, others ${r.machine?.foreignCpu?.cores ?? '?'} cores, idle GPU ${r.machine?.idleGpuPercent ?? '?'} %`;
    const retried = Array.isArray(r.failedAttempts) && r.ok ? ` (after ${r.failedAttempts.length} failed launch(es))` : '';
    console.log(`bench: [${done}/${total}] ${r.engine} ${r.scene} ${r.width}x${r.height} ${r.mode ?? ''} rep ${r.rep}: ${r.ok ? brief + retried + env : `FAILED ${String(r.error ?? r.errors?.[0]).split('\n')[0]}`}`);
  };
  const requeue: Run[] = [];
  /** One cell: launch (with retries), judge how clean the machine was, re-queue or (strict) wait and repeat. */
  const measureLaunch = async (label: string, launch: (note: (m: string) => void) => Promise<Run>, requeueDirty?: (r: Run) => void): Promise<Run> => {
    const note = (m: string): void => console.log(`bench:   ${label}: ${m}`);
    for (let tries = 0; ; tries++) {
      const r = await launch(note);
      if (values.strict) r.strictReference = { cpu: best.cpu, gpu: Number.isFinite(best.gpu) ? best.gpu : null };
      if (r.ok) updateBest(best, r, !values.strict);
      r.dirty = r.ok ? dirtyReasons(r, best) : [];
      runs.push(r);
      log(r);
      await writeRawRuns();
      const dirty = r.dirty as string[];
      if (!dirty.length) {
        // Cold-load windows have no calibration of their own. Carry over working clocks from clean render launches.
        if (!values.strict && r.ok && r.machine?.linux) {
          const nextReference = { ...referenceSmMHz };
          for (const [index, clock] of Object.entries(workingSmClocks(r.machine.linux.gpu.samples))) {
            const gpu = Number(index);
            nextReference[gpu] = Math.max(nextReference[gpu] ?? 0, clock);
          }
          referenceSmMHz = nextReference;
        }
        return r;
      }
      note(`DIRTY: ${dirty.join('; ')}`);
      if (values.strict) {
        // Strict: never keep a dirty figure. Wait for quiet, then measure the cell again.
        if (tries >= requeueBudget + 1) throw new StopRun(`--strict: ${label} stayed dirty in ${tries + 1} launches: ${dirty.join('; ')}`);
        await waitForDirtyRetry(r, quietWait, note, values['stop-file']);
        total++;
        continue;
      }
      if (requeueDirty && requeueBudget > 0) { requeueDirty(r); total++; }
      return r;
    }
  };
  const measure = (spec: RunSpec, mayRequeue = true): Promise<Run> => measureLaunch(
    `${spec.engine} ${spec.scene} ${spec.width}x${spec.height} ${spec.mode} rep ${spec.rep}`,
    note => runCell(spec, server.port, frames, retries, note, referenceSmMHz),
    mayRequeue ? r => { requeue.push(r); } : undefined,
  );
  const savedGroups = resume?.groups.length ?? 0;
  let groupIndex = 0;
  async function checkCheckpointPrefix(): Promise<void> {
    if (!resume) return;
    for (const [index, group] of resume.groups.entries()) {
      for (const run of group) {
        if (run.superseded) continue;
        const dirty = dirtyReasons(run, best, true, true);
        if (!dirty.length) continue;
        run.dirty = dirty;
        await resume.truncate(index);
        await writeRawRuns();
        throw new StopRun(`Benchmark checkpoint group ${index + 1} failed revalidation: ${dirty.join('; ')}`);
      }
    }
  }
  async function finishGroup(index: number, from: number): Promise<void> {
    if (!resume) return;
    await checkCheckpointPrefix();
    const group = runs.slice(from);
    for (const run of group) if (run.ok && !run.superseded) run.dirty = dirtyReasons(run, best, true, true);
    if (!await resume.commit(index, group)) {
      throw new StopRun(`Benchmark checkpoint group ${index + 1} is incomplete or ineligible; the preceding groups were retained`);
    }
  }
  function checkStop(): void {
    if (values['stop-file'] && existsSync(values['stop-file'])) throw new StopRun('Stopped at a benchmark repetition boundary');
  }
  try {
    for (const group of frameGroups) {
      const index = groupIndex++;
      if (index < savedGroups) continue;
      checkStop();
      const from = runs.length;
      for (const spec of group.cells) await measure(spec);
      // Dirty cells of this repetition run once more at its end (--requeue).
      const again = requeue.splice(0);
      for (const old of again) {
        console.log(`bench:   re-running dirty ${old.engine} ${old.scene} ${old.width}x${old.height} ${old.mode} rep ${old.rep}`);
        const r = await measure({ engine: old.engine, scene: old.scene, width: old.width, height: old.height, mode: old.mode, rep: old.rep, heap: old.heap === true || typeof old.heap === 'object', censusEnabled: old.censusEnabled, shotFile: null }, false);
        if (r.ok && !(r.dirty as string[]).length) old.superseded = true;
      }
      await finishGroup(index, from);
    }
    for (const group of coldGroups) {
      const index = groupIndex++;
      if (index < savedGroups) continue;
      checkStop();
      const from = runs.length;
      const again: { old: Run; label: string; launch: () => Promise<Run> }[] = [];
      for (const cell of group.cells) {
        const label = `${cell.engine} ${cell.scene} ${cell.width}x${cell.height} rep ${cell.rep}`;
        const launch = (retry = false): Promise<Run> => runLoadCell(retry ?
          { ...cell, shotFile: cell.shotFile.replace(/\.png$/, '-retry.png') } : cell, server.port, retries, referenceSmMHz);
        await measureLaunch(label, () => launch(), old => { again.push({ old, label, launch: () => launch(true) }); });
      }
      for (const { old, label, launch } of again) {
        console.log(`bench:   re-running dirty ${label}`);
        const r = await measureLaunch(label, launch);
        if (r.ok && !isDirty(r)) old.superseded = true;
      }
      await finishGroup(index, from);
    }
  } finally {
    await server.close();
    await writeRawRuns();
  }

  try {
    await writeReport(name, runs, { quick, reps, sources: [name], gate, quietCalibration: values.strict ? { cpu: best.cpu, gpu: best.gpu } : undefined });
  } finally { await writeRawRuns(); }
}

// The benchmark's command line: reads the arguments, applies every default and check in order, and returns the plan
// of the run (suite, engines, scenes, resolutions, repetitions, launch options). bench/README.md documents the flags.
import { spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CHROME_FLAGS, CHROME_HEADLESS } from '../chrome.ts';
import type { WebGlProfile } from '../bench/cross-engine.ts';
import { isZorzaOnlyScene } from '../bench/engines.ts';
import {
  BABYLON_SNAPSHOT, BUNDLE_METRICS, FRAME_METRICS, isLoadScene, LOAD_METRIC, LOAD_SCENES, MAC_RELEASE_MANIFEST,
  STANDARD_FRAME_SCENES,
} from '../bench/gate.ts';
import { runDirectory, runTimestamp } from '../bench/paths.ts';
import { h3BrowserConfigured } from '../bench/release-070-host.ts';
import { faults } from './run-cell.ts';
import { parseBenchTrees } from '../bench/trees.ts';
import {
  AA_ENGINES, ALL_ENGINES, BENCH, engineBuild, engineTrees, FULL, isStreamScene, launchOptions, OUT, QUICK,
  setEngineTrees, type GateOptions,
} from './suite-paths.ts';

export type BenchOptions = NonNullable<ReturnType<typeof readBenchOptions>>;

/** Null after --help. With --merge the suite is `merge`: it builds and measures nothing, so the suite checks do not apply. */
export function readBenchOptions(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: 'boolean', short: 'h' },
      scenes: { type: 'string' }, engines: { type: 'string' }, res: { type: 'string' }, reps: { type: 'string' },
      quick: { type: 'boolean', default: false }, 'no-load': { type: 'boolean', default: false }, 'skip-build': { type: 'boolean', default: false },
      out: { type: 'string' }, name: { type: 'string' }, 'load-reps': { type: 'string' }, 'build-only': { type: 'boolean', default: false },
      'no-heap': { type: 'boolean', default: false }, 'capped-only': { type: 'boolean', default: false }, 'uncapped-only': { type: 'boolean', default: false },
      census: { type: 'boolean', default: false },
      retries: { type: 'string', default: '2' }, 'inject-fault': { type: 'string' },
      strict: { type: 'boolean', default: false }, requeue: { type: 'string', default: '1' }, 'quiet-wait': { type: 'string', default: '300' },
      'all-modes-every-res': { type: 'boolean', default: false }, 'macos-release': { type: 'boolean', default: false },
      'webgl-profile': { type: 'string' },
      probe: { type: 'string' }, eval: { type: 'string', multiple: true }, params: { type: 'string', default: '' },
      merge: { type: 'string' },
      suite: { type: 'string' }, 'physics-engines': { type: 'string' }, 'physics-scenes': { type: 'string' }, 'no-browser': { type: 'boolean', default: false }, 'physics-phases': { type: 'string' },
      seeds: { type: 'string' }, 'seed-timing': { type: 'string' }, 'physics-jobs': { type: 'string' },
      models: { type: 'string' }, 'tolerance-from': { type: 'string' }, previous: { type: 'string' }, 'launch-when': { type: 'string' },
      cpus: { type: 'string' },
      references: { type: 'string' }, 'zorza-backend': { type: 'string' },
      'zorza-tree': { type: 'string', multiple: true },
      'look-parity': { type: 'boolean', default: false },
      'look-engine': { type: 'string' },
      gate: { type: 'string' }, 'gate-margins': { type: 'string' }, 'gate-columns': { type: 'string' }, 'gate-platform': { type: 'string' },
      'gate-rerun': { type: 'string' },
      'checkpoint': { type: 'string' }, 'checkpoint-queue-pin': { type: 'string' }, 'stop-file': { type: 'string' },
    },
  });
  if (values.help) {
    console.log('node tools/bench.ts [--suite render|physics|quality|all] [options]');
    console.log('Run npm run bench to list all suites and see bench/README.md for the full flag reference.');
    return null;
  }
  let gate: GateOptions | undefined;
  const gateMode = values.gate;
  if (gateMode !== undefined) {
    if (gateMode !== 'calibrate' && gateMode !== 'dev' && gateMode !== 'release') throw new Error('--gate expects calibrate, dev or release');
    const marginsFile = values['gate-margins'];
    if (gateMode !== 'calibrate' && !marginsFile) throw new Error('--gate-margins must point to a calibrated A/A margin file');
    const columns = values['gate-columns']?.split(',');
    const supported = new Set([...FRAME_METRICS, ...BUNDLE_METRICS, LOAD_METRIC].map(metric => metric.id));
    if (columns?.some(column => !supported.has(column))) throw new Error(`--gate-columns accepts ${[...supported].join(', ')}`);
    if (columns && gateMode === 'release') throw new Error('--gate release requires the full set of columns');
    const platform = values['gate-platform'] ?? process.platform;
    if (platform !== 'linux' && platform !== 'darwin') throw new Error('--gate-platform expects linux or darwin');
    const rerun = values['gate-rerun'];
    if (rerun && gateMode !== 'release') throw new Error('--gate-rerun requires --gate release');
    gate = { mode: gateMode, marginsFile, columns, platform, rerun, strict: values.strict };
  }
  const webglProfile = values['webgl-profile'];
  if (webglProfile !== undefined && webglProfile !== 'hardware' && webglProfile !== 'h3') {
    throw new Error('--webgl-profile expects hardware or h3');
  }
  if (webglProfile === 'h3' && (process.platform !== 'linux' || !h3BrowserConfigured(CHROME_FLAGS, CHROME_HEADLESS))) {
    throw new Error('--webgl-profile h3 requires windowed Linux Chrome with Vulkan ANGLE and WebGPU enabled');
  }
  launchOptions.webglProfile = webglProfile;
  launchOptions.when = values['launch-when'];
  launchOptions.cpuList = values.cpus;
  if (values.cpus !== undefined) {
    if (process.platform !== 'linux') throw new Error('--cpus requires Linux taskset');
    if (!/^\d+(?:-\d+(?::\d+)?)?(?:,\d+(?:-\d+(?::\d+)?)?)*$/.test(values.cpus)) throw new Error('--cpus expects a CPU list, for example 2,4-7');
    const check = spawnSync('taskset', ['--cpu-list', values.cpus, process.execPath, '--version'], { encoding: 'utf8' });
    if (check.status !== 0) throw new Error(`--cpus ${values.cpus}: ${check.error?.message ?? check.stderr.trim()}`);
  }
  const quick = values.quick;
  const frames = quick ? QUICK : FULL;
  const fullGate = gate?.mode === 'release' || gate?.mode === 'calibrate';
  const macReleasePlan = values['macos-release'] || (gate?.mode === 'release' && gate.platform === 'darwin');
  const defaultBundles = fullGate && (!gate?.columns || BUNDLE_METRICS.some(metric => gate.columns?.includes(metric.id)));
  const defaultCold = fullGate && (!gate?.columns || gate.columns.includes(LOAD_METRIC.id)) ? LOAD_SCENES : ['load'];
  const defaultScenes = macReleasePlan ? MAC_RELEASE_MANIFEST.scenes : [...STANDARD_FRAME_SCENES, ...defaultCold, ...(defaultBundles ? ['bundle'] : [])];
  const scenes: readonly string[] = values.scenes ? [...new Set(values.scenes.split(','))] : defaultScenes;
  const isGlass = (scene: string): boolean => scene.split(':')[0] === 'glass';
  const hasGlass = scenes.some(isGlass);
  const hasStream = scenes.some(isStreamScene);
  const hasPost = scenes.some(scene => scene.split(':')[0] === 'post');
  setEngineTrees(parseBenchTrees(values['zorza-tree'] ?? [], OUT, [...ALL_ENGINES, ...AA_ENGINES]));
  const glassEngines = ['zorza', 'three-webgpu', 'babylon-webgpu', ...engineTrees.keys()];
  const requestedEngines = values.engines ? values.engines.split(',')
    : scenes.every(isGlass) ? glassEngines
      : engineTrees.size ? ['null', 'zorza', ...engineTrees.keys()] : ALL_ENGINES;
  const requiredEngines = gate?.mode === 'calibrate' ? ['zorza', ...AA_ENGINES]
    : gate?.mode === 'release' ? ['zorza', 'zorza-aa2', 'babylon-webgpu', BABYLON_SNAPSHOT] : [];
  const engines = [...new Set([...requestedEngines, ...requiredEngines])];
  const defaultReleaseRows = macReleasePlan && !values.engines && !engineTrees.size;
  const releaseRows = (comparisons: readonly string[]): string[] => [...new Set(['null', 'zorza', ...comparisons, ...requiredEngines])];
  const defaultGlassRows = new Set(['null', ...glassEngines, ...AA_ENGINES]);
  const selectedFrames = (scene: string): string[] => {
    // The viewer's demo scenes are Zorza's alone: its rows and the floor.
    if (isZorzaOnlyScene(scene)) return engines.filter(engine => engine === 'null' || engineBuild(engine.split(':')[0]) === 'zorza');
    if (!values.engines && isGlass(scene)) return engines.filter(engine => defaultGlassRows.has(engine));
    const plannedEngines = macReleasePlan && MAC_RELEASE_MANIFEST.frameEngines.get(scene);
    if (!plannedEngines) return engines;
    if (defaultReleaseRows) return releaseRows(plannedEngines);
    // Apply the manifest's variants only on their own scenes and only for selected base engines.
    return [...new Set([...engines, ...plannedEngines.filter(engine => engines.includes(engine.split(':')[0]))])];
  };
  const fullResolutions = MAC_RELEASE_MANIFEST.resolutions.map(([width, height]) => `${width}x${height}`).join(',');
  const resolutions = (values.res ?? (quick ? '1920x1080' : fullResolutions)).split(',').map(s => { const [w, h] = s.split('x').map(Number); return { width: w, height: h }; });
  const gateReps = gate ? gate.mode === 'release' ? 9 : 5 : undefined;
  const reps = Number(values.reps ?? gateReps ?? (quick ? 1 : 3));
  const quietWait = Number(values['quiet-wait']);
  if (!Number.isFinite(quietWait) || quietWait < 0) throw new Error('--quiet-wait expects a nonnegative number of seconds');
  if (!values.merge && gateReps && reps !== gateReps) throw new Error(`--gate ${gate?.mode} uses ${gateReps} repetitions`);
  const loadReps = Number(values['load-reps'] ?? (quick && !fullGate ? reps : 9));
  const loadScenes = values['no-load'] ? [] : scenes.filter(isLoadScene);
  const doLoad = loadScenes.length > 0;
  if (doLoad && (!Number.isSafeInteger(loadReps) || loadReps < 1 || (gate?.mode === 'release' && loadReps < 9))) {
    throw new Error(gate?.mode === 'release' ? '--gate release requires at least nine cold launches' : '--load-reps expects a positive integer');
  }
  const everyResolution = values['all-modes-every-res'] || macReleasePlan || (fullGate && gate?.platform === 'darwin');
  const loadResolutions = everyResolution ? resolutions : resolutions.slice(0, 1);
  const frameResolutions = (scene: string): typeof resolutions => everyResolution || !scene.includes(':') ? resolutions : resolutions.slice(0, 1);
  const doKtx2 = loadScenes.includes('load:ktx2');
  const doBundles = scenes.includes('bundle');
  const frameScenes = scenes.filter(s => !isLoadScene(s) && s !== 'bundle');
  const gateCensus = fullGate && (!gate?.columns || gate.columns.includes('gpu-memory'));
  if (values.name !== undefined && values.out !== undefined) throw new Error('Choose one run name with --name or --out.');
  const name = values.name ?? values.out ?? (values.merge ? `merged-${values.merge.replaceAll(',', '+')}` : runTimestamp());
  const retries = Number(values.retries);
  for (const f of values['inject-fault']?.split(',') ?? []) {
    const m = /^(kill-browser|kill-gpu)@(\d+)$/.exec(f);
    if (!m) throw new Error(`--inject-fault: expected kill-browser@N or kill-gpu@N, got ${f}`);
    faults.set(Number(m[2]), m[1]);
  }
  const renderDir = runDirectory(BENCH, name, 'render');
  const shotsDir = join(renderDir, 'shots');

  const checkpointPath = values.checkpoint;
  if (checkpointPath && (!values.strict || process.platform !== 'darwin' || cpus()[0]?.model !== 'Apple M5' ||
    values.suite !== 'render' || !macReleasePlan || doBundles || values.merge || values.probe || values['look-parity'] ||
    values['skip-build'] || values['build-only'] || values['inject-fault'] || values.quick || values['launch-when'] ||
    (!frameScenes.length && !doLoad))) {
    throw new Error('--checkpoint requires a measured strict Mac M5 release render capture with a fresh build');
  }
  if (!checkpointPath && (values['checkpoint-queue-pin'] || values['stop-file'])) throw new Error('Checkpoint controls require --checkpoint');
  if (values['look-parity'] && values.merge) throw new Error('--look-parity captures fresh frames');
  const options = {
    values, gate, webglProfile: webglProfile as WebGlProfile | undefined, quick, frames, fullGate, scenes, hasGlass,
    hasStream, engines, defaultReleaseRows, releaseRows, selectedFrames, resolutions, reps, quietWait, loadReps,
    loadScenes, doLoad, everyResolution, loadResolutions, frameResolutions, doKtx2, doBundles, frameScenes, gateCensus,
    name, retries, renderDir, shotsDir, checkpointPath,
  };
  if (values.merge) return { ...options, suite: 'merge' as const };
  const suite = values.suite ?? (hasGlass || hasPost || hasStream || gate || macReleasePlan || values['look-parity'] || engineTrees.size || doBundles ? 'render' : 'all');
  if (suite !== 'render' && suite !== 'physics' && suite !== 'quality' && suite !== 'all') throw new Error('--suite must be render, physics, quality or all');
  if (engineTrees.size && suite !== 'render' && suite !== 'all') throw new Error('--zorza-tree requires the render suite');
  if (values['zorza-backend'] !== undefined && suite !== 'quality') throw new Error('--zorza-backend applies to the quality suite (a render row names its backend: zorza or zorza-webgl2)');
  if (gate && suite !== 'render' && suite !== 'all') throw new Error('--gate requires the render suite');
  if (values['look-parity'] && (suite !== 'render' || gate)) throw new Error('--look-parity runs the render suite in a separate invocation from --gate');
  if (doBundles && (values['look-parity'] || (suite !== 'render' && suite !== 'all'))) throw new Error('the bundle scene requires render measurements');
  return { ...options, suite };
}

export function printRunPlan(options: BenchOptions): void {
  const { suite, values, engines, scenes, resolutions, reps, quick, frameScenes, selectedFrames } = options;
  // Each suite prints its own plan: the physics and quality suites print theirs when they start.
  if (suite !== 'physics' && suite !== 'quality' && !values['look-parity']) {
    console.log(`bench: engines ${engines.join(', ')}; scenes ${scenes.join(', ')}; ${resolutions.map(r => `${r.width}x${r.height}`).join(', ')}; ${reps} rep(s)${quick ? ' (quick)' : ''}`);
    const variants = frameScenes.flatMap(scene => selectedFrames(scene).filter(engine => !engines.includes(engine)).map(engine => `${engine} on ${scene}`));
    if (variants.length) console.log(`bench: additional frame rows ${variants.join(', ')}`);
  }
}

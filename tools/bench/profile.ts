// `zorzajs profile` in a checkout of the repository (tools/cli.ts): one run of a bench scene, recorded by the engine's
// own trace (zorzajs/devtools) and written as a trace file with the settings and report fields of bench and perf
// (ab-experiment.ts). It records; it does not judge. A run that could not record everything is marked incomplete.
import { mkdir, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readTrace, type TraceFile } from '../../src/devtools/export.ts';
import { ENGINE_ROOT, benchPageUrl } from '../bench-driver/suite-paths.ts';
import { ADAPTER_PROBE } from '../chrome.ts';
import { closeChrome, launchChrome, openPage, waitReady, type Browser } from '../bench-driver/chrome.ts';
import { checkHealth } from '../bench-driver/run-cell.ts';
import { checkScene, known, whole } from './ab-cli.ts';
import { checkSource, withBuilds, type Source } from './ab-builds.ts';
import { BACKENDS, TIERS } from './budget.ts';
import { softwareGlRenderer } from './engines.ts';
import { acquireTimingLock } from './timing-lock.ts';
import type { Revision, Settings, Variant } from './ab-experiment.ts';
import type { RunInputs, RunSample } from './ab-verdict.ts';

/** The `profile` field a profiled trace file carries beside the trace's own. */
export interface ProfileRecord {
  status: 'complete' | 'incomplete';
  reasons: string[];
  settings: Settings;
  revision: Revision;
  machine: Pick<RunInputs, 'browser' | 'adapter'>;
  load: number | null;
  startup: NonNullable<RunSample['startup']>;
  counts: NonNullable<RunSample['counts']>;
}

/** What the browser hands back for one run. */
export interface ProfileMeasured {
  /** `exportTrace` of the run. */
  trace: string;
  inputs: RunInputs;
  load?: number;
  startup: ProfileRecord['startup'];
  counts: ProfileRecord['counts'];
}

/** Records one run of a variant in a browser. */
export type ProfileMeasure = (variant: Variant, settings: Settings) => Promise<ProfileMeasured>;

/** What the arguments of `profile` ask for. */
export interface ProfilePlan {
  settings: Settings;
  out: string;
  /** The baseline to profile as well. */
  compare: string | undefined;
  candidate: string | undefined;
}

/** The help text of `profile`. */
export const profileUsage = (scenes: readonly string[]): string => `Usage: zorzajs profile --scene <id> [options]

Records one run of a bench scene with the engine's trace and writes it as a trace file (zorzajs.trace).

  --out <file>           default trace.json
  --compare <rev>        also record this revision, in <out>.base.json
  --candidate <rev|dir>  record this instead of this checkout's working tree
  --backend webgpu|webgl2  default webgpu      --res <w>x<h>  default 1920x1080
  --quality low|medium|high|ultra  default high
  --warmup <n>           frames before recording, default 180
  --frames <n>           recorded frames, default 300
  --uncapped             no vsync and no frame rate limit
  --allow-software       accept a software adapter (not a hardware result)

Scenes: ${scenes.join(', ')}, with optional parameters such as static10k:merge=0.
Exit status: 0 recorded, 2 usage or set-up error, 4 recorded but incomplete.`;

const OPTIONS = {
  scene: { type: 'string' }, out: { type: 'string' }, compare: { type: 'string' }, candidate: { type: 'string' },
  backend: { type: 'string' }, res: { type: 'string' }, quality: { type: 'string' }, warmup: { type: 'string' },
  frames: { type: 'string' }, uncapped: { type: 'boolean', default: false }, 'allow-software': { type: 'boolean', default: false },
} as const;

/** Reads the command line. Throws an Error that says what to change. */
export function planProfile(args: readonly string[], scenes: readonly string[]): ProfilePlan {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  if (values.scene === undefined) throw new Error('profile needs --scene <id>');
  const size = /^(\d+)x(\d+)$/.exec(values.res ?? '1920x1080');
  if (!size) throw new Error(`--res takes <width>x<height>, got '${values.res}'`);
  const frames = whole(values.frames, 300, 'frames', 31, 4096);
  return {
    settings: {
      scene: checkScene(values.scene, scenes), backend: known(values.backend ?? 'webgpu', 'backend', BACKENDS),
      width: Number(size[1]), height: Number(size[2]), quality: known(values.quality ?? 'high', 'quality', TIERS), pairs: 1,
      warmupFrames: whole(values.warmup, 180, 'warmup', 1, 100000), cpuFrames: frames, gpuFrames: frames, uncapped: values.uncapped,
      hardware: !values['allow-software'],
    },
    out: resolve(values.out ?? 'trace.json'), compare: values.compare, candidate: values.candidate,
  };
}

/** The trace file of one run: the trace with its revision in `meta.build` and the run's record in `profile`. */
export function profileFile(measured: ProfileMeasured, revision: Revision, settings: Settings): { json: string; profile: ProfileRecord } {
  const trace: TraceFile = readTrace(measured.trace);
  const reasons: string[] = [];
  if (settings.hardware && measured.inputs.software) reasons.push('software adapter in a hardware run');
  if (measured.inputs.dynamicResolution) reasons.push('dynamic resolution was on');
  const rows = trace.frames.filter(f => !f.warmup && f.view === 0).length;
  if (rows < settings.cpuFrames) reasons.push(`${rows} of ${settings.cpuFrames} frames were recorded`);
  if (trace.samples.gpu < rows / 2) reasons.push(`GPU time is missing for ${rows - trace.samples.gpu} of ${rows} frames`);
  if (measured.counts.gpuErrors > 0) reasons.push(`${measured.counts.gpuErrors} GPU errors`);
  const { rev, commit, engineHash, workingTree } = revision;
  const profile: ProfileRecord = {
    status: reasons.length ? 'incomplete' : 'complete', reasons, settings,
    revision: { rev, commit, engineHash, workingTree },
    machine: { browser: measured.inputs.browser, adapter: measured.inputs.adapter }, load: measured.load ?? null,
    startup: measured.startup, counts: measured.counts,
  };
  trace.meta.build = `${commit}${workingTree ? '+working-tree' : ''}`;
  trace.meta.sceneHash = settings.scene;
  trace.meta.cameraTrack = 'bench';
  return { json: JSON.stringify({ ...trace, profile }), profile };
}

/** `name.json` → `name.base.json`. */
export const baselinePath = (out: string): string => `${out.replace(/\.json$/, '')}.base.json`;

interface Info {
  drawCalls: number; lateCompiles: number; gpuErrors: number; gpuBufferBytes: number; gpuTextureBytes: number;
  gpuTargetBytes: number; tier: string; backend: string; glRenderer?: string;
  settings: { renderScale: number; post: { dynamicResolution: boolean } };
}

/** Measures in a fresh Chrome, on the pages `withBuilds` serves on `port`. */
export function browserProfile(port: number, signal?: AbortSignal): ProfileMeasure {
  return async (variant, settings) => {
    const { width, height, scene } = settings;
    const engine = `${variant.tree}:${variant.params}`;
    let browser: Browser | undefined;
    const stop = (): void => { browser?.proc.kill('SIGKILL'); };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      browser = await launchChrome(width, height, settings.uncapped, undefined, engine);
      signal?.throwIfAborted();
      const page = await openPage(browser, benchPageUrl(port, engine, scene, width, height), width, height);
      await waitReady(page, 120000);
      const startup = await page.evaluate<ProfileMeasured['startup']>('__bench.setup');
      const adapter = await page.evaluate<{ vendor: string; architecture: string; description: string; fallback: boolean } | null>(ADAPTER_PROBE, 30000);
      await page.evaluate(`__bench.runTo(${settings.warmupFrames})`);
      await page.evaluate(`(async () => {
        const engine = __bench.debug()?.engine;
        if (!engine) throw new Error("this revision's bench adapter cannot hand out its engine: it predates zorzajs profile, so compare it with zorzajs bench");
        const devtools = await import('/trees/${variant.tree}/src/devtools/index.js');
        const trace = devtools.createTrace({ capacity: ${settings.cpuFrames} });
        devtools.attach(engine, trace);
        globalThis.__profile = { devtools, trace };
      })()`, 30000);
      await page.evaluate(`__bench.run(${settings.cpuFrames})`);
      // GPU results arrive some frames after their draws: a paused trace adds no row and still takes them.
      // The results of the frames drawn meanwhile have no row, which is no loss: the counters stay as they were.
      await page.evaluate('__profile.trace.paused = true; __profile.counters = { ...__profile.trace.counters }');
      await page.evaluate('__bench.run(8)');
      await page.evaluate('Object.assign(__profile.trace.counters, __profile.counters)');
      const trace = await page.evaluate<string>('__profile.devtools.exportTrace(__profile.trace)', 30000);
      const info = await page.evaluate<Info>('__bench.adapterInfo()');
      await checkHealth(page, 'after the recording');
      const gl = info.backend === 'webgl2';
      const name = gl ? info.glRenderer ?? '' : adapter ? [adapter.vendor, adapter.architecture, adapter.description].filter(Boolean).join(' ') : '';
      const software = gl ? softwareGlRenderer(info) !== null || !info.glRenderer
        : !adapter || adapter.fallback || /swiftshader|llvmpipe|software/i.test(name);
      return {
        trace, load: loadavg()[0], startup,
        inputs: {
          browser: browser.version, adapter: name, software, backend: info.backend, width, height, quality: info.tier,
          renderScale: info.settings.renderScale, dynamicResolution: info.settings.post.dynamicResolution,
        },
        counts: {
          drawCalls: info.drawCalls, lateCompiles: info.lateCompiles, gpuErrors: info.gpuErrors,
          trackedGpuMiB: (info.gpuBufferBytes + info.gpuTextureBytes + info.gpuTargetBytes) / 2 ** 20,
        },
      };
    } finally {
      signal?.removeEventListener('abort', stop);
      if (browser) await closeChrome(browser);
    }
  };
}

/** Builds the sides, measures each and writes its file. Returns the records, the candidate's last. */
export async function runProfile(plan: ProfilePlan, measureOn: (port: number) => ProfileMeasure,
  builds: typeof withBuilds = withBuilds): Promise<{ file: string; profile: ProfileRecord }[]> {
  const sources: Source[] = [...(plan.compare === undefined ? [] : [{ tree: 'base' as const, from: plan.compare }]),
    { tree: 'candidate', from: plan.candidate }];
  return builds(sources, async ({ port, revisions }) => {
    const measure = measureOn(port), written: { file: string; profile: ProfileRecord }[] = [];
    const params = new URLSearchParams({ backend: plan.settings.backend, tier: plan.settings.quality, timestamps: '1' }).toString();
    for (const { tree } of sources) {
      const file = tree === 'base' ? baselinePath(plan.out) : plan.out;
      const { json, profile } = profileFile(await measure({ tree, params }, plan.settings), revisions[tree]!, plan.settings);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, json);
      written.push({ file, profile });
    }
    return written;
  });
}

/** Runs `zorzajs profile` and returns its exit status. */
export async function runProfileCli(args: readonly string[]): Promise<number> {
  const cancel = new AbortController();
  const interrupt = (): void => cancel.abort(new Error('cancelled'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const { SCENES } = await import(pathToFileURL(join(ENGINE_ROOT, 'bench', 'shared', 'scenes.ts')).href) as { SCENES: readonly string[] };
    if (args.includes('--help') || args.includes('-h')) { console.log(profileUsage(SCENES)); return 0; }
    const plan = planProfile(args, SCENES);
    // Every revision resolves before the first build or launch.
    checkSource(plan.compare);
    checkSource(plan.candidate);
    acquireTimingLock();
    const written = await runProfile(plan, port => browserProfile(port, cancel.signal));
    for (const { file, profile } of written) {
      console.log(`${file}: ${profile.status}, ${profile.revision.commit.slice(0, 12)}${profile.revision.workingTree ? ' (working tree)' : ''}${profile.reasons.map(r => `\n  ${r}`).join('')}`);
    }
    return written.every(w => w.profile.status === 'complete') ? 0 : 4;
  } catch (error) {
    console.error(`zorzajs profile: ${cancel.signal.aborted ? 'cancelled; temporary builds and browsers removed' : (error as Error).message}`);
    return 2;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

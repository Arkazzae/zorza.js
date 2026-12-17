// The 702-probe room against the producer before the tracing core (plan-0.8.0 section 11, "GI room"). The driver
// comes from this checkout; the room, the producer under test and the pre-tracer producer come from the checkouts named
// on the command line, so the same driver measures 0.7.2 and later candidates.
//
//   node bench/gi/pre-tracer.ts check --tree <dir> --baseline <dir> --out <dir>
//   node bench/gi/pre-tracer.ts time  --tree <dir> --baseline <dir> --out <dir> [--rays 192] [--blocks 27] [--deadline <unix s>]
//   node bench/gi/pre-tracer.ts summary --out <dir>
//
// --tree is the checkout under test (its src/gi and bench/gi room); --baseline is a checkout of 7adbd62d, whose src/gi
// is the producer before the tracer. `check` bakes every room state with both, then drives the tree's producer through
// the five changes in three update modes at 128 and 192 rays and requires every field to match a fresh bake bit for bit
// after ten updates of 72 probes. `time` runs blocks of one A/B pair (A = baseline, B = tree; BA on even blocks) and one
// A/A pair, each sample in a fresh process: construction, the first bake, 12 priming bakes and 7 warm bakes. Pairs
// append to timing.jsonl, so a stopped run resumes at its next block; it stops before a block that cannot end before
// --deadline. `summary` judges quiet, equivalent pairs: the median B/A wall ratio of the first bake at most 1.05 and of
// the warm median at most 1.00, with at least nine pairs; the A/A p90 noise is reported beside them.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, hostname, loadavg, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const LIMITS = { first: 1.05, warm: 1.0 } as const;
export const MIN_PAIRS = 9;
export const SCHEDULE = { warmup: 12, samples: 7, timeoutMs: 20_000, quietForeignCores: 1 } as const;
const LAYOUTS = { irradiance: 18, visibility: 12, offsets: 3 } as const;
type Field = keyof typeof LAYOUTS;
type Grid = Record<Field, Float32Array> & { size: readonly number[] };
type Arm = 'A' | 'B';
type Kind = 'AB' | 'AA';

const load = (root: string, path: string) => import(pathToFileURL(resolve(root, path)).href);
const bytes = (a: ArrayBufferView) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
const digests = (grid: Grid) => Object.fromEntries((Object.keys(LAYOUTS) as Field[]).map(name =>
  [name, createHash('sha256').update(bytes(grid[name])).digest('hex')]));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const git = (root: string, args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).stdout?.trim() ?? '';

export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b), i = s.length >> 1;
  return s.length ? (s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2) : NaN;
}

/** Odd blocks run AB then AA, even blocks AA then BA, as the 0.7.2 measurement did. */
export function blockOrder(block: number): [Kind, Arm[]][] {
  return block % 2 ? [['AB', ['A', 'B']], ['AA', ['A', 'A']]] : [['AA', ['A', 'A']], ['AB', ['B', 'A']]];
}

export interface Sample { firstHash: Record<string, string>; finalHash: Record<string, string>;
  first: { wallMs: number; threadCpuMs: number }; warmMedian: { wallMs: number; threadCpuMs: number }; processCpuMs: number }
export interface Launch { arm: Arm; status: number | null; wallMs: number; cpuBusyMs: number; foreignCores: number | null;
  loadBefore: number[]; sample: Sample | null; stderr: string }
export interface Pair { block: number; kind: Kind; sequence: string; at: string; loadBefore: number[]; wallMs: number;
  foreignCores: number; launches: Launch[]; equivalent: boolean; quiet: boolean;
  ratios: { wallMs: { first: number; warm: number }; threadCpuMs: { first: number; warm: number } } | null }

/** Ratios are the second arm of the kind over A (B/A for AB and BA, A2/A1 for AA); below 1 is faster. */
export function judgePair(pair: Omit<Pair, 'equivalent' | 'quiet' | 'ratios'>): Pair {
  const ok = (l?: Launch) => l?.status === 0 && !!l.sample && JSON.stringify(l.sample.firstHash) === JSON.stringify(l.sample.finalHash);
  const a = pair.launches.find(l => l.arm === 'A');
  const b = pair.kind === 'AA' ? pair.launches[1] : pair.launches.find(l => l.arm === 'B');
  const equivalent = pair.launches.length === 2 && ok(a) && ok(b) && JSON.stringify(a!.sample!.firstHash) === JSON.stringify(b!.sample!.firstHash);
  const quiet = equivalent && pair.foreignCores <= SCHEDULE.quietForeignCores
    && pair.launches.every(l => l.foreignCores !== null && l.foreignCores <= SCHEDULE.quietForeignCores);
  const ratio = (key: 'wallMs' | 'threadCpuMs') => ({
    first: b!.sample!.first[key] / a!.sample!.first[key], warm: b!.sample!.warmMedian[key] / a!.sample!.warmMedian[key],
  });
  return { ...pair, equivalent, quiet, ratios: equivalent ? { wallMs: ratio('wallMs'), threadCpuMs: ratio('threadCpuMs') } : null };
}

type Stat = { n: number; median: number; min: number; max: number; faster: number; noiseP90: number };
function stat(ratios: number[]): Stat {
  const noise = ratios.map(r => Math.max(r, 1 / r) - 1).sort((x, y) => x - y);
  return { n: ratios.length, median: median(ratios), min: Math.min(...ratios), max: Math.max(...ratios),
    faster: ratios.filter(r => r < 1).length, noiseP90: noise.length ? noise[Math.ceil(noise.length * 0.9) - 1] : NaN };
}

export function summarize(pairs: readonly Pair[]) {
  const pick = (kind: Kind, quietOnly: boolean) => pairs.filter(p => p.kind === kind && p.equivalent && (!quietOnly || p.quiet));
  const phases = (list: Pair[]) => Object.fromEntries((['wallMs', 'threadCpuMs'] as const).map(clock => [clock,
    { first: stat(list.map(p => p.ratios![clock].first)), warm: stat(list.map(p => p.ratios![clock].warm)) }]));
  const ab = pick('AB', true), aa = pick('AA', true);
  const firstMedian = median(ab.map(p => p.ratios!.wallMs.first)), warmMedian = median(ab.map(p => p.ratios!.wallMs.warm));
  const complete = ab.length >= MIN_PAIRS && aa.length >= MIN_PAIRS;
  const verdict = pairs.some(p => !p.equivalent) ? 'failed: results differ'
    : !complete ? `incomplete: ${ab.length} quiet A/B and ${aa.length} quiet A/A pairs, ${MIN_PAIRS} each needed`
      : firstMedian <= LIMITS.first && warmMedian <= LIMITS.warm ? 'pass' : 'fail';
  return {
    verdict, limits: LIMITS, pairs: pairs.length, notEquivalent: pairs.filter(p => !p.equivalent).length,
    noisy: pairs.filter(p => p.equivalent && !p.quiet).length,
    wall: { first: firstMedian, warm: warmMedian },
    quiet: { ab: phases(ab), aa: phases(aa) }, all: { ab: phases(pick('AB', false)), aa: phases(pick('AA', false)) },
  };
}

// ---------------------------------------------------------------------------
// One sample, in its own process

async function sample(tree: string, producerRoot: string, rays: number): Promise<Sample> {
  const { states } = await load(tree, 'bench/gi/rig.ts');
  const { roomSource } = await load(tree, 'bench/gi/room-source.ts');
  const { createDiffuseGi } = await load(producerRoot, 'src/gi/index.ts');
  const source = roomSource(states[0], rays);
  if (source.size.reduce((a: number, b: number) => a * b) !== 702 || source.bounces) throw new Error('Unexpected room workload');
  const measure = <T>(op: () => T) => {
    const cpu = process.threadCpuUsage(), t = performance.now();
    const result = op();
    const wallMs = performance.now() - t, used = process.threadCpuUsage(cpu);
    return { result, wallMs, threadCpuMs: (used.user + used.system) / 1000 };
  };
  const solver = createDiffuseGi(source);
  const cold = measure(() => solver.bake() as Grid);
  const firstHash = digests(cold.result);
  for (let i = 0; i < SCHEDULE.warmup; i++) solver.bake();
  const warm = Array.from({ length: SCHEDULE.samples }, () => measure(() => solver.bake()));
  const used = process.cpuUsage();
  return {
    firstHash, finalHash: digests(solver.grid as Grid), first: { wallMs: cold.wallMs, threadCpuMs: cold.threadCpuMs },
    warmMedian: { wallMs: median(warm.map(w => w.wallMs)), threadCpuMs: median(warm.map(w => w.threadCpuMs)) },
    processCpuMs: (used.user + used.system) / 1000,
  };
}

// ---------------------------------------------------------------------------
// Correctness: fresh bakes against the baseline, and ten 72-probe updates against fresh bakes

async function check(tree: string, baseline: string) {
  const { roomSource } = await load(tree, 'bench/gi/room-source.ts');
  const { states } = await load(tree, 'bench/gi/rig.ts');
  const { createDiffuseGi, createDynamicDiffuseGi } = await load(tree, 'src/gi/index.ts');
  const old = await load(baseline, 'src/gi/index.ts');
  const budget = 72, total = 702;
  const problems: string[] = [];
  const verify = (ok: boolean, where: string) => { if (!ok) problems.push(where); };
  const same = (a: Grid, b: Grid) => (Object.keys(LAYOUTS) as Field[]).every(f => bytes(a[f]).equals(bytes(b[f])));
  const copy = (grid: Grid): Grid => ({ ...grid, irradiance: grid.irradiance.slice(), visibility: grid.visibility.slice(), offsets: grid.offsets.slice() });
  type State = { name: string; light: unknown; partitionPosition: unknown; shutterPosition: unknown };
  const edit = (producer: any, state: State, previous: State, all: boolean) => {
    if (all || state.light !== previous.light) producer.setLight(0, { kind: 'point', ...(state.light as object) });
    if (all || state.partitionPosition !== previous.partitionPosition) producer.setMeshTransform(5, state.partitionPosition);
    if (all || state.shutterPosition !== previous.shutterPosition) producer.setMeshTransform(6, state.shutterPosition);
  };
  const results = [];
  for (const rays of [128, 192]) {
    const make = (state: State) => roomSource(state, rays);
    const fresh = (states as State[]).map(state => {
      const grid = createDiffuseGi(make(state)).bake() as Grid;
      verify(grid.size.reduce((a, b) => a * b) === total, `size ${rays} ${state.name}`);
      const baked = old.createDiffuseGi(make(state)).bake() as Grid;
      verify(same(grid, baked), `fresh bake against the baseline ${rays} ${state.name}`);
      return { name: state.name, grid, hashes: digests(grid), baselineHashes: digests(baked) };
    });
    const modes = [];
    for (const mode of ['sweep', 'keep', 'dark'] as const) {
      const producer = mode === 'sweep' ? createDiffuseGi(make(states[0])) : createDynamicDiffuseGi({ ...make(states[0]), stale: mode });
      producer.bake();
      verify(same(producer.grid, fresh[0].grid), `initial ${rays} ${mode}`);
      const transitions = [];
      for (let i = 1; i < states.length; i++) {
        const label = `${rays} ${mode} ${states[i].name}`;
        edit(producer, states[i], states[i - 1], mode !== 'sweep');
        const pending = producer.pendingProbes;
        if (mode !== 'sweep') producer.update(0);
        const steps: number[] = [];
        for (let j = 0; j < 10; j++) {
          const step = producer.update(budget);
          verify(step.count <= budget, `budget ${label}`);
          steps.push(step.count);
        }
        const converged = producer.pendingProbes === 0 && same(copy(producer.grid), fresh[i].grid);
        verify(converged, `ten updates against a fresh bake ${label}`);
        verify(steps.reduce((n, c) => n + c, 0) === pending, `solve count ${label}`);
        transitions.push({ state: states[i].name, pending, steps, converged, hashes: digests(producer.grid) });
      }
      modes.push({ mode, transitions });
    }
    results.push({ rays, budget, total, fresh: fresh.map(({ grid, ...info }) => info), modes });
  }
  return { passed: problems.length === 0, problems, results };
}

// ---------------------------------------------------------------------------
// Timing driver

const busy = () => cpus().reduce((sum, { times: t }) => sum + t.user + t.nice + t.sys + t.irq, 0);

function provenance(tree: string, baseline: string) {
  const files = ['bench/gi/rig.ts', 'bench/gi/room-source.ts', 'src/gi/index.ts', 'src/gi/producer.ts'];
  const hash = (root: string, path: string) => existsSync(join(root, path))
    ? createHash('sha256').update(readFileSync(join(root, path))).digest('hex') : null;
  return {
    tree: { root: tree, commit: git(tree, ['rev-parse', 'HEAD']), dirty: git(tree, ['status', '--porcelain', '--untracked-files=no']) !== '',
      files: Object.fromEntries(files.map(f => [f, hash(tree, f)])) },
    baseline: { root: baseline, commit: git(baseline, ['rev-parse', 'HEAD']), files: Object.fromEntries(files.map(f => [f, hash(baseline, f)])) },
    driver: { commit: git(fileURLToPath(new URL('../..', import.meta.url)), ['rev-parse', 'HEAD']) },
    node: process.version, host: hostname(), os: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length,
  };
}

function launch(tree: string, baseline: string, rays: number, arm: Arm): Launch {
  const t = performance.now(), loadBefore = loadavg(), before = busy();
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'sample', '--tree', tree,
    '--producer', arm === 'A' ? baseline : tree, '--rays', String(rays)],
  { encoding: 'utf8', timeout: SCHEDULE.timeoutMs, killSignal: 'SIGKILL' });
  const wallMs = performance.now() - t, cpuBusyMs = busy() - before;
  let parsed: Sample | null = null;
  try { parsed = JSON.parse(child.stdout); } catch { /* stderr is kept below */ }
  return { arm, status: child.status, wallMs, cpuBusyMs, loadBefore,
    foreignCores: parsed ? Math.max(0, cpuBusyMs - parsed.processCpuMs) / wallMs : null, sample: parsed, stderr: (child.stderr ?? '').slice(0, 2000) };
}

export function readPairs(out: string): Pair[] {
  const path = join(out, 'timing.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Pair) : [];
}

/** The last recorded A/B and A/A pair of each block that has both; a block cut short is run again whole. */
export function completePairs(pairs: readonly Pair[]): Pair[] {
  const last = new Map<string, Pair>();
  for (const p of pairs) last.set(`${p.block}|${p.kind}`, p);
  const out: Pair[] = [];
  for (let block = 1; last.has(`${block}|AB`) && last.has(`${block}|AA`); block++) out.push(last.get(`${block}|AB`)!, last.get(`${block}|AA`)!);
  return out;
}

/** The next block to run: the first without both of its pairs. */
export function nextBlock(pairs: readonly Pair[]): number {
  return completePairs(pairs).length / 2 + 1;
}

async function time(tree: string, baseline: string, out: string, rays: number, blocks: number, deadline: number | null) {
  const config = { rays, blocks, ...SCHEDULE, limits: LIMITS, order: 'AB then AA on odd blocks, AA then BA on even blocks' };
  const configPath = join(out, 'timing-config.json');
  const pinned = { ...config, tree: git(tree, ['rev-parse', 'HEAD']), baseline: git(baseline, ['rev-parse', 'HEAD']) };
  if (existsSync(configPath)) {
    const before = JSON.parse(readFileSync(configPath, 'utf8'));
    if (JSON.stringify(before.pinned) !== JSON.stringify(pinned)) throw new Error(`${out} was started with other inputs: ${JSON.stringify(before.pinned)}`);
  } else write(configPath, { pinned, provenance: provenance(tree, baseline) });
  const pairs = readPairs(out);
  let block = nextBlock(pairs);
  const blockMs: number[] = [];
  let stopped = false;
  process.on('SIGTERM', () => { stopped = true; });
  process.on('SIGINT', () => { stopped = true; });
  for (; block <= blocks && !stopped; block++) {
    const estimate = blockMs.length ? Math.max(...blockMs) * 1.5 : 4 * SCHEDULE.timeoutMs;
    if (deadline !== null && Date.now() + estimate > deadline * 1000) { console.log(`stopping before block ${block}: deadline`); break; }
    const started = performance.now();
    for (const [kind, arms] of blockOrder(block)) {
      const beforeBusy = busy(), beforeParent = process.cpuUsage(), t = performance.now(), loadBefore = loadavg();
      const launches = arms.map(arm => launch(tree, baseline, rays, arm));
      const wallMs = performance.now() - t, parent = process.cpuUsage(beforeParent);
      const own = launches.reduce((n, l) => n + (l.sample?.processCpuMs ?? 0), 0) + (parent.user + parent.system) / 1000;
      const pair = judgePair({ block, kind, sequence: arms.join(''), at: new Date().toISOString(), loadBefore, wallMs,
        foreignCores: Math.max(0, (busy() - beforeBusy - own) / wallMs), launches });
      appendFileSync(join(out, 'timing.jsonl'), JSON.stringify(pair) + '\n');
      console.log(JSON.stringify({ block, kind, sequence: pair.sequence, load: loadBefore[0], foreign: Number(pair.foreignCores.toFixed(3)),
        equivalent: pair.equivalent, quiet: pair.quiet, ratios: pair.ratios?.wallMs }));
    }
    blockMs.push(performance.now() - started);
  }
  const done = completePairs(readPairs(out));
  const summary = { ...summarize(done), blocksDone: done.length / 2, blocksPlanned: blocks };
  write(join(out, 'timing-summary.json'), summary);
  return summary;
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({ args: rest, options: {
    tree: { type: 'string' }, baseline: { type: 'string' }, out: { type: 'string' }, producer: { type: 'string' },
    rays: { type: 'string', default: '192' }, blocks: { type: 'string', default: '27' }, deadline: { type: 'string' },
  } });
  const rays = Number(values.rays), blocks = Number(values.blocks);
  if (!Number.isInteger(rays) || rays < 16 || !Number.isInteger(blocks) || blocks < 1) throw new Error('--rays and --blocks expect positive integers');
  const need = (value: string | undefined, name: string): string => {
    if (!value) throw new Error(`pre-tracer ${command}: --${name} is required`);
    return resolve(value);
  };
  if (command === 'sample') {
    process.stdout.write(JSON.stringify(await sample(need(values.tree, 'tree'), need(values.producer, 'producer'), rays)));
  } else if (command === 'check') {
    const out = need(values.out, 'out'); mkdirSync(out, { recursive: true });
    const tree = need(values.tree, 'tree'), baseline = need(values.baseline, 'baseline');
    const result = { provenance: provenance(tree, baseline), ...await check(tree, baseline) };
    write(join(out, 'correctness.json'), result);
    console.log(JSON.stringify({ passed: result.passed, problems: result.problems.slice(0, 20) }));
    if (!result.passed) process.exitCode = 1;
  } else if (command === 'time') {
    const out = need(values.out, 'out'); mkdirSync(out, { recursive: true });
    const summary = await time(need(values.tree, 'tree'), need(values.baseline, 'baseline'), out, rays, blocks,
      values.deadline === undefined ? null : Number(values.deadline));
    console.log(JSON.stringify({ verdict: summary.verdict, wall: summary.wall, blocks: `${summary.blocksDone}/${summary.blocksPlanned}`,
      aaNoiseP90: { first: summary.quiet.aa.wallMs?.first.noiseP90, warm: summary.quiet.aa.wallMs?.warm.noiseP90 } }));
    if (summary.verdict.startsWith('fail')) process.exitCode = 1;
  } else if (command === 'summary') {
    const out = need(values.out, 'out');
    const summary = summarize(completePairs(readPairs(out)));
    write(join(out, 'timing-summary.json'), summary);
    console.log(JSON.stringify(summary, null, 2));
  } else {
    throw new Error('usage: node bench/gi/pre-tracer.ts check|time|summary --tree <dir> --baseline <dir> --out <dir>');
  }
}

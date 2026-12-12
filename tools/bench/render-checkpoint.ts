import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { LaunchMachine } from './machine.ts';
import { get, type Run } from './report.ts';

export interface RenderCell {
  engine: string;
  scene: string;
  width: number;
  height: number;
  rep: number;
  mode?: 'capped' | 'uncapped';
}
export interface CheckpointGroup {
  phase: 'frame' | 'cold';
  rep: number;
  cells: RenderCell[];
}
export interface RenderReference {
  cpu: number;
  gpu: number;
  chrome: { version: string; flags: string[]; cpuList?: string };
  machine: LaunchMachine;
  adapter: { vendor: string; architecture: string; description: string; fallback: boolean };
}
type Validate = (run: Run, cell: RenderCell, reference: RenderReference, clean: boolean) => boolean;
interface ReferenceLimits { cpu: number; gpu: number; foreignCores: number; idleGpu: number; }
interface State {
  version: 1;
  pins: unknown;
  pinsDigest: string;
  plan: string;
  anchor: number;
  references: { at: string; reference: RenderReference }[];
  groups: { digest: string; raw: string; session: number }[];
}

const digest = (raw: string) => createHash('sha256').update(raw).digest('hex');
const positive = (n: unknown): n is number => typeof n === 'number' && n > 0 && Number.isFinite(n);

export async function hashArtifact(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function hashServedTree(root: string): Promise<string> {
  const entries: [string, string][] = [];
  async function walk(path: string): Promise<void> {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
      const file = join(path, entry.name);
      const key = relative(root, file);
      if (key === 'build-info.json' || /^\.engine-trees[/\\][^/\\]+[/\\]build-info\.json$/.test(key)) continue; // Contains a new build timestamp.
      if (key.endsWith('.md')) continue; // The build copies documentation that no page loads.
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) entries.push([key, await hashArtifact(file)]);
      else throw new Error(`Cannot pin non-regular benchmark asset ${file}`);
    }
  }
  await walk(root);
  return digest(JSON.stringify(entries));
}

/** The first reference is immutable. A fresh same-configuration reference is only a compatibility check. */
export function validateReference(anchor: RenderReference, measured: RenderReference, limits: ReferenceLimits): void {
  for (const ref of [anchor, measured]) {
    const m = ref?.machine;
    const foreign = m?.foreignCpu?.cores, idle = m?.idleGpuPercent;
    if (!positive(ref?.cpu) || !positive(ref.gpu) || !ref.chrome?.version || !Array.isArray(ref.chrome.flags) ||
      !ref.adapter || ref.adapter.fallback !== false || m?.platform !== 'darwin' || m.linux || m.limits !== null ||
      typeof foreign !== 'number' || !Number.isFinite(foreign) || foreign < 0 || foreign > limits.foreignCores ||
      typeof idle !== 'number' || !Number.isFinite(idle) || idle < 0 || idle > limits.idleGpu) {
      throw new Error('Missing or unclean benchmark checkpoint calibration');
    }
  }
  if (JSON.stringify(anchor.chrome) !== JSON.stringify(measured.chrome) ||
      JSON.stringify(anchor.adapter) !== JSON.stringify(measured.adapter)) {
    throw new Error('Benchmark checkpoint Chrome or GPU changed');
  }
  const ratio = (a: number, b: number) => Math.max(a, b) / Math.min(a, b);
  if (ratio(anchor.cpu, measured.cpu) > 1 + limits.cpu || ratio(anchor.gpu, measured.gpu) > 1 + limits.gpu) {
    throw new Error('Fresh calibration is incompatible with the benchmark checkpoint reference');
  }
}

function sameCell(run: Run, cell: RenderCell): boolean {
  return run.engine === cell.engine && run.scene === cell.scene && run.width === cell.width &&
    run.height === cell.height && run.rep === cell.rep && run.mode === cell.mode;
}

/** Each eligible repetition retains the scheduled clean cells in order and any replaced attempts in place. */
export function completeGroup(group: CheckpointGroup, runs: readonly Run[], reference: RenderReference, validate: Validate): boolean {
  let index = 0;
  if (!group.cells.length) return false;
  for (const run of runs) {
    const cell = group.cells[index];
    if (!run || !cell || !sameCell(run, cell) || !Array.isArray(run.dirty) || run.ok !== true ||
        run.strictReference?.cpu !== reference.cpu || run.strictReference?.gpu !== reference.gpu) return false;
    if (run.superseded === true) {
      if (run.dirty.length === 0 || !validate(run, cell, reference, false)) return false;
      continue;
    }
    if (run.superseded || run.dirty.length || !validate(run, cell, reference, true)) return false;
    index++;
  }
  return index === group.cells.length;
}

export function completeFrameMetrics(run: Run, gpu: boolean, heap: boolean, census: boolean): boolean {
  const paths = ['cpu.engine.mean', 'cpu.engine.p99', 'cpu.update.mean', 'intervals.msPerFrame', 'intervals.p99', 'intervals.dropped'];
  if (gpu) paths.push('gpu.busy.p50', 'gpu.samples');
  if (heap) paths.push('heap.allocatedBytesPerFrame', 'heap.retainedGrowthBytes', 'heap.before.used', 'heap.gc.minor', 'heap.gc.major', 'heap.gc.gcMs');
  if (gpu && census) paths.push('census.gpuBytes');
  return paths.every(path => Number.isFinite(get(run, path))) && (!gpu || get(run, 'gpu.samples') > 0) &&
    Array.isArray(run.shot?.thumb) && run.shot.thumb.length === 64 * 36 && run.shot.thumb.every(Number.isFinite);
}

export async function openRenderCheckpoint(path: string, pins: unknown, plan: CheckpointGroup[]) {
  const expected = { version: 1 as const, pins, pinsDigest: digest(JSON.stringify(pins)), plan: digest(JSON.stringify(plan)) };
  let saved: State | null = null;
  try {
    saved = JSON.parse(await readFile(path, 'utf8')) as State;
    if (!saved || saved.version !== expected.version || !Object.hasOwn(saved, 'pins') ||
        saved.pinsDigest !== expected.pinsDigest || digest(JSON.stringify(saved.pins)) !== expected.pinsDigest || saved.plan !== expected.plan) {
      throw new Error('Benchmark checkpoint inputs or schedule changed');
    }
    if (!Array.isArray(saved.groups) || saved.groups.length > plan.length ||
      !Array.isArray(saved.references) || !Number.isSafeInteger(saved.anchor) || !saved.references[saved.anchor]) throw new Error('Invalid benchmark checkpoint index');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  async function write(state: State): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(state));
    await rename(temp, path);
  }
  return {
    async begin(fresh: RenderReference, validate: Validate, limits: ReferenceLimits) {
      const state: State = saved ?? { ...expected, anchor: 0, references: [], groups: [] };
      const session = state.references.length;
      // With no accepted timing there is no denominator to preserve.
      if (!state.groups.length) state.anchor = session;
      const anchor = state.references[state.anchor]?.reference ?? fresh;
      for (const { reference } of state.references.slice(state.anchor)) validateReference(anchor, reference, limits);
      validateReference(anchor, fresh, limits);
      let priorSession = state.anchor;
      const groups = state.groups.map(({ raw, digest: expectedDigest, session: sampled }, index) => {
        if (!Number.isSafeInteger(sampled) || sampled < priorSession || sampled >= session) {
          throw new Error(`Invalid benchmark checkpoint capture session for group ${index + 1}`);
        }
        priorSession = sampled;
        if (typeof raw !== 'string' || digest(JSON.stringify([sampled, raw])) !== expectedDigest) throw new Error(`Benchmark checkpoint raw digest changed for group ${index + 1}`);
        const runs = JSON.parse(raw) as Run[];
        if (!Array.isArray(runs) || !completeGroup(plan[index], runs, anchor, validate)) {
          throw new Error(`Benchmark checkpoint group ${index + 1} is incomplete or invalid`);
        }
        return runs;
      });
      state.references.push({ at: new Date().toISOString(), reference: fresh });
      await write(state);
      return {
        anchor, groups,
        async commit(index: number, runs: Run[]): Promise<boolean> {
          const group = plan[index];
          if (index !== state.groups.length || !group || !completeGroup(group, runs, anchor, validate)) return false;
          const raw = JSON.stringify(runs);
          state.groups.push({ raw, session, digest: digest(JSON.stringify([session, raw])) });
          await write(state);
          groups.push(runs);
          return true;
        },
        async truncate(index: number): Promise<void> {
          // A later reference minimum can invalidate previously accepted timing.
          state.groups.length = index;
          await write(state);
          groups.length = index;
        },
      };
    },
  };
}

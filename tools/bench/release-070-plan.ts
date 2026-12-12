import { join } from 'node:path';
import { DEFAULT_QUIET_WAIT } from './browser-gate-health.ts';
import { isLoadScene, MAC_RELEASE_MANIFEST } from './gate.ts';
import { stockModes } from './stock-2d.ts';

export interface QualificationRow {
  id: string;
  args: string[];
  report: string;
  kind: 'capture' | 'calibration' | 'release' | 'stepper' | 'safe-area' | 'feature' | 'stock' | 'volume';
}

const MERGES = ['r1', 'r2', 'f2'];
const sceneRow = (phase: string, scene: string): string => `${phase}-${scene.replace(/[^a-z0-9]+/gi, '-')}`;

export function qualificationRows(root: string, name: string, baseline: string): QualificationRow[] {
  const output = join(root, 'bench/.runs', name, 'qualification');
  const render = (part: string) => join(root, 'bench/.runs', part, 'render');
  const baseArgs = ['tools/bench.ts', '--suite', 'render', '--macos-release', '--census', '--strict'];
  const rows: QualificationRow[] = [];
  for (const phase of MERGES) {
    const parts: string[] = [];
    for (const scene of MAC_RELEASE_MANIFEST.scenes) {
      const id = sceneRow(phase, scene);
      const part = `${name}-${id}`;
      parts.push(part);
      const comparisons = MAC_RELEASE_MANIFEST.frameEngines.get(scene) ??
        (scene === 'bundle' ? MAC_RELEASE_MANIFEST.bundleEngines : MAC_RELEASE_MANIFEST.coldEngines);
      const engines = phase === 'r1' ? ['zorza', 'zorza-aa1', 'zorza-aa2', 'zorza-aa3']
        : ['null', 'zorza', ...comparisons, phase === 'r2' ? 'zorza-060' : 'zorza-aa2'];
      rows.push({ id, args: [...baseArgs, ...(phase === 'r2' ? ['--zorza-tree', `zorza-060=${baseline}`] : []), '--scenes', scene, '--engines', engines.join(','), '--reps', phase === 'f2' ? '9' : '5',
        '--load-reps', '9', '--out', part], report: join(render(part), 'report.json'), kind: 'capture' });
    }
    const part = `${name}-${phase}`;
    const gate = phase === 'r1' ? ['--gate', 'calibrate', '--gate-platform', 'darwin']
      : phase === 'f2' ? ['--gate', 'release', '--gate-platform', 'darwin', '--gate-margins', join(render(`${name}-r1`), 'gate-margins.json')]
        : [];
    rows.push({ id: phase, args: ['tools/bench.ts', '--merge', parts.join(','), '--strict', ...gate, '--out', part],
      report: join(render(part), 'report.json'), kind: phase === 'r1' ? 'calibration' : phase === 'f2' ? 'release' : 'capture' });
  }
  function add(id: string, kind: QualificationRow['kind'], script: string, ...args: string[]): void {
    const report = join(output, `${id}.json`);
    rows.push({ id, kind, report, args: [script, ...args, '--out', report] });
  }
  for (const backend of ['webgpu', 'webgl2']) {
    for (const scene of ['surface448', 'surface896', 'patch896', 'atlas1000', 'atlas10000']) {
      add(`stock-paired-${backend}-${scene}`, 'stock', 'bench/render2d/run.ts', '--baseline-root', baseline,
        '--backends', backend, '--cases', scene,
        ...(backend === 'webgpu' ? ['--timestamps'] : []), ...(scene.startsWith('surface') ? ['--profile-upload'] : []));
    }
    for (const key of ['data448', 'data896', 'chunks', 'blend-alpha1000', 'blend-alpha10000', 'blend-mixed1000',
      'blend-mixed10000', 'shapes-debug', 'shapes-flow', 'bloom448', 'bloom896', 'targets', 'hooks', 'cameras']) {
      add(`2d-${backend}-${key}`, 'feature', 'bench/render2d/features.ts', '--backend', backend, '--case', key);
    }
    add(`safe-area-${backend}`, 'safe-area', 'test/tools/gate-safe-area.ts', '--backend', backend);
    for (const key of ['cloud1080', 'cloud1664', 'smoke', 'glass', 'glasshouse', 'pack']) {
      add(`volume-${backend}-${key}`, 'volume', 'bench/volume/run.ts', '--backend', backend, '--case', key,
        ...(key === 'pack' ? ['--pack-stream'] : []));
    }
    for (const tier of ['medium', 'high', 'ultra']) {
      add(`volume-${backend}-shadows-${tier}`, 'volume', 'bench/volume/run.ts', '--backend', backend, '--case', 'shadows', '--tier', tier);
    }
  }
  add('stepper', 'stepper', 'test/tools/gate-stepper.ts');
  for (const key of ['lights4', 'lights16', 'lights64']) add(`volume-webgpu-${key}`, 'volume', 'bench/volume/run.ts', '--backend', 'webgpu', '--case', key);
  return rows;
}

/** Rows a merge reads, which must be complete first: its phase's captures, and for F2 the R1 margins. */
export function qualificationPrerequisites(row: Pick<QualificationRow, 'id'>): string[] {
  if (!MERGES.includes(row.id)) return [];
  return [...MAC_RELEASE_MANIFEST.scenes.map(scene => sceneRow(row.id, scene)), ...(row.id === 'f2' ? ['r1'] : [])];
}

export type KindGroup = '3d' | 'stock' | 'feature' | 'volume' | 'gate';
/** Names accepted by --kinds: 3d covers the captures and their merges, gate the safe-area and stepper traces. */
export const KIND_GROUPS: Readonly<Record<KindGroup, readonly QualificationRow['kind'][]>> = {
  '3d': ['capture', 'calibration', 'release'], stock: ['stock'], feature: ['feature'], volume: ['volume'], gate: ['safe-area', 'stepper'],
};

/**
 * The cheapest decisive rows, cheapest first by estimateLaunches and then in queue order: the 2D feature fixtures,
 * the browser gates and the paired stock 2D rows. The 3D and volume rows stay available through --kinds.
 */
export const SHIP_SET: readonly string[] = [
  // 45 launches each.
  '2d-webgpu-blend-alpha1000', '2d-webgpu-blend-alpha10000', '2d-webgpu-blend-mixed1000', '2d-webgpu-blend-mixed10000',
  '2d-webgpu-bloom448', '2d-webgpu-bloom896', '2d-webgpu-cameras', 'safe-area-webgpu',
  '2d-webgl2-blend-alpha1000', '2d-webgl2-blend-alpha10000', '2d-webgl2-blend-mixed1000', '2d-webgl2-blend-mixed10000',
  '2d-webgl2-bloom448', '2d-webgl2-bloom896', '2d-webgl2-cameras', 'safe-area-webgl2', 'stepper',
  // 54.
  '2d-webgpu-chunks', '2d-webgpu-targets', '2d-webgpu-hooks', '2d-webgl2-chunks', '2d-webgl2-targets', '2d-webgl2-hooks',
  // 63.
  '2d-webgpu-data448', '2d-webgpu-data896', '2d-webgpu-shapes-debug', '2d-webgpu-shapes-flow',
  'stock-paired-webgl2-atlas1000', 'stock-paired-webgl2-atlas10000',
  '2d-webgl2-data448', '2d-webgl2-data896', '2d-webgl2-shapes-debug', '2d-webgl2-shapes-flow',
  // 65 to 75.
  'stock-paired-webgpu-atlas1000', 'stock-paired-webgpu-atlas10000', 'stock-paired-webgl2-surface448', 'stock-paired-webgl2-surface896',
  'stock-paired-webgpu-surface448', 'stock-paired-webgpu-surface896', 'stock-paired-webgl2-patch896', 'stock-paired-webgpu-patch896',
];

/** Repetition groups of the strict 2D, volume and browser gate runners. */
const GROUPS = 9;
/** Comparison lanes beside the four controls of each bench/render2d/features.ts case. A test checks them against the runner. */
export const FEATURE_COMPARATORS: Readonly<Record<string, number>> = {
  chunks: 2, 'chunks-patch': 2, 'shapes-debug': 3, 'shapes-flow': 3, 'blend-alpha1000': 1, 'blend-alpha10000': 1, 'blend-mixed1000': 1,
  'blend-mixed10000': 1, bloom448: 1, bloom896: 1, cameras: 1, hooks: 2, targets: 2, data448: 3, data896: 3,
};

/**
 * Chrome launches a row schedules, from its arguments: measured launches and fixed untimed probes. Dirty retries, quiet
 * waits and a volume quality search beyond its first attempt come on top.
 */
export function estimateLaunches(row: QualificationRow): number {
  const value = (name: string): string => {
    const at = row.args.indexOf(name);
    if (at === -1) throw new Error(`${row.id} has no ${name}`);
    return row.args[at + 1];
  };
  switch (row.args[0]) {
    case 'tools/bench.ts': {
      if (row.args.includes('--merge')) return 0;
      const scene = value('--scenes'), engines = value('--engines').split(','), resolutions = MAC_RELEASE_MANIFEST.resolutions.length;
      if (scene === 'bundle') return 0;
      // The adapter probe and the quiet reference calibration open Chrome before the measured cells.
      return 2 + (isLoadScene(scene)
        ? Number(value('--load-reps')) * engines.filter(engine => !engine.includes(':')).length * resolutions
        : Number(value('--reps')) * engines.length * resolutions * 2); // Capped and uncapped at every resolution.
    }
    case 'bench/render2d/run.ts': {
      const scene = value('--cases');
      const modes: string[] = stockModes(scene, !row.args.includes('--no-pixi'), row.args.includes('--baseline-root'));
      const timestamps = row.args.includes('--timestamps') && value('--backends') === 'webgpu'
        ? modes.filter(mode => ['zorza-a', 'region', 'tag'].includes(mode)).length : 0;
      const profiles = row.args.includes('--profile-upload') && (scene.startsWith('surface') || scene === 'patch896')
        ? modes.filter(mode => ['canvas2d', 'zorza-a', 'region', 'pixi', 'tag'].includes(mode)).length : 0;
      return GROUPS * modes.length + timestamps + profiles;
    }
    case 'bench/render2d/features.ts': {
      const comparators = FEATURE_COMPARATORS[value('--case')];
      if (comparators === undefined) throw new Error(`No comparator count for ${row.id}`);
      return GROUPS * (4 + comparators);
    }
    case 'bench/volume/run.ts': {
      const key = value('--case'), extension = /^(lights|shadows|glass)/.test(key), pack = key === 'pack';
      // Controls a-d and the comparison lane, with the backdrop lane of the base volumes or the panes lane of glass.
      const lanes = 5 + (!extension && !pack || key.startsWith('glass') ? 1 : 0);
      // WebGPU shadows take three probe images, the native comparison and a first Godrays setting, then time a matched Godrays lane.
      if (key === 'shadows' && value('--backend') === 'webgpu') return GROUPS * (lanes + 1) + 5;
      // The base volumes first compare the native image with a slice stack.
      return GROUPS * lanes + (!extension && !pack ? 2 : 0);
    }
    case 'test/tools/gate-safe-area.ts': return GROUPS * 5 * (row.args.includes('--backend') ? 1 : 2);
    case 'test/tools/gate-stepper.ts': return GROUPS * 5;
    default: throw new Error(`No launch estimate for ${row.args[0]}`);
  }
}

export interface RowSelection { rows?: string[]; kinds?: KindGroup[]; shipSet?: true }

/** The canonical selection a queue records with its progress, whatever the order or repetition of the arguments. */
export function parseRowSelection(all: readonly QualificationRow[], options: { rows?: string; kinds?: string; shipSet?: boolean }): RowSelection {
  const list = (text: string, flag: string): Set<string> => {
    const items = text.split(',').map(item => item.trim()).filter(Boolean);
    if (!items.length) throw new Error(`${flag} expects a comma-separated list`);
    return new Set(items);
  };
  const selection: RowSelection = {};
  if (options.shipSet) selection.shipSet = true;
  if (options.kinds !== undefined) {
    const kinds = list(options.kinds, '--kinds'), names = Object.keys(KIND_GROUPS) as KindGroup[];
    const unknown = [...kinds].filter(kind => !(names as string[]).includes(kind));
    if (unknown.length) throw new Error(`--kinds takes ${names.join(', ')}, not ${unknown.join(', ')}`);
    selection.kinds = names.filter(kind => kinds.has(kind));
  }
  if (options.rows !== undefined) {
    const ids = list(options.rows, '--rows');
    const unknown = [...ids].filter(id => !all.some(row => row.id === id));
    if (unknown.length) throw new Error(`Unknown qualification rows: ${unknown.join(', ')}. List them with --plan.`);
    selection.rows = all.filter(row => ids.has(row.id)).map(row => row.id);
  }
  return selection;
}

export function describeSelection(selection: RowSelection | undefined): string {
  const parts = [selection?.shipSet ? '--ship-set' : '', selection?.kinds ? `--kinds ${selection.kinds.join(',')}` : '',
    selection?.rows ? `--rows ${selection.rows.join(',')}` : ''].filter(Boolean);
  return parts.length ? parts.join(' ') : 'every row';
}

/** Rows matching every given filter, in queue order or, for the ship set, cheapest first. */
export function selectQualificationRows(all: readonly QualificationRow[], selection: RowSelection): QualificationRow[] {
  const kinds = selection.kinds?.flatMap(kind => KIND_GROUPS[kind]);
  const chosen = all.filter(row => (!selection.rows || selection.rows.includes(row.id)) && (!kinds || kinds.includes(row.kind)) &&
    (!selection.shipSet || SHIP_SET.includes(row.id)));
  if (selection.shipSet) chosen.sort((a, b) => SHIP_SET.indexOf(a.id) - SHIP_SET.indexOf(b.id));
  if (!chosen.length) throw new Error(`No qualification row matches ${describeSelection(selection)}.`);
  for (const row of chosen) {
    const missing = qualificationPrerequisites(row).filter(id => !chosen.some(other => other.id === id));
    if (missing.length) throw new Error(`${row.id} merges rows outside the selection: ${missing.join(', ')}. Select them too, for example with --kinds 3d.`);
  }
  return chosen;
}

/** A waiting budget controls launch scheduling, not the measured inputs pinned for resume. */
export function qualificationLaunchArgs(row: QualificationRow, quietWait = DEFAULT_QUIET_WAIT): string[] {
  const script = row.args[0];
  const sceneArgument = row.args.indexOf('--scenes');
  const timesRender = script === 'tools/bench.ts' && sceneArgument !== -1 && row.args[sceneArgument + 1] !== 'bundle';
  const timesBrowser = ['bench/render2d/run.ts', 'bench/render2d/features.ts', 'bench/volume/run.ts',
    'test/tools/gate-safe-area.ts', 'test/tools/gate-stepper.ts'].includes(script);
  return timesRender || timesBrowser ? [...row.args, '--quiet-wait', String(quietWait)] : [...row.args];
}

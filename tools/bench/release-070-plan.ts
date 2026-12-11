import { join } from 'node:path';
import { DEFAULT_QUIET_WAIT } from './browser-gate-health.ts';
import { MAC_RELEASE_MANIFEST } from './gate.ts';

export interface QualificationRow {
  id: string;
  args: string[];
  report: string;
  kind: 'capture' | 'calibration' | 'release' | 'stepper' | 'safe-area' | 'feature' | 'stock' | 'volume';
}

export function qualificationRows(root: string, name: string, baseline: string): QualificationRow[] {
  const output = join(root, 'bench/.runs', name, 'qualification');
  const render = (part: string) => join(root, 'bench/.runs', part, 'render');
  const baseArgs = ['tools/bench.ts', '--suite', 'render', '--macos-release', '--census', '--strict'];
  const rows: QualificationRow[] = [];
  for (const phase of ['r1', 'r2', 'f2']) {
    const parts: string[] = [];
    for (const scene of MAC_RELEASE_MANIFEST.scenes) {
      const id = `${phase}-${scene.replace(/[^a-z0-9]+/gi, '-')}`;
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
      for (const [label, engine] of [['v060', baseline], ['candidate', root]]) {
        add(`stock-${label}-${backend}-${scene}`, 'stock', 'bench/render2d/run.ts', '--engine-root', engine,
          '--backends', backend, '--cases', scene,
          ...(backend === 'webgpu' ? ['--timestamps'] : []), ...(scene.startsWith('surface') ? ['--profile-upload'] : []));
      }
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

/** A waiting budget controls launch scheduling, not the measured inputs pinned for resume. */
export function qualificationLaunchArgs(row: QualificationRow, quietWait = DEFAULT_QUIET_WAIT): string[] {
  const script = row.args[0];
  const sceneArgument = row.args.indexOf('--scenes');
  const timesRender = script === 'tools/bench.ts' && sceneArgument !== -1 && row.args[sceneArgument + 1] !== 'bundle';
  const timesBrowser = ['bench/render2d/run.ts', 'bench/render2d/features.ts', 'bench/volume/run.ts',
    'test/tools/gate-safe-area.ts', 'test/tools/gate-stepper.ts'].includes(script);
  return timesRender || timesBrowser ? [...row.args, '--quiet-wait', String(quietWait)] : [...row.args];
}

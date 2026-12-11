import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LOOK_PARITY_TOLERANCE } from '../../bench/quality/look-parity.ts';
import { comparePictures } from '../../bench/quality/metrics.ts';
import { MAC_RELEASE_MANIFEST } from './gate.ts';
import { decodePng } from './png.ts';

interface LaunchInfo {
  backend?: string;
  glRenderer?: string;
  drawCalls?: number;
  pipelines?: number;
  lateCompiles?: number;
  gpuErrors?: number;
  gpuBufferBytes?: number;
  gpuTextureBytes?: number;
  gpuTargetBytes?: number;
}

interface RenderRun {
  source?: string;
  scene: string;
  engine: string;
  engineHash?: string;
  rep: number;
  mode?: string;
  width: number;
  height: number;
  ok: boolean;
  superseded?: boolean;
  dirty?: string[];
  chrome?: { version: string; flags: string[] };
  adapter?: unknown;
  info?: LaunchInfo;
  shot?: { file?: string; frame?: number };
  census?: {
    buffers: number; textures: number; gpuBytes: number | null;
    bufferBytes: number; textureBytes: number; unknownFormats: string[];
    frame?: { frame: number; renderPasses: number; computePasses: number };
  };
}

interface SpriteRun {
  pixelHash: string;
  observedBackend: string;
  drawCalls: number;
  lateCompiles: number;
  gpuErrors: number;
  uploadBytes: number;
  instanceBytes: number | null;
  targetBytes: number;
  chrome: RenderRun['chrome'];
  adapter?: unknown;
  glRenderer?: string;
}
interface SpriteReport {
  revision?: string;
  scenes: { scene: string; backend: string; rows: { mode: string; runs: SpriteRun[] }[] }[];
}

const { values } = parseArgs({ options: {
  render: { type: 'string', multiple: true, default: [] },
  'tag-2d': { type: 'string', multiple: true, default: [] },
  'candidate-2d': { type: 'string', multiple: true, default: [] },
  root: { type: 'string', default: '.' },
} });
if (!values.render.length && !values['tag-2d'].length && !values['candidate-2d'].length) {
  throw new Error('Provide --render raw/runs.json or paired --tag-2d and --candidate-2d render2d reports. --root resolves screenshot paths.');
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

async function readShot(file: string) {
  const png = await readFile(resolve(values.root, file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return png && decodePng(png);
}

function readCensus(run: RenderRun) {
  const { census, info } = run;
  const frame = census?.frame;
  const counts = frame && frame.frame === run.shot?.frame ? frame : null;
  return {
    draws: info?.drawCalls ?? null, pipelines: info?.pipelines ?? null, lateCompiles: info?.lateCompiles ?? null,
    gpuErrors: info?.gpuErrors ?? null,
    reportedBufferBytes: info?.gpuBufferBytes ?? null,
    reportedTextureBytes: info?.gpuTextureBytes ?? null,
    reportedTargetBytes: info?.gpuTargetBytes ?? null,
    renderPasses: counts?.renderPasses ?? null, computePasses: counts?.computePasses ?? null,
    buffers: census?.buffers ?? null, textures: census?.textures ?? null, bytes: census?.gpuBytes ?? null,
    bufferBytes: census?.bufferBytes ?? null, textureBytes: census?.textureBytes ?? null,
    unknownFormats: census?.unknownFormats ?? [],
  };
}

const render = [];
const covered = new Set<string>();
const counted = new Set<string>();
const hashRgb = (rgb: Uint8Array): string => createHash('sha256').update(rgb).digest('hex');
for (const path of values.render) {
  const runs = await readJson<RenderRun[]>(path);
  // At the second release size the capped and uncapped launches write the
  // same filename. Only the last writer can be paired with the surviving PNG.
  const savedShots = new Map(runs.filter(run => run.shot?.file).map(run => [run.shot!.file, run]));
  const pairs = new Map<string, RenderRun[]>();
  for (const run of runs) {
    if (run.superseded || run.scene === 'bundle' || !['zorza', 'zorza-060'].includes(run.engine.split(':')[0])) continue;
    const key = JSON.stringify([run.source, run.scene, run.width, run.height, run.rep, run.mode, run.engine.split(':')[1]]);
    const group = pairs.get(key) ?? [];
    group.push(run);
    pairs.set(key, group);
  }
  for (const group of pairs.values()) {
    const { scene, width, height, rep, mode } = group[0];
    const label = { scene, width, height, rep, mode: mode ?? 'cold', source: group[0].source };
    const tag = group.find(run => run.engine.split(':')[0] === 'zorza-060');
    const candidate = group.find(run => run.engine.split(':')[0] === 'zorza');
    const issues: string[] = [];
    if (!tag || !candidate || group.length !== 2) {
      render.push({ ...label, issues: ['missing or ambiguous revision pair'] });
      continue;
    }
    const backend = tag.info?.backend ?? null;
    if (!tag.ok || !candidate.ok) issues.push('failed launch');
    if (!backend || backend !== candidate.info?.backend || tag.info?.glRenderer !== candidate.info?.glRenderer) {
      issues.push('backend or WebGL renderer mismatch');
    }
    if (!tag.chrome || !candidate.chrome || JSON.stringify(tag.chrome) !== JSON.stringify(candidate.chrome)) {
      issues.push('browser version or flags mismatch');
    }
    if (JSON.stringify(tag.adapter) !== JSON.stringify(candidate.adapter)) issues.push('GPU adapter mismatch');
    if (tag.shot?.frame !== candidate.shot?.frame) issues.push('frame mismatch');
    const before = readCensus(tag);
    const after = readCensus(candidate);
    if (before.gpuErrors || after.gpuErrors) issues.push('reported GPU errors');
    const cell = JSON.stringify([scene, width, height, backend]);
    const missingCensus = Object.entries(before).filter(([field, value]) => value === null ||
      after[field as keyof typeof after] === null).map(([field]) => field);
    const changedCensus = Object.keys(before).filter(field => field !== 'unknownFormats' &&
      !missingCensus.includes(field) && before[field as keyof typeof before] !== after[field as keyof typeof after]);
    if (!issues.length && !missingCensus.length) counted.add(cell);
    const state = {
      backend, chrome: tag.chrome, adapter: tag.adapter, frame: tag.shot?.frame ?? 'first',
      tagHash: tag.engineHash, candidateHash: candidate.engineHash,
      tagDirty: tag.dirty ?? [], candidateDirty: candidate.dirty ?? [],
      tag: before, candidate: after,
      missingCensus, changedCensus,
    };
    const tagFile = tag.shot?.file, candidateFile = candidate.shot?.file;
    if (!tagFile || !candidateFile || savedShots.get(tagFile) !== tag || savedShots.get(candidateFile) !== candidate) {
      issues.push('no distinct saved screenshot for this launch');
    }
    if (issues.length || !tagFile || !candidateFile) {
      render.push({ ...label, ...state, issues });
      continue;
    }
    const [a, b] = await Promise.all([readShot(tagFile), readShot(candidateFile)]);
    if (!a || !b) {
      render.push({ ...label, ...state, issues: ['saved screenshot unavailable under the selected root'] });
      continue;
    }
    if (a.width !== width || a.height !== height || b.width !== width || b.height !== height) {
      render.push({ ...label, ...state, issues: ['screenshot dimensions differ from the launch'] });
      continue;
    }
    const { coveredMad: mean, worstTile: local, max } = comparePictures(a, b);
    const rgb = max === 0 ? 'exact' : mean <= LOOK_PARITY_TOLERANCE.mean && local <= LOOK_PARITY_TOLERANCE.local ? 'within' : 'differs';
    covered.add(cell);
    render.push({ ...label, ...state, rgb, mean, local, max, tagRgb: hashRgb(a.rgb), candidateRgb: hashRgb(b.rgb), issues });
  }
}

async function readSprites(paths: readonly string[]) {
  const output = new Map<string, { revision?: string; runs: SpriteRun[] }>();
  for (const path of paths) {
    const report = await readJson<SpriteReport>(path);
    for (const row of report.scenes) {
      const key = `${row.scene}/${row.backend}`;
      const runs = row.rows.filter(item => /^zorza-[a-d]$/.test(item.mode)).flatMap(item => item.runs);
      if (output.has(key) || !runs.length) throw new Error(`Missing or ambiguous stock 2D launches for ${key}`);
      output.set(key, { revision: report.revision, runs });
    }
  }
  return output;
}

const [tag2d, candidate2d] = await Promise.all([readSprites(values['tag-2d']), readSprites(values['candidate-2d'])]);
function spriteCensus(run: SpriteRun) {
  return {
    rgb: run.pixelHash, backend: run.observedBackend, chrome: run.chrome, adapter: run.adapter, glRenderer: run.glRenderer,
    draws: run.drawCalls, lateCompiles: run.lateCompiles, gpuErrors: run.gpuErrors,
    uploadBytes: run.uploadBytes, instanceBytes: run.instanceBytes, targetBytes: run.targetBytes,
  };
}
const sprites = [];
const coveredSprites = new Set<string>();
for (const key of new Set([...tag2d.keys(), ...candidate2d.keys()])) {
  const tag = tag2d.get(key), candidate = candidate2d.get(key);
  if (!tag || !candidate) {
    sprites.push({ key, issues: ['missing revision pair'] });
    continue;
  }
  const a = tag.runs.map(spriteCensus), b = candidate.runs.map(spriteCensus);
  const issues: string[] = [];
  if (new Set(a.map(run => JSON.stringify(run))).size !== 1 || new Set(b.map(run => JSON.stringify(run))).size !== 1) {
    issues.push('inconsistent launches within a revision');
  }
  const before = a[0], after = b[0];
  const identity = ({ backend, chrome, adapter, glRenderer }: ReturnType<typeof spriteCensus>) =>
    JSON.stringify([backend, chrome, adapter, glRenderer]);
  if (!before.chrome || identity(before) !== identity(after) || key.split('/')[1] !== before.backend) {
    issues.push('browser or renderer mismatch');
  }
  if ([...a, ...b].some(run => !/^[a-f\d]{64}$/.test(run.rgb ?? ''))) issues.push('missing or invalid RGB hash');
  if ([...a, ...b].some(run => run.gpuErrors !== 0 || run.lateCompiles !== 0)) issues.push('GPU errors or late compiles');
  if (!issues.length) coveredSprites.add(key);
  const metrics = ['draws', 'uploadBytes', 'instanceBytes', 'targetBytes'] as const;
  const missingMetrics = metrics.filter(name => !Number.isFinite(before[name]) || !Number.isFinite(after[name]));
  const changedMetrics = metrics.filter(name => !missingMetrics.includes(name) && before[name] !== after[name]);
  sprites.push({ key, tagRevision: tag.revision, candidateRevision: candidate.revision,
    tagLaunches: a.length, candidateLaunches: b.length, tag: before, candidate: after,
    rgb: issues.length ? null : before.rgb === after.rgb ? 'exact' : 'differs', missingMetrics, changedMetrics, issues });
}

function missingReleaseCells(scenes: readonly string[], evidence: ReadonlySet<string>) {
  return scenes.flatMap(scene => MAC_RELEASE_MANIFEST.resolutions.filter(([w, h]) => !evidence.has(JSON.stringify([scene, w, h, 'webgpu'])))
    .map(([width, height]) => ({ scene, width, height })));
}
const missingReleaseImages = missingReleaseCells(MAC_RELEASE_MANIFEST.scenes.filter(scene => scene !== 'bundle'), covered);
const missingReleaseCensus = missingReleaseCells([...MAC_RELEASE_MANIFEST.frameEngines.keys()], counted);
const missingStock2dImages = ['surface448', 'surface896', 'patch896', 'atlas1000', 'atlas10000']
  .flatMap(scene => ['webgpu', 'webgl2'].map(backend => `${scene}/${backend}`))
  .filter(key => !coveredSprites.has(key));
console.log(JSON.stringify({ tolerance: LOOK_PARITY_TOLERANCE, render, sprites,
  missingReleaseImages, missingReleaseCensus, missingStock2dImages }, null, 2));

// The quality suite's result record and its Markdown form. Pure: suite.ts
// fills the record, this turns it into text (test/bench/quality-report.test.ts).

import { BEYOND, DIFFERENCE_GAIN, LIT_LUMA, TILE, type Difference, type TileSums } from './metrics.ts';
import type { SceneSpec } from './fit.ts';
import { describeFog } from './fog.ts';
import { UNSTEADY_LAUNCHES } from './models.ts';
import { GROUP_MARK, MIN_SAMPLE, QUALIFIED_MARK, VERDICTS, type FeatureSummary, type Judgement, type Tolerance } from './verdict.ts';

/** One further launch of an engine marked unsteady (models.ts), proven as the first was. */
export interface FurtherLaunch {
  shot: string;
  hash: string;
  meanLuma: number;
  litFraction: number;
  attempts: number;
  info?: Record<string, unknown>;
}

export interface EngineOutcome {
  /** The launch gave a valid picture. */
  ok: boolean;
  /** Why not: the kind of failure (page-error, device-lost, blank, unstable, timeout, browser-crash, no-pack) and its text. */
  failure?: string;
  error?: string;
  /** Screenshot, as a path from the repository root. */
  shot?: string;
  /** SHA-256 of the picture's RGB bytes (suite.ts pictureHash). */
  hash?: string;
  meanLuma?: number;
  litFraction?: number;
  version?: string;
  /** What the engine or its loader said about the model (Zorza: the pack reader's warnings). */
  warnings: string[];
  /** The adapter's own record of the settings it made. */
  notes: string[];
  /** Launches it took; 1 without a retry. */
  attempts: number;
  info?: Record<string, unknown>;
  /** An engine marked unsteady for the model: its second and third pictures (pictureIds names them). */
  more?: FurtherLaunch[];
}

export interface Comparison extends Omit<Difference, 'tiles'> {
  /** The per-tile sums: in the raw record (raw/models.json), left out of the result file. */
  tiles?: TileSums;
  /** Difference image, as a path from the repository root. */
  image: string;
}

/**
 * The ids of an engine's `count` pictures, as `comparisons` keys them: the engine's own id for its
 * first picture, `<id>#2` and `#3` for the further launches of an unsteady engine.
 */
export const pictureIds = (engine: string, count: number): string[] => Array.from({ length: count }, (_, k) => (k === 0 ? engine : `${engine}#${k + 1}`));

/** A reference picture that differs from the run given with --previous: the distinct hashes each run had. */
export interface PictureChange {
  model: string;
  engine: string;
  before: string[];
  after: string[];
}

/** The reference pictures of this run against an earlier one (suite.ts comparePrevious). */
export interface PreviousRun {
  run: string;
  date: string;
  /** Same models' commit, reference versions and size; otherwise `differences` says what differs and nothing was compared. */
  comparable: boolean;
  differences: string[];
  /** What else differs between the runs (browser, GPU adapter); compared all the same. */
  also: string[];
  /** Reference pictures compared (one per model and reference engine that gave pictures in both runs). */
  compared: number;
  changed: PictureChange[];
}

export interface Licence {
  spdx: string;
  artist?: string;
  owner?: string;
  what?: string;
}

export interface ModelResult {
  name: string;
  /** A case that draws another listed model's file (models.ts `model`): that model. */
  model?: string;
  feature: string;
  reason: string;
  calibration: boolean;
  licences: Licence[];
  pack: { ok: boolean; error?: string; warnings: string[]; bytes?: number };
  /** null when no camera could be fitted (`sceneError` says why); the model is then not drawn. */
  scene: SceneSpec | null;
  sceneError?: string;
  engines: Record<string, EngineOutcome>;
  /**
   * Keyed 'a~b' by picture ids (pictureIds): Zorza against each picture of each reference, and the
   * references against each other, every pair of their pictures.
   */
  comparisons: Record<string, Comparison>;
  /** The tile rule's verdict (verdict.ts judge). */
  verdict: Judgement;
  /** The rule before the disputed tiles (verdict.ts judgeWhole) on the first picture of each engine; absent in runs made before it. */
  before?: Judgement;
  /** The file's `extensionsUsed`. */
  extensionsUsed?: string[];
  /** The engines marked unsteady for this model in models.ts, with what was seen. */
  unsteady?: { engine: string; seen: string }[];
}

export interface QualityMeta {
  date: string;
  name: string;
  machine: { cpu: string; cores: number; memory: number; platform: string; node: string; gpu: { vendor: string; architecture: string; description: string; fallback: boolean } | null };
  chrome: string;
  chromeFlags: string[];
  /** Hash of src/ (the packer's src/pack/ with it), shaders/, tools/pack.ts and tools/pack/: the renderer and the packer the CLI runs are both under test. */
  engineHash: string;
  versions: Record<string, string>;
  assets: { repo: string; commit: string };
  size: { width: number; height: number };
  /** Zorza first, then the references. */
  engines: string[];
  /** The backend Zorza was forced to (--zorza-backend); absent in reports written before the option, which drew on WebGPU. */
  zorzaBackend?: string;
  /** Where this file lies, from the repository root, so its links to the pictures can be relative. */
  reportDir: string;
}

export interface QualityResult {
  meta: QualityMeta;
  tolerance: Tolerance | null;
  models: ModelResult[];
  summary: FeatureSummary[];
  /** The reference pictures against the run given with --previous. */
  previous?: PreviousRun;
}

/** What every engine is given the same. */
export const CONDITIONS: readonly string[] = [
  'the same file: the GLB for the references, the pack tools/pack.ts makes of that GLB for Zorza',
  'camera: fitted in Node to the box of the file\'s POSITION bounds (bench/quality/fit.ts), 30° vertical field of view, the same eye, target and near plane in every engine',
  'lights in the glTF cases: three point lights fitted around the model with Lambert diffuse and glTF falloff. The cases defining an HDR environment or hemisphere use the same source and settings in all engines.',
  'shadows are off. Lights and cameras stored in a GLB are left out.',
  'tone mapping Khronos PBR Neutral at exposure 1, sRGB output, black background, 4× MSAA, device pixel ratio 1, anisotropy 8',
  'animated models: the same animation at the same time in seconds, drawn twice across an animation frame before the picture is taken',
  'Zorza: Scene.clearColor black and output dither off (the benchmark keeps both at their defaults and records them)',
];

/**
 * What the suite could not make the same, and the part of a picture each acts on. Their combined
 * effect is what the two references show between themselves, the tolerance; bench/README.md has
 * the ones measured on their own.
 */
export const NOT_EQUALISED: readonly string[] = [
  'MSAA resolve: Zorza and three.js resolve the HDR samples and tone-map the result; Babylon.js tone-maps every sample in the material and resolves display values. It acts on edge pixels.',
  'Scene colour: Zorza renders into rg11b10ufloat (where the adapter can), three.js into half floats, Babylon.js straight into the 8-bit canvas.',
  'Vertex data: Zorza quantises positions and UVs to 16 bits of the mesh\'s range and normals and tangents to 16-bit octahedral pairs; the references keep the file\'s floats.',
  'Mipmaps: each engine builds its own mip chain. It acts on minified textures.',
  'Multiple-scattering compensation of the specular term: all three engines multiply it by 1 + f0 (1 / E − 1), E the directional albedo of the specular lobe; three.js reads E from a 16×16 half-float table, Babylon.js from a 256×256 8-bit one, Zorza from an analytic fit; with them a white metal reflects 88.8–113.0 %, 98.5–110.6 % and 97.6–99.98 % of uniform light (bench/README.md, computed offline). It acts on rough metals most.',
  'Highlights narrower than a pixel, where the normal varies within it: three.js widens roughness by the geometry normal\'s change across the pixel; Babylon.js\'s widening works on the normal-mapped normal and is switched off; Zorza averages the GGX distribution over the normals the pixel holds, from the geometric normal, and leaves roughness alone (ARCHITECTURE §7). It acts on highlights.',
  'Normal maps on files without tangents: Zorza\'s packer generates unit MikkTSpace tangents, as glTF asks; three.js and Babylon.js build the frame from screen-space derivatives with one shared scale, which keeps the UV layout\'s stretch and flattens a normal map along the stretched axis (README, Known differences). It acts on normal-mapped surfaces with stretched UVs.',
  'Far plane: Zorza\'s projection has none; the references get the fitted far distance.',
  'Culling: off in the references; Zorza\'s chunk and bounding-sphere culling cannot be switched off through its public API.',
  'Blend order: each engine sorts blended surfaces by its own rule.',
  'Animation: each engine samples key frames and skins with its own code, Zorza through src/anim.',
  'Animation pointers (KHR_animation_pointer): three.js 0.187\'s GLTFLoader makes no track for them, so three.js draws their targets at the file\'s static values; Zorza and Babylon.js animate them. The three.js adapter names each channel it left out in its warnings. It acts on the animated material (the heat dome of PotOfCoalsAnimationPointer).',
  'Environment cases share the RGBE source, intensity and yaw. Each engine builds its own diffuse and specular maps and uses its own BRDF integration and roughness-to-mip mapping.',
  'Fog distance (fog cases): three.js takes the view depth, Babylon.js the distance from the camera, which is longer off the view axis (up to 9.5 % in the corners of the frame). The fog formula and colour are equalised (bench/README.md, Fog).',
];

const f = (v: number, d = 2): string => (Number.isFinite(v) ? v.toFixed(d) : v === Infinity ? '∞' : 'n/a');
const pct = (v: number): string => `${(v * 100).toFixed(1)} %`;
const bytes = (v: number): string => (v >= 1 << 20 ? `${(v / (1 << 20)).toFixed(1)} MiB` : v >= 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${v} B`);
/**
 * Table cells must not break the row: backslashes are escaped first, so that the escape before a
 * pipe cannot be cancelled by one already in the text, then pipes; line breaks become spaces.
 */
export const tableCell = (s: string): string => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r\n?|\n/g, ' ');

/**
 * Collapses warnings that differ only in which material, node or index they name, keeping the
 * first-seen order: 29 materials that ignore the same extension are one line with a count.
 */
export function groupWarnings(list: readonly string[]): { text: string; count: number }[] {
  const groups = new Map<string, number>();
  for (const w of list) {
    const key = w.replace(/^\S+\.glb: /, '').replace(/ \('[^']*'\)/g, '').replace(/'[^']*'/g, '\'…\'').replace(/\[\d+\]/g, '[N]');
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return [...groups].map(([text, count]) => ({ text, count }));
}

const warningLines = (list: readonly string[]): string[] => groupWarnings(list).map((g) => (g.count > 1 ? `${g.text} ×${g.count}` : g.text));

export const pairKey = (a: string, b: string): string => `${a}~${b}`;

/** The marks after a verdict: QUALIFIED_MARK for warnings, GROUP_MARK for an agreement through a group. */
const marks = (j: Judgement): string => `${j.qualified ? QUALIFIED_MARK : ''}${j.throughGroups ? GROUP_MARK : ''}`;

export function formatReport(r: QualityResult): string {
  const { meta } = r;
  const [zorza, ...references] = meta.engines;
  const up = meta.reportDir.split('/').filter(Boolean).map(() => '..').join('/');
  const link = (label: string, path: string | undefined): string => (path ? `[${label}](${up}/${path})` : `${label}: none`);
  const short = (id: string): string => id.replace(/-webgpu(?=#|$)/, '');
  const L: string[] = [];

  L.push(`# Quality reference results ${meta.date}`, '');
  const gpu = meta.machine.gpu;
  L.push(`Machine: ${meta.machine.cpu} (${meta.machine.cores} cores, ${bytes(meta.machine.memory)}), ${meta.machine.platform}, Node ${meta.machine.node}. GPU adapter: ${gpu ? `${gpu.description || `${gpu.vendor} ${gpu.architecture}`}${gpu.fallback ? ' (a software adapter)' : ''}` : 'none reported'}. Browser: ${meta.chrome}${meta.chromeFlags.length ? ` with ${meta.chromeFlags.join(' ')}` : ''}.`, '');
  L.push(`Zorza draws on ${meta.zorzaBackend === 'webgl2' ? 'WebGL 2' : 'WebGPU'} (--zorza-backend ${meta.zorzaBackend ?? 'webgpu'}); the references draw on WebGPU.`, '');
  L.push(`Engine tree hash ${meta.engineHash} (src/ + shaders/ + tools/pack.ts + tools/pack/; the packer is src/pack/). Versions: ${Object.entries(meta.versions).map(([k, v]) => `${k} ${v}`).join(', ')}.`, '');
  L.push(`Models: Khronos glTF Sample Assets, ${meta.assets.repo} at commit ${meta.assets.commit}; each model's licence is listed at the end. Pictures: ${meta.size.width}×${meta.size.height}.`, '');
  L.push('Every launch proved it rendered: no lost GPU device, no page error, a lit frame, and the same picture when the moment was drawn and photographed a second time. A launch that failed is retried; a model with a picture missing is never compared as if it had one.', '');

  L.push('## Conditions', '');
  for (const c of CONDITIONS) L.push(`- ${c}`);
  L.push('', 'Not equalised:', '');
  for (const c of NOT_EQUALISED) L.push(`- ${c}`);
  L.push('');

  L.push('## Measures and tolerance', '');
  L.push(`All differences are in display values, 0–255 per channel. **mean**: mean absolute channel difference over the covered pixels (lit, luminance over ${LIT_LUMA}, in at least one of the two pictures). **local**: the highest mean absolute difference of any ${TILE}×${TILE} tile. **>${BEYOND[0]}**, **>${BEYOND[1]}**, **>${BEYOND[2]}**: share of the covered pixels whose largest channel difference exceeds that. **PSNR**: over the whole frame.`, '');
  const t = r.tolerance;
  if (t) {
    L.push(`A pair agrees when its mean is at most **${f(t.mean)}** and its local at most **${f(t.local)}**. These are the largest values the two references (${references.map(short).join(' and ')}) showed between themselves on the calibration models${t.source === 'this run' ? '' : ` of run ${t.source}`}: static models that use only core glTF features, on which both references are right, so that much difference is what two correct renderers have. Nothing is added to them.`, '');
    L.push(`| calibration model | ${references.map(short).join(' vs ')} mean | local |`, '|---|---:|---:|');
    for (const s of t.sample) L.push(`| ${s.model} | ${f(s.mean)}${s.mean === t.mean ? ' (limit)' : ''} | ${f(s.local)}${s.local === t.local ? ' (limit)' : ''} |`);
    L.push('');
  } else {
    L.push(`No tolerance: the run has fewer than ${MIN_SAMPLE} calibration models with both reference pictures, and none was taken from an earlier run (\`--tolerance-from\`). Models are measured but not judged.`, '');
  }
  L.push(`A ${TILE}×${TILE} tile on which the two references differ by more than the local limit is *disputed*, and disputed tiles that touch, corners included, form a group. Outside the groups Zorza is judged against both references. Each group is judged against one reference: of those whose loader handles every extension of the file that can change the picture, the one Zorza is nearer to by the mean over the group (on a tie, the one it is further from by the local); its pixels and tiles count in that reference's mean and local only. Where a reference was launched more than once (unsteady), Zorza's distance to it is the largest over its pictures and the references' distance to each other the smallest over the pairs.`, '');
  L.push(`Verdicts: **agrees** (Zorza is within the tolerance of both references wherever each judges it; ${GROUP_MARK} when that went through a group), **differs** (it is not, against at least one), **reference disagreement** (the references differ from each other by more than the mean limit, or on every covered tile, or on a group that no reference whose loader handles the file's extensions can judge, so the model cannot judge), **not packed** (tools/pack.ts rejected the file), **no picture** (a launch gave no valid picture), **not judged** (the run has no tolerance).`, '');

  const counts = VERDICTS.map((v) => ({ v, n: r.models.filter((m) => m.verdict.overall === v).length })).filter((c) => c.n > 0);
  L.push('## Results', '');
  L.push(`${r.models.length} models: ${counts.map((c) => `${c.n} ${c.v}`).join(', ')}.`, '');
  const pairs: [string, string][] = [...references.map((ref): [string, string] => [zorza, ref]), ...(references.length === 2 ? [[references[0], references[1]] as [string, string]] : [])];
  L.push(`| model | feature | packer | ${pairs.map(([a, b]) => `${short(a)} vs ${short(b)}: mean | local | >${BEYOND[1]} | PSNR`).join(' | ')} | ${references.map((ref) => `against ${short(ref)}`).join(' | ')} | verdict | pictures | differences ×${DIFFERENCE_GAIN} |`);
  L.push(`|---|---|---|${pairs.map(() => '---:|---:|---:|---:|').join('')}${references.map(() => '---|').join('')}---|---|---|`);
  for (const m of r.models) {
    const packer = m.pack.ok
      ? [`packed${m.pack.bytes !== undefined ? ` (${bytes(m.pack.bytes)})` : ''}`, ...warningLines(m.pack.warnings), ...warningLines(m.engines[zorza]?.warnings ?? []).map((w) => `reader: ${w}`)]
      : [`rejected: ${m.pack.error ?? 'no reason given'}`, ...warningLines(m.pack.warnings)];
    const metrics = pairs.map(([a, b]) => {
      const c = m.comparisons[pairKey(a, b)];
      return c ? `${f(c.coveredMad)} | ${f(c.worstTile)} | ${pct(c.beyond[1])} | ${f(c.psnr, 1)}` : '– | – | – | –';
    });
    const shots = meta.engines.map((e) => link(short(e), m.engines[e]?.shot)).join(' ');
    const diffs = pairs.map(([a, b]) => link(`${short(a)}−${short(b)}`, m.comparisons[pairKey(a, b)]?.image)).join(' ');
    L.push(`| ${m.name} | ${m.feature} | ${tableCell(packer.join('<br>'))} | ${metrics.join(' | ')} | ${references.map((ref) => m.verdict.perReference[ref] ?? '–').join(' | ')} | **${m.verdict.overall}**${marks(m.verdict)}${m.verdict.note ? `: ${tableCell(m.verdict.note)}` : ''} | ${shots} | ${diffs} |`);
  }
  L.push('');

  // What the tile rule set aside and what it changed.
  const disputed = r.models.filter((m) => (m.verdict.groups?.length ?? 0) > 0);
  const changed = r.models.filter((m) => m.before && m.before.overall !== m.verdict.overall);
  if (disputed.length || r.models.some((m) => m.before)) {
    L.push('## Disputed tiles', '');
    if (disputed.length) {
      L.push('| model | disputed tiles | groups | share of the covered pixels | judged against | rule before → after |', '|---|---:|---:|---:|---|---|');
      for (const m of disputed) {
        const g = m.verdict.groups ?? [];
        const taken = references.map((ref) => ({ ref, n: g.filter((x) => x.taken === ref).length })).filter((x) => x.n > 0);
        const by = taken.length ? taken.map((x) => `${short(x.ref)} ×${x.n}`).join(', ') : 'none';
        L.push(`| ${m.name} | ${g.reduce((s, x) => s + x.tiles.length, 0)} | ${g.length} | ${pct(g.reduce((s, x) => s + x.share, 0))} | ${by} | ${m.before ? `${m.before.overall} → ` : ''}${m.verdict.overall}${marks(m.verdict)} |`);
      }
      L.push('');
    } else L.push('No tile is disputed in this run.', '');
    if (r.models.some((m) => m.before)) {
      L.push(changed.length
        ? `The tile rule changed ${changed.length} verdict(s) from the rule before it, which judged the whole picture and left a model unjudged wherever the references were further apart than the tolerance on either measure: ${changed.map((m) => `${m.name} (${m.before!.overall} → ${m.verdict.overall}${marks(m.verdict)})`).join(', ')}.`
        : 'The tile rule changed no verdict from the rule before it, which judged the whole picture.', '');
    }
  }

  L.push('## By feature', '');
  const used = VERDICTS.filter((v) => r.summary.some((s) => s.counts[v] > 0));
  L.push(`| feature | models | ${used.join(' | ')} |`, `|---|---:|${used.map(() => '---|').join('')}`);
  for (const s of r.summary) {
    L.push(`| ${s.feature} | ${s.models} | ${used.map((v) => (s.counts[v] ? `${s.counts[v]}: ${s.names[v].join(', ')}` : '–')).join(' | ')} |`);
  }
  L.push('');
  if (r.models.some((m) => m.verdict.qualified)) {
    L.push(`${QUALIFIED_MARK} within the tolerance, with warnings from the packer or the reader about the file. Read them: where a warning says a feature was ignored, the picture does not show the omission beyond the tolerance, and the model is no evidence that the feature works.`, '');
  }
  if (r.models.some((m) => m.verdict.throughGroups)) {
    L.push(`${GROUP_MARK} within the tolerance through one or more groups of disputed tiles, on each of which Zorza was judged against one reference only. It counts for a feature only when the change lists each group, the reference taken and what the two references draw differently there (bench/README.md, Where the references disagree).`, '');
  }

  const p = r.previous;
  if (p) {
    L.push(`## Reference pictures against run ${p.run}`, '');
    if (!p.comparable) L.push(`Not compared: run ${p.run} (${p.date}) differs in ${p.differences.join('; ')}, so its reference pictures need not repeat.`, '');
    else {
      L.push(`${p.changed.length} of the ${p.compared} reference picture(s) drawn in both runs differ from run ${p.run} (${p.date})${p.also.length ? `, which also differs in ${p.also.join('; ')}` : ''}. Pictures are compared by the SHA-256 of their RGB bytes; Zorza's change with the engine and are not compared. A model whose reference picture changed is marked \`unsteady\` for that engine in bench/quality/models.ts, and the suite then launches the engine ${UNSTEADY_LAUNCHES} times for it.`, '');
      if (p.changed.length) {
        L.push('| model | engine | before | now |', '|---|---|---|---|');
        for (const c of p.changed) L.push(`| ${c.model} | ${c.engine} | ${c.before.map((x) => x.slice(0, 12)).join(' ')} | ${c.after.map((x) => x.slice(0, 12)).join(' ')} |`);
        L.push('');
      }
    }
  }

  L.push('## Models', '');
  for (const m of r.models) {
    L.push(`### ${m.name}: ${m.verdict.overall}${marks(m.verdict)}`, '');
    L.push(`${m.feature}${m.calibration ? ' (calibration model)' : ''}: ${m.reason}.`, '');
    if (m.model) L.push(`Draws ${m.model}'s file.`, '');
    if (m.sceneError) L.push(`No camera could be fitted: ${m.sceneError}`, '');
    const scales = m.scene?.copyScales;
    if (m.scene?.copies && scales) {
      L.push(`${m.scene.copies.length} copies side by side, each scaled per axis about the file's origin, then moved: ${m.scene.copies.map((t, k) => `scale (${scales[k].map((v) => f(v)).join(', ')}) by (${t.map((v) => f(v)).join(', ')})`).join('; ')}.`, '');
    } else if (m.scene?.copies) L.push(`${m.scene.copies.length} copies at depth, each moved by ${m.scene.copies.map((t) => `(${t.map((v) => f(v)).join(', ')})`).join(', ')}.`, '');
    if (m.scene?.fog) L.push(`Fog: ${describeFog(m.scene.fog)}.`, '');
    if (m.scene?.ibl) L.push(`HDR environment: ${m.scene.ibl.url}, intensity ${m.scene.ibl.intensity}, yaw ${f(m.scene.ibl.rotation, 3)} radians.`, '');
    if (m.scene?.ambient) L.push(`Hemisphere intensity ${m.scene.ambient.intensity}, sky (${m.scene.ambient.sky.join(', ')}), ground (${m.scene.ambient.ground.join(', ')}), direction (${m.scene.ambient.direction.join(', ')}).`, '');
    if (m.scene?.animation) L.push(`Animation ${m.scene.animation.names.map((n) => `'${n}'`).join(', ')} at ${f(m.scene.animation.time, 3)} s of ${f(m.scene.animation.duration, 3)} s.`, '');
    if (m.extensionsUsed?.length) L.push(`Extensions used: ${m.extensionsUsed.join(', ')}.`, '');
    for (const u of m.unsteady ?? []) L.push(`Unsteady in ${u.engine} (${u.seen}): launched ${1 + (m.engines[u.engine]?.more?.length ?? 0)} time(s) in this run.`, '');
    L.push(m.pack.ok ? `Packer: packed${m.pack.bytes !== undefined ? `, ${bytes(m.pack.bytes)}` : ''}, ${m.pack.warnings.length} warning(s).` : `Packer: rejected. ${m.pack.error ?? ''}`, '');
    for (const w of warningLines(m.pack.warnings)) L.push(`- ${w}`);
    if (m.pack.warnings.length) L.push('');
    for (const e of meta.engines) {
      const o = m.engines[e];
      if (!o) continue;
      const hash = o.hash ? `, hash ${o.hash.slice(0, 12)}` : '';
      const state = o.ok ? `picture ${link(o.shot ?? '', o.shot)}${hash}, mean luminance ${f(o.meanLuma ?? NaN, 1)}, ${pct(o.litFraction ?? NaN)} lit${o.attempts > 1 ? `, after ${o.attempts - 1} failed launch(es)` : ''}` : `no picture (${o.failure ?? 'error'}): ${o.error ?? ''}`;
      L.push(`- ${e}: ${state}`);
      for (const [k, x] of (o.more ?? []).entries()) L.push(`  - launch ${k + 2}: picture ${link(x.shot, x.shot)}, hash ${x.hash.slice(0, 12)}, mean luminance ${f(x.meanLuma, 1)}, ${pct(x.litFraction)} lit${x.attempts > 1 ? `, after ${x.attempts - 1} failed launch(es)` : ''}`);
      for (const w of warningLines(o.warnings)) L.push(`  - ${w}`);
    }
    L.push('');
    const main = pairs.map(([a, b]) => pairKey(a, b)).filter((k) => m.comparisons[k]);
    const keys = [...main, ...Object.keys(m.comparisons).filter((k) => !main.includes(k))];
    if (keys.length) {
      L.push(`| pair | mean | local | at | >${BEYOND[0]} | >${BEYOND[1]} | >${BEYOND[2]} | max | frame mean | RMS | PSNR dB | covered | difference ×${DIFFERENCE_GAIN} |`, '|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
      for (const k of keys) {
        const c = m.comparisons[k];
        const [a, b] = k.split('~');
        L.push(`| ${short(a)} vs ${short(b)} | ${f(c.coveredMad)} | ${f(c.worstTile)} | ${c.worstTileAt.join(', ')} | ${pct(c.beyond[0])} | ${pct(c.beyond[1])} | ${pct(c.beyond[2])} | ${c.max} | ${f(c.mad)} | ${f(c.rmse)} | ${f(c.psnr, 1)} | ${pct(c.covered)} | ${link(c.image, c.image)} |`);
      }
      L.push('');
    }
    const groups = m.verdict.groups ?? [];
    if (groups.length) {
      L.push(`| group | tiles | first tile | references: mean | local | ${references.map((ref) => `Zorza against ${short(ref)}: mean | local`).join(' | ')} | judged against |`);
      L.push(`|---:|---:|---|---:|---:|${references.map(() => '---:|---:|').join('')}---|`);
      for (const [k, g] of groups.entries()) {
        L.push(`| ${k + 1} | ${g.tiles.length} | ${g.first.join(', ')} | ${f(g.references.mean)} | ${f(g.references.local)} | ${references.map((ref) => (g.zorza[ref] ? `${f(g.zorza[ref].mean)} | ${f(g.zorza[ref].local)}` : '– | –')).join(' | ')} | ${g.taken ? short(g.taken) : 'none'} |`);
      }
      L.push('');
    }
    if (m.before) L.push(`Rule before → after: ${m.before.overall} → ${m.verdict.overall}${marks(m.verdict)}.`, '');
    if (m.verdict.note) L.push(`Verdict: ${m.verdict.overall} (${m.verdict.note}).`, '');
  }

  L.push('## Licences', '');
  L.push('The models are not part of this repository; `bench/fetch-models.sh` downloads them. As declared in each model\'s `metadata.json` at the pinned commit:', '');
  for (const m of r.models) {
    L.push(`- ${m.name}: ${m.licences.length ? m.licences.map((l) => `${l.spdx}${l.owner || l.artist ? ` (${l.owner ?? l.artist}${l.what ? `, ${l.what}` : ''})` : ''}`).join('; ') : 'no licence recorded'}`);
  }
  L.push('');
  return L.join('\n');
}

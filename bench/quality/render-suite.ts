import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { runDirectory } from '../../tools/bench/paths.ts';
import {
  judgeLookFrame, judgeRenderFrame, LOOK_PARITY_FRAMES, LOOK_PARITY_TOLERANCE, SPREAD_LABEL, verdictLabel,
  type RenderFrameJudgement, type RenderPictures,
} from './look-parity.ts';
import { judgeShadowFrame, type ShadowJudgement } from './shadows.ts';
import { CHANGE_DICE_MIN, CHANGE_TILE_MIN, CHANGE_TOLERANCE_PX, judgeSwayFrame, type SwayJudgement } from './sway-parity.ts';
import { formatBloomPercent, judgePostFrame, postControlScenes, type PostMeasurements, type ReportedBloomDistance } from './post-parity.ts';
import { comparePictures, type Picture } from './metrics.ts';
import { checkChurnFrame, type ChurnStats } from '../shared/churn.ts';
import type { S5Work } from '../shared/closed-form-particles.ts';
import { particleDepthProbe } from './particle-parity.ts';

const REFERENCES = ['three-webgpu', 'babylon-webgpu'] as const;
type Frame = number | 'first';

interface Page {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  evaluate<T = unknown>(expression: string): Promise<T>;
}

interface RenderParityOptions {
  name: string;
  root: string;
  benchDir: string;
  width: number;
  height: number;
  scenes: string[];
  candidates: string[];
  retries: number;
  candidateHashes: Record<string, string>;
  versions: Record<string, string>;
  helpers: {
    startServer(): Promise<{ port: number; close(): Promise<void> }>;
    /** `engine`: the row the browser runs (its Chrome flags may differ: tools/bench/engines.ts). */
    launchChrome(width: number, height: number, uncapped: boolean, engine?: string): Promise<any>;
    closeChrome(browser: any): Promise<void>;
    openPage(browser: any, url: string, width: number, height: number): Promise<Page>;
    waitReady(page: Page, timeoutMs: number): Promise<void>;
    checkHealth(page: Page, where: string): Promise<Record<string, unknown>>;
    decodePng(data: Buffer): Picture;
    pageUrl(engine: string, scene: string, port: number): string;
  };
}

interface CapturedFrame {
  path: string;
  picture: Picture;
  churn?: ChurnStats;
  particle?: S5Work;
  rewind?: { path: string; max: number; work?: ChurnStats; particle?: S5Work };
}
interface Capture { frames: Map<Frame, CapturedFrame>; error?: string; attempts: number }
interface ParityCell extends RenderFrameJudgement {
  scene: string;
  frame: Frame;
  images: Record<string, string | null>;
  captureErrors: Record<string, string>;
  attempts: Record<string, number>;
  shadow?: ShadowJudgement['shadow'];
  change?: SwayJudgement['change'];
  controlImages?: Record<string, string | null>;
  controls?: Record<string, Record<string, string | null>>;
  post?: PostMeasurements;
  churn?: Record<string, { work: ChurnStats; rewind?: CapturedFrame['rewind'] } | null>;
  particles?: Record<string, { work: S5Work; rewind?: CapturedFrame['rewind']; depth?: ReturnType<typeof particleDepthProbe> } | null>;
}

export async function runRenderParity(options: RenderParityOptions): Promise<{ passed: boolean; cells: number }> {
  const { width, height, helpers: h } = options;
  const candidates = options.candidates;
  const engines = [...candidates, ...REFERENCES];
  const scenes = new Set(options.scenes.flatMap(scene => scene === 'particles' ? [scene, 'particles:wall=shifted'] : [scene]));
  const resultsDir = runDirectory(options.benchDir, options.name, 'look-parity');
  const shotsDir = join(resultsDir, 'shots');
  await mkdir(resultsDir, { recursive: true });
  console.log(`look parity: ${scenes.size} scene(s) × ${engines.join(', ')} at ${width}×${height}`);

  const server = await h.startServer();
  const allCells = new Map(candidates.map(candidate => [candidate, [] as ParityCell[]]));
  const versions = new Set<string>();
  const capture = async (engine: string, scene: string, frames: readonly Frame[]): Promise<Capture> => {
    let error = '';
    for (let attempt = 1; attempt <= options.retries + 1; attempt++) {
      let browser: Awaited<ReturnType<typeof h.launchChrome>> | undefined;
      try {
        browser = await h.launchChrome(width, height, false, engine);
        const page = await h.openPage(browser, h.pageUrl(engine, scene, server.port), width, height);
        await h.waitReady(page, 300000);
        const images = new Map<Frame, CapturedFrame>();
        const [sceneName, query] = scene.split(':');
        const isChurn = sceneName === 'churn';
        const sceneParams = new URLSearchParams(query);
        const isS5 = sceneName === 'particles';
        const soft = sceneParams.get('soft') !== '0';
        const opticalDiagnostic = sceneName === 'post' && (sceneParams.get('point') === '1' || sceneParams.get('optics') === 'shared');
        const take = async (frame: Frame, restored = false): Promise<CapturedFrame> => {
          const result = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { x: 0, y: 0, width, height, scale: 1 } });
          const health = await h.checkHealth(page, `after parity frame ${frame}`);
          if (Number(health.gpuErrors) > 0) throw new Error(String(health.lastGpuError ?? 'GPU validation failed'));
          const png = Buffer.from(result.data, 'base64');
          const picture = h.decodePng(png);
          if (picture.width !== width || picture.height !== height) throw new Error(`captured ${picture.width}×${picture.height}, expected ${width}×${height}`);
          const churn = isChurn && typeof frame === 'number' ? await page.evaluate<ChurnStats>('__bench.adapterInfo().churn') : undefined;
          if (isChurn && typeof frame === 'number') checkChurnFrame(churn, frame, restored);
          const particle = isS5 && typeof frame === 'number' ? await page.evaluate<S5Work>(`__bench.verifyS5(${frame}, ${soft})`) : undefined;
          const suffix = restored ? '-replay' : '';
          const path = join(shotsDir, scene.replace(/[^a-zA-Z0-9._-]+/g, '_'), `${engine.replace(/[^a-zA-Z0-9._-]+/g, '_')}-${frame}${suffix}.png`);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, png);
          return { path: relative(options.root, path), picture, churn, particle };
        };
        for (const frame of frames) {
          if (frame !== 'first') await page.evaluate(`__bench.${opticalDiagnostic ? 'renderAt' : 'runTo'}(${frame})`);
          images.set(frame, await take(frame));
        }
        if ((isChurn || isS5) && typeof frames[0] === 'number') {
          const first = images.get(frames[0])!;
          await page.evaluate(`__bench.renderAt(${frames[0]})`);
          const restored = await take(frames[0], true);
          const diff = comparePictures(first.picture, restored.picture);
          if (diff.max > 1) throw new Error(`${scene}: frame ${frames[0]} replay differs by ${diff.max} RGB levels`);
          first.rewind = { path: restored.path, max: diff.max, work: restored.churn, particle: restored.particle };
        }
        if (browser.version) versions.add(browser.version);
        return { frames: images, attempts: attempt };
      } catch (reason) {
        error = (reason instanceof Error ? reason.message : String(reason)).slice(0, 1000);
        console.log(`look parity: ${engine} ${scene} launch ${attempt} failed (${error.split('\n')[0]})`);
      } finally {
        if (browser) await h.closeChrome(browser);
      }
    }
    return { frames: new Map(), error, attempts: options.retries + 1 };
  };

  try {
    for (const scene of scenes) {
      const frames: readonly Frame[] = scene === 'load' || scene === 'load:ktx2' ? ['first'] : LOOK_PARITY_FRAMES;
      const post = postControlScenes(scene);
      const [baseScene, variants] = scene.split(':');
      const params = new URLSearchParams(variants);
      // S1 and S16 (sway) judge their shadows against the same frame with the shadow maps off.
      let shadowsOff: string | null = null;
      if ((baseScene === 'shadows' || baseScene === 'sway') && params.get('shadows') !== '0') {
        const off = new URLSearchParams(params);
        off.set('shadows', '0');
        shadowsOff = `${baseScene}:${off}`;
      }
      // S16 judges how the deformation moves the shadows against the same frames without it (sway-parity.ts).
      let hookOff: string | null = null, hookOffShadowsOff: string | null = null;
      if (baseScene === 'sway' && shadowsOff && params.get('hook') !== '0') {
        const still = new URLSearchParams(params);
        still.set('hook', '0');
        hookOff = `sway:${still}`;
        still.set('shadows', '0');
        hookOffShadowsOff = `sway:${still}`;
      }
      const shifted = params.get('wall') === 'shifted';
      let softOff: string | null = null;
      if (baseScene === 'particles' && params.get('soft') !== '0') {
        params.set('soft', '0');
        softOff = `particles:${params}`;
      }
      const referenceCaptures = new Map<string, [Capture, Capture]>();
      for (const path of new Set([scene, shadowsOff, hookOff, hookOffShadowsOff, softOff, post?.off, post?.bloom, post?.dof])) {
        if (path) referenceCaptures.set(path, [await capture(REFERENCES[0], path, frames), await capture(REFERENCES[1], path, frames)]);
      }
      for (const candidate of candidates) {
        const rows = [candidate, ...REFERENCES];
        const captures = new Map<string, [Capture, Capture, Capture]>();
        for (const [path, [three, babylon]] of referenceCaptures) captures.set(path, [await capture(candidate, path, frames), three, babylon]);
        const [tested, three, babylon] = captures.get(scene)!;
        const captureErrors: ParityCell['captureErrors'] = {};
        for (const [path, variants] of captures) {
          variants.forEach((row, i) => { if (row.error) captureErrors[path === scene ? rows[i] : `${path}/${rows[i]}`] = row.error; });
        }
        for (const frame of frames) {
          const frameAt = (path: string) => captures.get(path)!.map(row => row.frames.get(frame));
          const pictures = (path: string): RenderPictures => {
            const [a, b, c] = frameAt(path);
            return [a?.picture ?? null, b?.picture ?? null, c?.picture ?? null];
          };
          const images = (path: string): Record<string, string | null> =>
            Object.fromEntries(frameAt(path).map((shot, i) => [rows[i], shot?.path ?? null]));
          const on = pictures(scene);
          let result = post && frame !== 'first'
            ? judgePostFrame(on, pictures(post.off), post.bloom ? pictures(post.bloom) : null, post.dof ? pictures(post.dof) : null, frame)
            : hookOff && hookOffShadowsOff && shadowsOff ? judgeSwayFrame(on, pictures(shadowsOff), pictures(hookOff), pictures(hookOffShadowsOff))
            : shadowsOff ? judgeShadowFrame(on, pictures(shadowsOff)) : judgeLookFrame(...on);
          const controls = post ? Object.fromEntries(
            Object.entries(post).flatMap(([effect, path]) => path ? [[effect, images(path)]] : [])) : softOff ? { depthOff: images(softOff) }
            : hookOff && hookOffShadowsOff ? { hookOff: images(hookOff), hookOffShadowsOff: images(hookOffShadowsOff) } : undefined;
          const churn = scene.split(':')[0] === 'churn' ? Object.fromEntries(frameAt(scene).map((shot, i) =>
            [rows[i], shot?.churn ? { work: shot.churn, rewind: shot.rewind } : null])) : undefined;
          const softProbes = softOff && typeof frame === 'number' ? on.map((pic, i) => {
            const hard = pictures(softOff)[i];
            return pic && hard ? particleDepthProbe(pic, hard, frame, shifted) : null;
          }) : undefined;
          const particles = baseScene === 'particles' ? Object.fromEntries(frameAt(scene).map((shot, i) =>
            [rows[i], shot?.particle ? { work: shot.particle, rewind: shot.rewind, depth: softProbes?.[i] ?? undefined } : null])) : undefined;
          if (softOff && result.verdict === 'agrees') {
            // The depth-off control is judged without the spread rule, and a verdict it or the probes replace is not a spread verdict.
            const hard = judgeRenderFrame(...pictures(softOff));
            if (hard.verdict !== 'agrees') result = { ...hard, note: `depth-off control: ${hard.note}` };
            else if (!softProbes?.every(probe => probe?.passed)) {
              const referenceMiss = !softProbes?.[1]?.passed || !softProbes?.[2]?.passed;
              const note = shifted ? 'particle fade did not follow the depth panel' : 'soft particle did not fade against the depth wall';
              result = { verdict: referenceMiss ? 'reference disagreement' : 'differs', note, distances: result.distances };
            }
          }
          allCells.get(candidate)!.push({
            scene, frame, ...result,
            images: images(scene), ...(controls ? { controls } : {}), ...(churn ? { churn } : {}), ...(particles ? { particles } : {}),
            ...(shadowsOff ? { controlImages: images(shadowsOff) } : {}),
            captureErrors, attempts: { [candidate]: tested.attempts, 'three-webgpu': three.attempts, 'babylon-webgpu': babylon.attempts },
          });
          console.log(`look parity: ${candidate} ${scene} frame ${frame} ${verdictLabel(result)}`);
        }
      }
    }
  } finally { await server.close(); }

  let allPassed = true, count = 0;
  for (const [candidate, cells] of allCells) {
    const passed = cells.length > 0 && cells.every(cell => cell.verdict === 'agrees');
    const qualifyingResolution = width === 1920 && height === 1080;
    // Frames whose references missed a limit against each other and that were judged by their spread (look-parity.ts
    // judgeLookFrame, shadows.ts): `withinSpread` counts those that passed that way, so `passed` never hides them.
    const spreadCells = cells.filter(cell => cell.spread);
    const report = { engineHash: options.candidateHashes[candidate], candidate, width, height, browser: [...versions], versions: options.versions,
      qualifyingResolution, passed, withinSpread: spreadCells.filter(cell => cell.verdict === 'agrees').length, tolerance: LOOK_PARITY_TOLERANCE, cells };
    const suffix = candidates.length === 1 ? '' : '-' + encodeURIComponent(candidate);
    const path = join(resultsDir, 'report' + suffix);
    await writeFile(path + '.json', JSON.stringify(report, null, 2) + '\n');
    const dist = (distance: { mean: number; local: number } | null): string => distance ? `${distance.mean.toFixed(2)} / ${distance.local.toFixed(2)}` : '—';
    const shadowRows = cells.filter(cell => cell.shadow);
    const changeRows = cells.filter(cell => cell.change);
    const agreement = (c: NonNullable<ParityCell['change']>['three']): string =>
      `${(100 * c.tolerantDice).toFixed(1)}% / ${c.tileCorrelation.toFixed(3)}`;
    const postCells = cells.filter(cell => cell.controls && !cell.particles && !cell.change);
    await writeFile(path + '.md', [
      '# Render look parity', '',
      `Frame size ${width}×${height}. Mean tolerance ${LOOK_PARITY_TOLERANCE.mean} and local tolerance ${LOOK_PARITY_TOLERANCE.local}.`,
      qualifyingResolution ? 'Release resolution.' : 'Diagnostic resolution.', '',
      `| Scene | Frame | ${candidate} ↔ three.js | ${candidate} ↔ Babylon.js | References | Verdict |`,
      '|---|---:|---:|---:|---:|---|',
      ...cells.map(cell => `| ${cell.scene} | ${cell.frame} | ${dist(cell.distances.three)} | ${dist(cell.distances.babylon)} | ${dist(cell.distances.references)} | ${verdictLabel(cell)} |`),
      ...(spreadCells.length ? ['',
        `Judged by the references' spread: three.js and Babylon.js missed a limit against each other on these frames. On what they miss, ${candidate} may be no further from either than they are from each other; on the rest the fixed limits stand. A pass is "${SPREAD_LABEL}", not a plain one.`, '',
        ...spreadCells.map(cell => `- ${cell.scene} frame ${cell.frame}: ${cell.note}`),
      ] : []),
      ...(shadowRows.length ? ['', 'Shadow-mask agreement over pixels visible in both controls.', '',
        '| Frame | Candidate and three.js | Candidate and Babylon.js | References |', '|---:|---:|---:|---:|',
        ...shadowRows.map(({ frame, shadow }) => `| ${frame} | ${(100 * shadow!.three.agreement).toFixed(2)}% | ${(100 * shadow!.babylon.agreement).toFixed(2)}% | ${(100 * shadow!.references.agreement).toFixed(2)}% |`),
      ] : []),
      ...(changeRows.length ? ['', `How the deformation changes the shadows (sway against hook=0): Dice within ${CHANGE_TOLERANCE_PX} px / correlation of per-tile change shares; the gate is ${100 * CHANGE_DICE_MIN}% / ${CHANGE_TILE_MIN}, the shadow-mask agreement above is reported only.`, '',
        '| Frame | Candidate and three.js | Candidate and Babylon.js | References | Changed px (candidate / three.js / Babylon.js) |', '|---:|---:|---:|---:|---:|',
        ...changeRows.map(({ frame, change }) => `| ${frame} | ${agreement(change!.three)} | ${agreement(change!.babylon)} | ${agreement(change!.references)} | ${change!.three.changed[0]} / ${change!.three.changed[1]} / ${change!.babylon.changed[1]} |`),
      ] : []),
      '',
      ...(postCells.length ? [
        '## Post-processing controls', '',
        'The main table shows the effects-off distances. The rows below compare bloom-only and depth-of-field-only against that frame.', '',
        '| Scene | Frame | Bloom candidate overall / ring | Bloom refs overall / ring | DoF near / far widths (px, candidate / three / Babylon) | Result |',
        '|---|---:|---|---|---|---|',
        ...postCells.map(cell => {
          const bloom = cell.post?.bloom, dof = cell.post?.dof;
          const percentages = (p: ReportedBloomDistance): string =>
            `${formatBloomPercent(p.overallPercent)} / ${formatBloomPercent(p.worstRingPercent)}`;
          const widths = (xs: number[]): string => xs.map(x => x.toFixed(2)).join(' / ');
          return `| ${cell.scene} | ${cell.frame} | ${bloom ? percentages(bloom) : '—'} | ${bloom ? percentages(bloom.references) : '—'} | ${dof ? `near ${widths(dof.nearPx)} and far ${widths(dof.farPx)}` : '—'} | ${cell.note || cell.verdict} |`;
        }),
        '',
      ] : []),
    ].join('\n'));
    console.log(`look parity: wrote ${relative(options.root, path)}.json and .md`);
    allPassed &&= passed;
    count += cells.length;
  }
  return { passed: allPassed && count > 0, cells: count };
}

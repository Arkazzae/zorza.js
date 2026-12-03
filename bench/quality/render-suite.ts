import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { judgeRenderFrame, LOOK_PARITY_FRAMES, LOOK_PARITY_TOLERANCE, type RenderFrameJudgement, type RenderPictures } from './look-parity.ts';
import { judgeShadowFrame, type ShadowJudgement } from './shadows.ts';
import type { Picture } from './metrics.ts';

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
    launchChrome(width: number, height: number, uncapped: boolean): Promise<any>;
    closeChrome(browser: any): Promise<void>;
    openPage(browser: any, url: string, width: number, height: number): Promise<Page>;
    waitReady(page: Page, timeoutMs: number): Promise<void>;
    checkHealth(page: Page, where: string): Promise<Record<string, unknown>>;
    decodePng(data: Buffer): Picture;
    pageUrl(engine: string, scene: string, port: number): string;
  };
}

interface CapturedFrame { path: string; picture: Picture }
interface Capture { frames: Map<Frame, CapturedFrame>; error?: string; attempts: number }
interface ParityCell extends RenderFrameJudgement {
  scene: string;
  frame: Frame;
  images: Record<string, string | null>;
  captureErrors: Record<string, string>;
  attempts: Record<string, number>;
  shadow?: ShadowJudgement['shadow'];
  controlImages?: Record<string, string | null>;
}

export async function runRenderParity(options: RenderParityOptions): Promise<{ passed: boolean; cells: number }> {
  const { width, height, helpers: h } = options;
  const candidates = options.candidates;
  const engines = [...candidates, ...REFERENCES];
  const resultsDir = join(options.benchDir, 'results');
  const shotsDir = join(options.benchDir, '.shots', options.name + '-look-parity');
  await mkdir(resultsDir, { recursive: true });
  console.log(`look parity: ${options.scenes.length} scene(s) × ${engines.join(', ')} at ${width}×${height}`);

  const server = await h.startServer();
  const allCells = new Map(candidates.map(candidate => [candidate, [] as ParityCell[]]));
  const versions = new Set<string>();
  const capture = async (engine: string, scene: string, frames: readonly Frame[]): Promise<Capture> => {
    let error = '';
    for (let attempt = 1; attempt <= options.retries + 1; attempt++) {
      let browser: Awaited<ReturnType<typeof h.launchChrome>> | undefined;
      try {
        browser = await h.launchChrome(width, height, false);
        const page = await h.openPage(browser, h.pageUrl(engine, scene, server.port), width, height);
        await h.waitReady(page, 300000);
        const images = new Map<Frame, CapturedFrame>();
        for (const frame of frames) {
          if (frame !== 'first') await page.evaluate(`__bench.runTo(${frame})`);
          const result = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { x: 0, y: 0, width, height, scale: 1 } });
          const health = await h.checkHealth(page, `after parity frame ${frame}`);
          if (Number(health.gpuErrors) > 0) throw new Error(String(health.lastGpuError ?? 'GPU validation failed'));
          const png = Buffer.from(result.data, 'base64');
          const picture = h.decodePng(png);
          if (picture.width !== width || picture.height !== height) throw new Error(`captured ${picture.width}×${picture.height}, expected ${width}×${height}`);
          const path = join(shotsDir, scene.replace(/[^a-zA-Z0-9._-]+/g, '_'), `${engine.replace(/[^a-zA-Z0-9._-]+/g, '_')}-${frame}.png`);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, png);
          images.set(frame, { path: relative(options.root, path), picture });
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
    for (const scene of options.scenes) {
      const frames: readonly Frame[] = scene === 'load' || scene === 'load:ktx2' ? ['first'] : LOOK_PARITY_FRAMES;
      const three = await capture(REFERENCES[0], scene, frames);
      const babylon = await capture(REFERENCES[1], scene, frames);
      const control = scene === 'shadows' ? 'shadows:shadows=0' : null;
      const threeOff = control ? await capture(REFERENCES[0], control, frames) : null;
      const babylonOff = control ? await capture(REFERENCES[1], control, frames) : null;
      for (const candidate of candidates) {
        const tested = await capture(candidate, scene, frames);
        const testedOff = control ? await capture(candidate, control, frames) : null;
        for (const frame of frames) {
          const a = tested.frames.get(frame), b = three.frames.get(frame), c = babylon.frames.get(frame);
          const on: RenderPictures = [a?.picture ?? null, b?.picture ?? null, c?.picture ?? null];
          const off = [testedOff?.frames.get(frame), threeOff?.frames.get(frame), babylonOff?.frames.get(frame)] as const;
          const result = control ? judgeShadowFrame(on, [off[0]?.picture ?? null, off[1]?.picture ?? null, off[2]?.picture ?? null])
            : judgeRenderFrame(...on);
          const captureErrors: ParityCell['captureErrors'] = {};
          if (tested.error) captureErrors[candidate] = tested.error;
          if (three.error) captureErrors['three-webgpu'] = three.error;
          if (babylon.error) captureErrors['babylon-webgpu'] = babylon.error;
          if (testedOff?.error) captureErrors[`${candidate} (unshadowed)`] = testedOff.error;
          if (threeOff?.error) captureErrors['three-webgpu (unshadowed)'] = threeOff.error;
          if (babylonOff?.error) captureErrors['babylon-webgpu (unshadowed)'] = babylonOff.error;
          allCells.get(candidate)!.push({
            scene, frame, ...result,
            images: { [candidate]: a?.path ?? null, 'three-webgpu': b?.path ?? null, 'babylon-webgpu': c?.path ?? null },
            ...(control ? { controlImages: { [candidate]: off[0]?.path ?? null, 'three-webgpu': off[1]?.path ?? null, 'babylon-webgpu': off[2]?.path ?? null } } : {}),
            captureErrors, attempts: { [candidate]: tested.attempts, 'three-webgpu': three.attempts, 'babylon-webgpu': babylon.attempts },
          });
          console.log(`look parity: ${candidate} ${scene} frame ${frame} ${result.verdict}`);
        }
      }
    }
  } finally { await server.close(); }

  let allPassed = true, count = 0;
  for (const [candidate, cells] of allCells) {
    const passed = cells.length > 0 && cells.every(cell => cell.verdict === 'agrees');
    const qualifyingResolution = width === 1920 && height === 1080;
    const report = { engineHash: options.candidateHashes[candidate], candidate, width, height, browser: [...versions], versions: options.versions,
      qualifyingResolution, passed, tolerance: LOOK_PARITY_TOLERANCE, cells };
    const suffix = candidates.length === 1 ? '' : '-' + encodeURIComponent(candidate);
    const path = join(resultsDir, options.name + suffix + '-look-parity');
    await writeFile(path + '.json', JSON.stringify(report, null, 2) + '\n');
    const dist = (distance: { mean: number; local: number } | null): string => distance ? `${distance.mean.toFixed(2)} / ${distance.local.toFixed(2)}` : '—';
    const shadowRows = cells.filter(cell => cell.shadow);
    await writeFile(path + '.md', [
      '# Render look parity', '',
      `Frame size ${width}×${height}. Mean tolerance ${LOOK_PARITY_TOLERANCE.mean} and local tolerance ${LOOK_PARITY_TOLERANCE.local}.`,
      qualifyingResolution ? 'Release resolution.' : 'Diagnostic resolution.', '',
      `| Scene | Frame | ${candidate} ↔ three.js | ${candidate} ↔ Babylon.js | References | Verdict |`,
      '|---|---:|---:|---:|---:|---|',
      ...cells.map(cell => `| ${cell.scene} | ${cell.frame} | ${dist(cell.distances.three)} | ${dist(cell.distances.babylon)} | ${dist(cell.distances.references)} | ${cell.verdict} |`),
      ...(shadowRows.length ? ['', 'Shadow-mask agreement over pixels visible in both controls.', '',
        '| Frame | Candidate and three.js | Candidate and Babylon.js | References |', '|---:|---:|---:|---:|',
        ...shadowRows.map(({ frame, shadow }) => `| ${frame} | ${(100 * shadow!.three.agreement).toFixed(2)}% | ${(100 * shadow!.babylon.agreement).toFixed(2)}% | ${(100 * shadow!.references.agreement).toFixed(2)}% |`),
      ] : []),
      '',
    ].join('\n'));
    console.log(`look parity: wrote ${relative(options.root, path)}.json and .md`);
    allPassed &&= passed;
    count += cells.length;
  }
  return { passed: allPassed && count > 0, cells: count };
}

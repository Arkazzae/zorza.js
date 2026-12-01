// Quality page: ?engine=zorza|three-webgpu|babylon-webgpu|three-webgl&w=1280&h=960
// One engine, one model, one still picture. Exposes globalThis.__quality for
// bench/quality/suite.ts:
//   ready, error, engine, version, canvas   state after the engine started
//   load(url, scene) → Promise<info>        the model under the driver's camera and lights
//   renderAt(time)   → Promise              the picture at that moment of the animation
//   health()         → device loss and GPU errors so far (bench/harness/health.ts)
//   info()           → the adapter's warnings and notes

import { installHealthWatch } from '../harness/health.ts';
import type { QualityAdapter, QualityInfo } from './adapter.ts';
import type { SceneSpec } from './fit.ts';

// Before any engine module is loaded, so every device the engine creates is watched.
const health = installHealthWatch();

const MODULES: Record<string, string> = {
  zorza: './adapters/zorza.js',
  'three-webgpu': '../bundles/quality-three-webgpu.js',
  'babylon-webgpu': '../bundles/quality-babylon-webgpu.js',
  // Not a reference: drawn only when a run names it with --references (suite.ts OTHER_QUALITY_ENGINES).
  'three-webgl': '../bundles/quality-three-webgl.js',
};

const params = new URLSearchParams(location.search);
const engineId = params.get('engine') ?? 'zorza';
const width = Number(params.get('w') ?? 1280), height = Number(params.get('h') ?? 960);

let adapter: QualityAdapter;
const frame = (): Promise<number> => new Promise((ok) => requestAnimationFrame(ok));

const quality = {
  ready: false,
  error: null as string | null,
  engine: engineId,
  version: '',
  canvas: { width: 0, height: 0 },
  async load(url: string, scene: SceneSpec): Promise<QualityInfo> {
    await adapter.load(new URL(url, location.href).href, scene);
    return adapter.info();
  },
  /**
   * Draws the moment twice, each inside its own animation frame, and waits for the GPU: an engine
   * may apply part of a frame's state once per animation frame (three.js's WebGPU skinning does,
   * bench/README.md), and a canvas is presented at the end of the frame it was drawn in.
   */
  async renderAt(time: number): Promise<void> {
    for (let i = 0; i < 2; i++) {
      await frame();
      adapter.render(time);
    }
    await adapter.flush();
    await frame();
  },
  health: () => ({ ...health }),
  info: (): QualityInfo | null => (adapter ? adapter.info() : null),
};
(globalThis as unknown as { __quality: typeof quality }).__quality = quality;

async function main(): Promise<void> {
  const path = MODULES[engineId];
  if (!path) throw new Error(`unknown engine ${engineId} (have ${Object.keys(MODULES).join(', ')})`);
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.width = width;
  canvas.height = height;
  const mod = await import(path) as { createAdapter(): QualityAdapter };
  adapter = mod.createAdapter();
  await adapter.init(canvas, width, height);
  quality.version = adapter.version;
  quality.canvas = { width: canvas.width, height: canvas.height };
  quality.ready = true;
}

main().catch((e: unknown) => {
  quality.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  console.error(quality.error);
});

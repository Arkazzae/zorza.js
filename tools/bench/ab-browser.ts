// Measures one run of a paired experiment: a fresh Chrome loads the bench page of one side, warms up to a fixed frame,
// records a CPU and frame-interval window and then a GPU timer window over the frames that follow, and renders the
// warm-up frame again to prove the scene was drawn. Clocks, seeds and camera are functions of the frame index in the
// harness (bench/harness/main.ts); the Zorza adapter turns dynamic resolution off.
import { loadavg } from 'node:os';
import { ADAPTER_PROBE } from '../chrome.ts';
import { closeChrome, launchChrome, openPage, screenshot, waitReady, type Browser } from '../bench-driver/chrome.ts';
import { checkHealth } from '../bench-driver/run-cell.ts';
import { benchPageUrl } from '../bench-driver/suite-paths.ts';
import { softwareGlRenderer } from './engines.ts';
import type { Measure, Settings, Variant } from './ab-experiment.ts';

interface Window_ { update: number[]; sync: number[]; render: number[]; stamps: number[]; gpu: { span: number[] } | null }
interface Info {
  drawCalls: number; lateCompiles: number; gpuErrors: number; gpuBufferBytes: number; gpuTextureBytes: number;
  gpuTargetBytes: number; tier: string; backend: string; glRenderer?: string;
  settings: { renderScale: number; post: { dynamicResolution: boolean } };
}

/** Share of lit pixels under which a frame counts as blank. */
const MIN_LIT = 0.02;

export function browserMeasure(port: number, signal: AbortSignal | undefined): Measure {
  return async (variant: Variant, settings: Settings) => {
    const { width, height, scene } = settings;
    const engine = `${variant.tree}:${variant.params}`;
    let browser: Browser | undefined;
    // A cancelled run does not wait for the page: the browser goes, and the pending evaluation fails.
    const stop = (): void => { browser?.proc.kill('SIGKILL'); };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      browser = await launchChrome(width, height, settings.uncapped, undefined, engine);
      signal?.throwIfAborted();
      const page = await openPage(browser, benchPageUrl(port, engine, scene, width, height), width, height);
      await waitReady(page, 120000);
      const startup = await page.evaluate<{ initMs: number; buildMs: number; firstFrameMs: number }>('__bench.setup');
      const canvas = await page.evaluate<{ width: number; height: number }>('__bench.canvas');
      if (canvas.width !== width || canvas.height !== height) throw new Error(`canvas is ${canvas.width}x${canvas.height}, not ${width}x${height}`);
      const adapter = await page.evaluate<{ vendor: string; architecture: string; description: string; fallback: boolean } | null>(ADAPTER_PROBE, 30000);
      await page.evaluate(`__bench.runTo(${settings.warmupFrames})`);
      const cpu = await page.evaluate<Window_>(`__bench.run(${settings.cpuFrames})`);
      const gpu = await page.evaluate<Window_>(`__bench.run(${settings.gpuFrames}, { gpu: true })`);
      const info = await page.evaluate<Info>('__bench.adapterInfo()');
      // A second replay of the warm-up pose, outside the timed windows.
      await page.evaluate(`__bench.renderAt(${settings.warmupFrames})`);
      const shot = await screenshot(page, width, height, null);
      const health = await checkHealth(page, 'after the windows');
      if (shot.litFraction < MIN_LIT) throw new Error('blank frame');
      const gl = info.backend === 'webgl2';
      const name = gl ? info.glRenderer ?? '' : adapter ? [adapter.vendor, adapter.architecture, adapter.description].filter(Boolean).join(' ') : '';
      const software = gl ? softwareGlRenderer(info) !== null || !info.glRenderer
        : !adapter || adapter.fallback || /swiftshader|llvmpipe|software/i.test(name);
      return {
        ok: true, load: loadavg()[0], startup, requested: { cpu: settings.cpuFrames, gpu: settings.gpuFrames },
        inputs: {
          browser: browser.version, adapter: name, software, backend: info.backend, width, height, quality: info.tier,
          renderScale: info.settings.renderScale, dynamicResolution: info.settings.post.dynamicResolution,
        },
        frames: {
          // Engine CPU: the adapter's sync and render. The scene's own update is the same arithmetic on both sides.
          cpu: cpu.sync.map((ms, i) => ms + cpu.render[i]),
          interval: cpu.stamps.slice(1).map((t, i) => t - cpu.stamps[i]),
          gpu: gpu.gpu && gpu.gpu.span.length ? gpu.gpu.span : null,
        },
        counts: {
          drawCalls: info.drawCalls, lateCompiles: info.lateCompiles, gpuErrors: Math.max(info.gpuErrors, Number(health.gpuErrors)),
          trackedGpuMiB: (info.gpuBufferBytes + info.gpuTextureBytes + info.gpuTargetBytes) / 2 ** 20,
        },
      };
    } finally {
      signal?.removeEventListener('abort', stop);
      if (browser) await closeChrome(browser);
    }
  };
}

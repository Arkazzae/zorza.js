// Which Chrome the tools start, and how. Shared by tools/shot.ts and tools/bench.ts.
//
//   CHROME           the browser binary, or a wrapper script (default: Chrome's usual place on this platform)
//   CHROME_FLAGS     extra flags, separated by spaces
//   CHROME_HEADLESS  0 starts Chrome with a window instead of --headless=new, for a wrapper that brings its own display
//
// macOS needs none of them: plain --headless=new renders on the Metal adapter.
//
// Linux needs all three. Measured with Chrome 148 on an NVIDIA RTX 4070 SUPER (driver 615):
// headless Chrome has no WebGPU adapter without flags. With --enable-unsafe-webgpu
// --enable-features=Vulkan --use-angle=vulkan it has only SwiftShader, a software adapter whose
// timings say nothing about the machine. Adding --use-vulkan=native --disable-vulkan-surface gives
// the real adapter, but the canvas is never composited: screenshots show a transparent rectangle.
// Chrome with a window inside a headless gamescope session gets the real adapter and the real
// picture, and puts nothing on the desktop: tools/chrome-gamescope.sh (CONTRIBUTING.md). Where gamescope
// isn't packaged, tools/chrome-xvfb.sh gives the same on a private Xvfb display (Mesa presents by a CPU
// copy there; docs/development/gpu-testing.md).
import { existsSync } from 'node:fs';

const USUAL: Record<string, readonly string[]> = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  linux: ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
};
const usual = USUAL[process.platform] ?? USUAL.linux;

export const CHROME: string = process.env.CHROME ?? usual.find(p => existsSync(p)) ?? usual[0];
export const CHROME_FLAGS: readonly string[] = (process.env.CHROME_FLAGS ?? '').split(' ').filter(f => f !== '');
export const CHROME_HEADLESS: boolean = process.env.CHROME_HEADLESS !== '0';

/**
 * Evaluated in a page: the adapter a high-performance request returns, or null without WebGPU.
 * `fallback` marks a software adapter; a run on one measures the CPU rasteriser, not the GPU.
 */
export const ADAPTER_PROBE = `(async () => {
  if (!navigator.gpu) return null;
  const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!a) return null;
  const i = a.info ?? {};
  return { vendor: i.vendor ?? '', architecture: i.architecture ?? '', description: i.description ?? '', fallback: !!(i.isFallbackAdapter ?? a.isFallbackAdapter) };
})()`;

/**
 * Chrome without a frame limit, for a run whose card time is measured. At 60 frames a second of a few milliseconds the
 * card idles, its driver lowers the clock, and the same frame reads several times longer.
 */
export const UNCAPPED_FLAGS: readonly string[] = ['--disable-gpu-vsync', '--disable-frame-rate-limit'];

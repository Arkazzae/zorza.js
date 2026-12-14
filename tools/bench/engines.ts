// Bench engine ids that are not bundles of their own (plan-0.6.0 milestone 11): rows that run the Zorza bundle on a
// forced backend, the WebGL rows of every engine (their Chrome needs GL-backed ANGLE on Linux), and the scenes only
// Zorza draws.

/** Zorza rows on a forced backend: the engine id and the page parameter that selects the backend. */
export const ZORZA_BACKEND_ROWS: Readonly<Record<string, 'webgl2'>> = { 'zorza-webgl2': 'webgl2' };

/** Whether `engine` (without its `:` parameters) is a Zorza row on a forced backend. */
export function isZorzaBackendRow(engine: string): boolean {
  return Object.hasOwn(ZORZA_BACKEND_ROWS, engine.split(':')[0]);
}

/** The page parameters a Zorza backend row adds to its URL ('' for any other engine). */
export function zorzaBackendParams(engine: string): string {
  const base = engine.split(':')[0];
  return Object.hasOwn(ZORZA_BACKEND_ROWS, base) ? `backend=${ZORZA_BACKEND_ROWS[base]}` : '';
}

/** Engines that draw through WebGL 2. */
const GL_ENGINES = new Set(['three-webgl', 'babylon-webgl', 'playcanvas-webgl', ...Object.keys(ZORZA_BACKEND_ROWS)]);

export function isGlEngine(engine: string): boolean {
  return GL_ENGINES.has(engine.split(':')[0]);
}

/**
 * Chrome's flags for one launch of `engine`. On Linux, `--use-angle=vulkan` (what Vulkan WebGPU needs) leaves no WebGL
 * context (docs/development/gpu-testing.md), so a WebGL row's launch takes GL-backed ANGLE instead: every launch is a
 * separate browser, so the two kinds of rows never share one. The explicit h3 profile preserves Vulkan for
 * every row because Xvfb's GL renderer on that host is llvmpipe.
 */
export function chromeFlagsFor(engine: string | undefined, flags: readonly string[], platform: string, preserveAngle = false): string[] {
  if (preserveAngle || platform !== 'linux' || engine === undefined || !isGlEngine(engine)) return [...flags];
  return flags.map((f) => (f === '--use-angle=vulkan' ? '--use-angle=gl' : f));
}

/** Read the context of the canvas that just drew frame zero, before any timed window. */
export const WEBGL_RENDERER_PROBE = `(() => {
  const gl = document.getElementById('c')?.getContext('webgl2');
  const debug = gl?.getExtension('WEBGL_debug_renderer_info');
  return debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null;
})()`;

/**
 * Why a launch drew WebGL on a software rasteriser (null: it did not, or the adapter did not say): `info` is the
 * adapter's info at start, whose `glRenderer` a WebGL row records (WEBGL_debug_renderer_info). As a software WebGPU
 * adapter stops a run, a WebGL row on llvmpipe, softpipe or SwiftShader measures the CPU, not the GPU: under Xvfb,
 * ANGLE's GL backend gets Mesa's software GLX.
 */
export function softwareGlRenderer(info: unknown): string | null {
  const r = (info as { glRenderer?: unknown } | null)?.glRenderer;
  return typeof r === 'string' && /llvmpipe|softpipe|swiftshader|software/i.test(r) ? r : null;
}

/** Scenes that only Zorza draws (with the `null` floor): the viewer's own demo scenes. */
export function isZorzaOnlyScene(scene: string): boolean {
  return scene.split(':')[0] === 'viewer-materials';
}

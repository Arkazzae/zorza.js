// What a start needs of WebGL 2 before any of its code is loaded: asking the canvas for its context, the text for a
// missing one, and naming a software renderer (the support query). The context's record and everything after it
// (gl.ts) come with the WebGL 2 renderer's module, so a WebGPU start downloads none of it (backend.ts openBackend).

const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe/i;

/** Whether a renderer string names a software rasterizer. */
export function isSoftwareRenderer(renderer: string): boolean {
  return SOFTWARE.test(renderer);
}

/** Why a webgl2 context could not be had on this canvas, for an error message. */
export const NO_WEBGL2 = 'The browser gave no WebGL 2 context: it may not support WebGL 2, have it switched off or ' +
  'blocklisted for this GPU, or the canvas may already hold a context of another type (a canvas keeps the first ' +
  'context type it was asked for; use a fresh canvas).';

/**
 * Binds `canvas` to a webgl2 context with the given attributes. Returns null when the browser gives none (the
 * canvas is then unchanged, unless it already held a webgl2 context, which is returned as is).
 */
export function acquireGl(canvas: HTMLCanvasElement | OffscreenCanvas, attributes: WebGLContextAttributes): WebGL2RenderingContext | null {
  // Something that is not a canvas (no getContext) gives no context, as a browser without WebGL 2 does.
  if (typeof (canvas as { getContext?: unknown }).getContext !== 'function') return null;
  return canvas.getContext('webgl2', attributes) as WebGL2RenderingContext | null;
}

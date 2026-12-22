// The diagnostic views of zorzajs/devtools: what each one is, and what a recorded one holds. Plain data.

/**
 * - `overdraw`: fragments per pixel.
 * - `triangleDensity`: triangles per pixel, averaged over square tiles.
 * - `lightCount`: local lights the forward shader walks at the visible surface.
 * - `shaderComplexity`: material texture samples the visible surface's pipeline declares (a static estimate).
 * - `mipLevel`: the base colour mip level inferred from the visible surface's UV derivatives.
 * - `motion`: the velocity target, in pixels, and where the temporal history is rejected.
 */
export type DiagnosticKind = 'overdraw' | 'triangleDensity' | 'lightCount' | 'shaderComplexity' | 'mipLevel' | 'motion';

/** What each view counts and leaves out, shown with every picture. */
export const DIAGNOSTICS: Readonly<Record<DiagnosticKind, { readonly unit: string; readonly counts: string }>> = {
  overdraw: {
    unit: 'fragments per pixel',
    counts: 'Every fragment each draw of the main scene pass rasterizes, one sample per pixel. Hidden fragments are included unless the view was opened with hidden: false, which keeps the fragments that pass the depth test in draw order. Alpha-masked fragments are counted as if kept. Shadow, depth and post passes are not counted.',
  },
  triangleDensity: {
    unit: 'triangles per pixel',
    counts: 'The submitted vertices of the main scene pass, drawn as points and averaged over a tile: triangles = points / 3. Front, back and hidden triangles are included; vertices outside the view are not.',
  },
  lightCount: {
    unit: 'local lights',
    counts: 'The point and spot lights the forward shader walks for the visible surface: the lights of its cluster, or all local lights without a cluster grid (always on WebGL 2). Hidden surfaces are not included.',
  },
  shaderComplexity: {
    unit: 'material texture samples (static estimate)',
    counts: 'A static estimate from the pipeline variant of the visible surface: the material textures it declares. It is not a measured cost. Confirm a cost with a timed experiment.',
  },
  mipLevel: {
    unit: 'mip level (inferred)',
    counts: 'The base colour level inferred from the UV derivatives of the visible surface. Sampler bias and anisotropic filtering, which reads finer levels, are not modelled. Surfaces without a base colour map are blank.',
  },
  motion: {
    unit: 'pixels per frame',
    counts: 'The velocity target of the temporal resolve: current minus previous position in pixels of the scene target, y down. Background pixels hold 0, as the resolve reprojects them itself.',
  },
};

/** Options of `Diagnostics.open`. */
export interface DiagnosticOptions {
  /** `overdraw`: count fragments that the depth test would reject too. @default true */
  hidden?: boolean;
  /** `triangleDensity`: side of the averaging tile in pixels. @default 16 */
  tile?: number;
}

/** The temporal history of a recorded view. */
export interface HistoryState {
  /** The whole frame started the history afresh. */
  reset: boolean;
  /** Why: a ViewRecord reason for a view of a list, 'cut' or 'reset' for a single camera, 'none' when kept. */
  reason: string;
  /** The reactive mask, which arrives with a later feature. */
  reactive: null;
  /** Depth disocclusion of camera views: decided in the resolve shader alone, so not listed here. */
  depthRejected: null;
}

/** One view's picture of a diagnostic. */
export interface DiagnosticImage {
  kind: DiagnosticKind;
  /** View index of a view list; 0 for a single camera. */
  view: number;
  width: number;
  height: number;
  /** One number a pixel, rows from the top; NaN where the view has nothing to say. `motion`: the length in pixels. */
  values: Float32Array;
  unit: string;
  counts: string;
  /** `shaderComplexity`: the pipelines seen and their estimate. */
  pipelines?: { label: string; value: number }[];
  /** `triangleDensity`: triangles of the whole picture. */
  triangles?: number;
  /** `motion`: x and y per pixel. */
  vectors?: Float32Array;
  /** `motion`: 1 where the resolve has no history to use (reset, no previous position, or it left the frame). */
  rejected?: Uint8Array;
  history?: HistoryState;
  /** What could not be counted. */
  unavailable: string[];
}

/** A backend's raw picture: four floats a pixel, rows from the top. */
export interface RawImage {
  view: number;
  width: number;
  height: number;
  rgba: Float32Array;
  unavailable: string[];
  pipelines: { label: string; value: number }[];
}

/** The material textures a forward variant declares: the value of `shaderComplexity`. */
export function materialSamples(maps: Readonly<Record<string, unknown>>): number {
  const names = new Set(['MAP_BASE', 'MAP_NORMAL', 'MAP_ORM', 'MAP_EMISSIVE', ...Object.keys(maps).filter(k => k.startsWith('MAP_'))]);
  let n = 0;
  for (const name of names) if (maps[name] === undefined || (maps[name] !== false && maps[name] !== 0)) n++;
  return n;
}

/** A method call logged from a pass or bundle. */
export type Command = readonly [name: string, ...args: unknown[]];

/** Pass and bundle methods that are replayed. */
export const REPLAYED = [
  'setPipeline', 'setBindGroup', 'setVertexBuffer', 'setIndexBuffer', 'setViewport', 'setScissorRect',
  'setStencilReference', 'setBlendConstant', 'draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect',
] as const;

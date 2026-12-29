// The recorded frame as plain JSON, and what is computed from it once the frame is over: why adjacent draws did not
// batch, and the totals. No DOM and no GPU here; frame-webgpu.ts and frame-webgl.ts fill it in.
import {
  FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP,
  FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_COLORS, FEATURE_DISPERSION, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS,
  FEATURE_GLASS_FALLBACK, FEATURE_IMPOSTOR, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_SECONDARY_UV, FEATURE_SPECULAR,
  FEATURE_SPECULAR_SHIFT, FEATURE_STRETCH, FEATURE_THICKNESS_MAP, FEATURE_TRANSMISSION_MAP, FEATURE_VOLUME_FADE,
  TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM,
} from '../render/materials.ts';

/** `format` of a recorded frame. */
export const FRAME_FORMAT = 'zorza-frame';
/** Version of the recorded frame's JSON. */
export const FRAME_VERSION = 1;

/** A texture, buffer or sampler a draw had bound, or an output it drew into. */
export interface FrameResource {
  kind: 'texture' | 'buffer' | 'sampler' | 'renderbuffer' | 'unknown';
  label: string;
  format?: string | null;
  width?: number;
  height?: number;
  samples?: number;
  /** Of an attachment: the mip level and array layer (or 3D slice) drawn into, when not 0. */
  mipLevel?: number;
  layer?: number;
  bytes?: number;
  /** Where it is bound: a WebGPU binding number, or a WebGL uniform name, unit or block. */
  binding?: number | string;
  /** Why what is missing from this entry is missing. */
  unavailable?: string;
}

/** One bind group of a draw (WebGPU), or the textures and uniform buffers its program reads (WebGL 2, group 0). */
export interface FrameBinding {
  group: number;
  label: string;
  /** Null when what the group holds is not known; `unavailable` says why. */
  entries: FrameResource[] | null;
  unavailable?: string;
}

/** An output of a pass. */
export interface FrameAttachment extends FrameResource {
  /** 'color0', 'color1' … or 'depth'. */
  slot: string;
  loadOp?: string;
  storeOp?: string;
  /** What a multisampled colour attachment resolves into. */
  resolve?: FrameResource;
}

/** What a scene draw draws. */
export interface FrameObject {
  mesh: string | null;
  submesh: number | null;
  /** Material names. One when it is known which; more when several materials share the draw's textures. */
  materials: string[];
  /** True for statics, false for the game's instances, null when the draw mixes them or it is not known. */
  static: boolean | null;
  /** Static chunk of a WebGPU bundle. */
  chunk: number | null;
  /** `object.slot` of the instances drawn (the first 64), or null when the draw's instance list is not readable. */
  slots: number[] | null;
}

/** The first thing that differs from the draw before, which is why the two are not one instanced draw. */
export type BatchBreak =
  | 'view' | 'pass' | 'bundle' | 'pipeline' | 'material' | 'textureSet' | 'geometryPage' | 'geometry' | 'blendOrder' | 'instanceRange';

/** One draw of a recorded frame. */
export interface FrameDraw {
  /** Position in the frame, from 0. */
  index: number;
  call: 'draw' | 'drawIndexed' | 'drawIndirect' | 'drawIndexedIndirect';
  indexCount: number | null;
  vertexCount: number | null;
  instanceCount: number | null;
  firstInstance: number | null;
  /**
   * Where the draw was read: the pass's own calls, a bundle recorded while the debugger was attached, or the scene's
   * draw list of a bundle recorded before (replayed as it was encoded).
   */
  source: 'pass' | 'bundle' | 'scene-list';
  bundle: string | null;
  object: FrameObject | null;
  pipeline: { label: string | null; features: string[] | null };
  vertexBuffers: string[];
  indexBuffer: string | null;
  bindings: FrameBinding[];
  /** Null for the first draw of the frame. */
  batchBreak: BatchBreak | null;
  unavailable: string[];
}

/** One pass of a recorded frame. */
export interface FramePass {
  index: number;
  /** View index of a view list; 0 for a single camera. */
  view: number;
  label: string;
  type: 'render' | 'compute' | 'copy' | 'blit';
  /** A main scene pass: its draws are the ones `stats.drawCalls` counts. */
  main: boolean;
  color: FrameAttachment[];
  depth: FrameAttachment | null;
  draws: FrameDraw[];
  /** Compute dispatches or copies of the pass. */
  operations: string[];
  unavailable: string[];
}

/** A view of the recorded frame. */
export interface FrameViewInfo {
  index: number;
  /** ViewList.record after the frame, or null for a single camera. */
  record: {
    frame: number; raster: number[]; output: number[]; jitter: number[];
    colorValid: boolean; visibilityValid: boolean; reason: string;
  } | null;
  /** The newest GPU span ViewList.gpu had, which belongs to an earlier frame, or null without one. */
  gpu: { sampleFrame: number; spanMs: number } | null;
}

/** One frame as plain JSON. */
export interface FrameRecording {
  format: typeof FRAME_FORMAT;
  version: typeof FRAME_VERSION;
  backend: 'webgpu' | 'webgl2';
  /** engine.stats.frame of the recorded frame. */
  frame: number;
  views: FrameViewInfo[];
  passes: FramePass[];
  totals: {
    passes: number;
    draws: number;
    /** Draws of the main scene passes. */
    sceneDraws: number;
    /** engine.stats.drawCalls of the frame; null when the recording holds only some views. */
    engineDrawCalls: number | null;
    instances: number;
    /** Bytes the whole frame handed to the GPU: queue writes on WebGPU, buffer and texture uploads on WebGL 2. */
    uploadBytes: number;
    /** False when some draws of the frame could not be listed. */
    complete: boolean;
  };
  unavailable: string[];
}

/** What a draw is compared by. Objects are compared by identity. */
export interface DrawKey {
  view: number;
  pass: number;
  /** The execution of a render bundle the draw is part of; absent or null for a draw of the pass's own. */
  bundle?: unknown;
  pipeline: unknown;
  /** The material bind group, or the draw list's bind group number. */
  material: unknown;
  /** The material group's textures, or null when not known. */
  textures: string | null;
  /** Vertex and index buffers. */
  page: string;
  /** First index, index count and base vertex. */
  range: string;
  blended: boolean;
  firstInstance: number | null;
  instanceCount: number | null;
}

/** Why `b` could not join `a`: the first key that differs, in the order the engine batches by. */
export function batchBreak(a: DrawKey, b: DrawKey): BatchBreak {
  if (a.view !== b.view) return 'view';
  if (a.pass !== b.pass) return 'pass';
  // Nothing joins a draw across a bundle's edge, whatever state the two share.
  if ((a.bundle ?? null) !== (b.bundle ?? null)) return 'bundle';
  if (a.pipeline !== b.pipeline) return 'pipeline';
  if (a.material !== b.material) return a.textures !== null && a.textures === b.textures ? 'material' : 'textureSet';
  if (a.page !== b.page) return 'geometryPage';
  if (a.range !== b.range) return 'geometry';
  // The same state and geometry: the instances are not one run of the draw order, or blending keeps them apart.
  return b.blended ? 'blendOrder' : 'instanceRange';
}

const BITS: readonly (readonly [number, string])[] = [
  [TEX_BASE, 'base colour map'], [TEX_NORMAL, 'normal map'], [TEX_ORM, 'ORM map'], [TEX_EMISSIVE, 'emissive map'],
  [UVX_NORMAL, 'normal map placed apart'], [UVX_ORM, 'ORM map placed apart'], [UVX_EMISSIVE, 'emissive map placed apart'],
  [UNLIT, 'unlit'], [FEATURE_COLORS, 'vertex colours'], [FEATURE_MORPH, 'morph targets'], [FEATURE_GLASS, 'glass'],
  [FEATURE_TRANSMISSION_MAP, 'transmission map'], [FEATURE_THICKNESS_MAP, 'thickness map'],
  [FEATURE_GLASS_FALLBACK, 'glass fallback'], [FEATURE_DISPERSION, 'dispersion'], [FEATURE_CLEARCOAT, 'clear coat'],
  [FEATURE_CLEARCOAT_MAP, 'clear coat map'], [FEATURE_CLEARCOAT_ROUGHNESS_MAP, 'clear coat roughness map'],
  [FEATURE_CLEARCOAT_NORMAL_MAP, 'clear coat normal map'], [FEATURE_IMPOSTOR, 'impostor'], [FEATURE_VOLUME_FADE, 'volume fade'],
  [FEATURE_BASE_UV, 'animated base placement'], [FEATURE_FOG, 'fog'], [FEATURE_ADDITIVE, 'additive'],
  [FEATURE_DISPLAY_COLOR, 'display colour'], [FEATURE_SECONDARY_UV, 'second UV set'], [FEATURE_STRETCH, 'per-axis scale'],
  [FEATURE_MIRROR, 'mirrored'],
];

/** The second word's bits (render/lobe-layout.ts), from bit 0. */
const BITS2 = [
  'KHR lobes', 'sheen colour map', 'sheen roughness map', 'diffuse roughness map', 'iridescence map', 'iridescence thickness map',
  'anisotropy map', 'sheen maps shared', 'iridescence maps shared',
  // render/state-layout.ts, from bit 12.
  undefined, undefined, undefined, 'occlusion map', 'occlusion map on the second UV set', 'bump map', 'alpha to coverage',
  // 16 to 24 are the shaped lights' and the render state's, whose number's five bits are named as one below.
  undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'alpha hash',
];
/** render/state-layout.ts STATE_ID: the material's render state, a number. */
const RENDER_STATE = 31 << 19;

/** By specular state (SPECULAR_*), from 1. */
const SPECULAR_NAMES = ['specular', 'specular weight map', 'specular colour map', 'specular maps'];

/**
 * Readable names of a feature word pair (render/materials.ts), the one spelling of the frame debugger and the shader
 * inspector. A bit without a name keeps its number.
 */
export function featureNames(word: number, word2 = 0): string[] {
  const out: string[] = [];
  let rest = word | 0;
  for (const [bit, name] of BITS) {
    if ((word & bit) !== 0) out.push(name);
    rest &= ~bit;
  }
  const specular = (word & FEATURE_SPECULAR) >>> FEATURE_SPECULAR_SHIFT;
  if (specular !== 0) out.push(SPECULAR_NAMES[specular - 1] ?? `specular state ${specular}`);
  rest &= ~FEATURE_SPECULAR;
  if (word2 & RENDER_STATE) out.push('render state');
  for (let bit = 0; bit < 32; bit++) {
    if (rest & (1 << bit)) out.push(`bit ${bit}`);
    if (word2 & ~RENDER_STATE & (1 << bit)) out.push(BITS2[bit] ?? `second word bit ${bit}`);
  }
  return out;
}

/** A recorded pass with the keys of its draws, as the recorders build it. */
export interface RawPass extends FramePass {
  keys: DrawKey[];
}

/** An empty pass for a recorder to fill. */
export function rawPass(view: number, label: string, type: FramePass['type']): RawPass {
  return { index: 0, view, label, type, main: false, color: [], depth: null, draws: [], operations: [], unavailable: [], keys: [] };
}

/** Numbers passes and draws, fills in the batch breaks and the totals, and drops passes that did nothing. */
export function finishRecording(
  backend: FrameRecording['backend'], frame: number, raw: readonly RawPass[], views: FrameViewInfo[],
  engineDrawCalls: number | null, only: number | 'all', unavailable: string[], uploadBytes = 0,
): FrameRecording {
  const passes: FramePass[] = [];
  let draws = 0, sceneDraws = 0, instances = 0, complete = true;
  let last: DrawKey | null = null;
  for (const r of raw) {
    const { keys, ...pass } = r;
    pass.index = passes.length;
    pass.draws.forEach((d, i) => {
      const key = keys[i];
      key.pass = pass.index;
      d.index = draws++;
      d.batchBreak = last === null ? null : batchBreak(last, key);
      last = key;
      if (pass.main) sceneDraws++;
      instances += d.instanceCount ?? 0;
    });
    if (pass.unavailable.length > 0) complete = false;
    passes.push(pass);
  }
  return {
    format: FRAME_FORMAT, version: FRAME_VERSION, backend, frame,
    views: only === 'all' ? views : views.filter(v => v.index === only), passes,
    totals: { passes: passes.length, draws, sceneDraws, engineDrawCalls: only === 'all' ? engineDrawCalls : null, instances, uploadBytes, complete },
    unavailable,
  };
}

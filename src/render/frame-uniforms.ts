// The frame uniform block (group 0, binding 0): written once per frame with a
// single writeBuffer. Fields marked "reserved" are consumed by passes that do
// not exist yet (probes) so adding them later changes no layout and
// recompiles nothing that was not going to be compiled at load. New fields go
// at the end: the output shader compiles the same struct.

import { defineStruct, f32Index, type FieldDef } from './struct-layout.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';

export const LIGHT_LAYERS = 8;
/** Shadow views (a spot light 1, a point light 6, a directional light one per cascade). */
export const MAX_SHADOW_VIEWS = 32;
/** @deprecated name kept for compatibility: the frame holds MAX_SHADOW_VIEWS shadow views. */
export const MAX_SHADOWED_LIGHTS = MAX_SHADOW_VIEWS;
export const MAX_CASCADES = 4;

const FRAME_FIELDS: readonly FieldDef[] = [
  ['viewProj', 'mat4x4f'],
  ['view', 'mat4x4f'],
  ['proj', 'mat4x4f'],
  ['invViewProj', 'mat4x4f'],
  // xyz camera position, w near plane distance
  ['camera', 'vec4f'],
  // x seconds, y dt, z frame index as float (for noise), w 1 when the scene's ambient cube holds light, else 0
  // (ambient.ts, ARCHITECTURE §23): at 0 the forward text reads neither the ambient cube nor the environment
  ['time', 'vec4f'],
  // render target: width, height, 1/width, 1/height
  ['viewport', 'vec4f'],
  // canvas (output pass target): width, height, 1/width, 1/height
  ['output', 'vec4f'],
  // eight light-layer intensities, layer i at layers[i >> 2][i & 3]
  ['layers', 'vec4f', 2],
  // x exposure (linear multiplier), y environment intensity, z environment max mip, w render scale
  ['exposure', 'vec4f'],
  // x bloom strength (reserved), y dither amplitude in 8-bit LSB, z tone map mode, w 1 for GGX environment mips
  ['post', 'vec4f'],
  // x light count, y lightmap layers per atlas, z frame index, w the scene's material count N: the stride of the
  // material parameter regions (material-layout.ts), read by the texts of placed and specular materials only
  ['counts', 'vec4u'],
  // per shadow view: world → (atlas page u, v, depth, w) (the tile placement is baked in)
  ['shadowMatrices', 'mat4x4f', MAX_SHADOW_VIEWS],
  // x atlas page size, y 1/size, z the instance fields' stride in vec4f (instance-fields.ts; read by hooks that read
  // fields, written only by scenes that declare them), w unused
  ['shadowAtlas', 'vec4f'],
  // reserved: probe grid min corner xyz, w cell size
  ['probeGrid', 'vec4f'],
  // reserved: probe grid dimensions xyz, w probe count (0 = no probes)
  ['probeDims', 'vec4u'],
  // clustered lighting: grid dimensions xyz, w = 1 when clusterGrid is valid this frame (else the flat loop)
  ['clusterDims', 'vec4u'],
  // clustered lighting: x slice near, y log2 depth scale, z log2 depth bias, w unused
  ['clusterDepth', 'vec4f'],
  // per shadow view: tile clamp rectangle in page uv (min xy, max xy), inset half a texel
  ['shadowRects', 'vec4f', MAX_SHADOW_VIEWS],
  // per shadow view: x page (array layer), y texel size in metres (directional) or per metre of
  // distance (spot, point), z normal offset and w offset towards the light, both in texels
  ['shadowParams', 'vec4f', MAX_SHADOW_VIEWS],
  // far view depth of each cascade of the cascaded directional light
  ['cascadeSplits', 'vec4f'],
  // x cascade count, y fraction of each cascade cross-faded into the next, z view depth where the
  // first cascade starts (0 under perspective), w unused
  ['cascadeInfo', 'vec4f'],
  // x directional light count, yzw their light indices
  ['directional', 'vec4u'],
];

export const FrameStruct = defineStruct('Frame', FRAME_FIELDS);
/**
 * The frame block as the fog modules declare it (ARCHITECTURE §17): FrameStruct and one vec4 after it, which only the
 * fog modules declare and read, so the text of every other module is what it was. The buffer has this size; the
 * field is uploaded only for a scene with fog (uploadFrameUniforms).
 */
export const FrameFogStruct = defineStruct('Frame', [
  ...FRAME_FIELDS,
  // fog colour (scene-linear RGB or display sRGB), w density (per metre)
  ['fog', 'vec4f'],
]);

export const FRAME_FLOATS = FrameFogStruct.size >> 2;
export const F_VIEW_PROJ = f32Index(FrameStruct, 'viewProj');
export const F_VIEW = f32Index(FrameStruct, 'view');
export const F_PROJ = f32Index(FrameStruct, 'proj');
export const F_INV_VIEW_PROJ = f32Index(FrameStruct, 'invViewProj');
export const F_CAMERA = f32Index(FrameStruct, 'camera');
export const F_TIME = f32Index(FrameStruct, 'time');
export const F_VIEWPORT = f32Index(FrameStruct, 'viewport');
export const F_OUTPUT = f32Index(FrameStruct, 'output');
export const F_LAYERS = f32Index(FrameStruct, 'layers');
export const F_EXPOSURE = f32Index(FrameStruct, 'exposure');
export const F_POST = f32Index(FrameStruct, 'post');
export const F_COUNTS = f32Index(FrameStruct, 'counts');
export const F_SHADOW_MATRICES = f32Index(FrameStruct, 'shadowMatrices');
export const F_SHADOW_ATLAS = f32Index(FrameStruct, 'shadowAtlas');
export const F_CLUSTER_DIMS = f32Index(FrameStruct, 'clusterDims');
export const F_CLUSTER_DEPTH = f32Index(FrameStruct, 'clusterDepth');
export const F_SHADOW_RECTS = f32Index(FrameStruct, 'shadowRects');
export const F_SHADOW_PARAMS = f32Index(FrameStruct, 'shadowParams');
export const F_CASCADE_SPLITS = f32Index(FrameStruct, 'cascadeSplits');
export const F_CASCADE_INFO = f32Index(FrameStruct, 'cascadeInfo');
export const F_DIRECTIONAL = f32Index(FrameStruct, 'directional');
export const F_FOG = f32Index(FrameFogStruct, 'fog');

export const TONEMAP_PBR_NEUTRAL = 0;
export const TONEMAP_NONE = 1;

export interface FrameUniforms {
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly buffer: GPUBuffer;
}

export function createFrameUniforms(device: GPUDevice, mem: GpuMemory): FrameUniforms {
  const f32 = new Float32Array(FRAME_FLOATS);
  const u32 = new Uint32Array(f32.buffer);
  const buffer = createBuffer(device, mem, 'frame', FrameFogStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  for (let i = 0; i < LIGHT_LAYERS; i++) f32[F_LAYERS + i] = 1;
  f32[F_EXPOSURE] = 1;
  f32[F_EXPOSURE + 1] = 1;
  f32[F_EXPOSURE + 3] = 1;
  f32[F_POST + 1] = 1;
  return { f32, u32, buffer };
}

/** Uploads the block; the fog field only when `fog` (a scene with fog is drawn). */
export function uploadFrameUniforms(device: GPUDevice, fu: FrameUniforms, fog = false): void {
  device.queue.writeBuffer(fu.buffer, 0, fu.f32.buffer, 0, fog ? FrameFogStruct.size : FrameStruct.size);
}

export const FRAME_WGSL = FrameStruct.wgsl + /* wgsl */ `
const LIGHT_LAYERS: u32 = ${LIGHT_LAYERS}u;
const TONEMAP_PBR_NEUTRAL: u32 = ${TONEMAP_PBR_NEUTRAL}u;
const TONEMAP_NONE: u32 = ${TONEMAP_NONE}u;
`;

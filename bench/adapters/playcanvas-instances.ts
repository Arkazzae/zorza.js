// Per-instance colour for PlayCanvas hardware instancing (scene instances100k).
//
// three.js gives an InstancedMesh an instanceColor attribute and Babylon.js gives thin instances a 'color'
// buffer, so each draws once per mesh. PlayCanvas binds one instancing vertex buffer per MeshInstance
// (MeshInstance#setInstancing), so its colour goes into that buffer, in a custom instancing VertexFormat as
// the engine's instancing-custom example does, and the StandardMaterial reads it through its own shader chunks:
//
//   format    non-interleaved (VertexFormat with a vertex count, the layout Mesh builds for its own streams):
//             the four matrix columns on the default format's semantics ATTR11, ATTR12, ATTR14, ATTR15, then
//             the linear RGBA colour on ATTR10. Each element is one block, so the matrices are the first
//             64 bytes × count, and a frame uploads only them (VertexBuffer#unlock with a range). The colour
//             block is written once, like three.js's and Babylon.js's static colour buffers. An interleaved
//             record would re-upload the colour with every frame's matrices.
//   matrix    the stock transformInstancingVS chunk, which PlayCanvas maps to those four semantics itself.
//   colour    ATTR10 (attribute location 10, the TEXCOORD5 slot, which these meshes do not use) mapped to
//             instance_color by Material#setAttribute; the litUser* chunks pass it to the fragment stage,
//             and diffusePS multiplies dAlbedo by it after the stock albedo. The grouped path bakes the same
//             product into material_diffuse, so the tint reaches the diffuse colour only, as there.
//
// Chunks are set on the instanced materials (Material#getShaderChunks), in both GLSL and WGSL, so WebGPU keeps
// its WGSL path and no other material's shader changes. Nothing here imports PlayCanvas: the adapter passes its
// namespace, and the tests run this module in Node.
import type { InstanceSet } from '../shared/types.ts';
import { trsToMat4Columns } from '../shared/math.ts';

/** `instances=grouped` keeps the earlier path: one draw per mesh × palette colour, the colour in the material. */
export type PlayCanvasInstances = 'color' | 'grouped';

export function playCanvasInstances(params: URLSearchParams): PlayCanvasInstances {
  const value = params.get('instances');
  if (value === null || value === 'color') return 'color';
  if (value === 'grouped') return 'grouped';
  throw new Error(`playcanvas adapter: instances=${value} is not one of color, grouped`);
}

/** One instanced draw: the instances [first, first + count) of `mesh`. */
export interface MeshRange {
  readonly mesh: number;
  readonly first: number;
  readonly count: number;
}

/** Contiguous runs of one mesh, as the three.js and Babylon.js adapters split the same arrays. */
export function meshRanges(inst: InstanceSet): MeshRange[] {
  const ranges: MeshRange[] = [];
  let i = 0;
  while (i < inst.count) {
    const mesh = inst.mesh[i];
    let n = 0;
    while (i + n < inst.count && inst.mesh[i + n] === mesh) n++;
    ranges.push({ mesh, first: i, count: n });
    i += n;
  }
  return ranges;
}

/** Float layout of one range's vertex buffer: four column blocks, then the colour block. */
export interface InstanceBlocks {
  /** Floats per column block (4 × count); column k starts at k × columnFloats. */
  readonly columnFloats: number;
  /** First float of the colour block. */
  readonly colorFloats: number;
  /** Floats in the whole buffer. */
  readonly floats: number;
  /** Bytes a frame uploads: the four column blocks. */
  readonly matrixBytes: number;
}

export function instanceBlocks(count: number): InstanceBlocks {
  return { columnFloats: count * 4, colorFloats: count * 16, floats: count * 20, matrixBytes: count * 64 };
}

/** The colour block, written once at build. */
export function writeInstanceColors(inst: InstanceSet, range: MeshRange, out: Float32Array): void {
  out.set(inst.tint.subarray(range.first * 4, (range.first + range.count) * 4), instanceBlocks(range.count).colorFloats);
}

/** The four column blocks, every frame. Allocation-free. */
export function writeInstanceMatrices(trs: Float32Array, range: MeshRange, out: Float32Array): void {
  const n = range.count, stride = n * 4, first = range.first;
  for (let i = 0; i < n; i++) trsToMat4Columns(trs, (first + i) * 8, out, i * 4, stride);
}

type InstanceFormat = Record<'SEMANTIC_ATTR10' | 'SEMANTIC_ATTR11' | 'SEMANTIC_ATTR12' | 'SEMANTIC_ATTR14' | 'SEMANTIC_ATTR15', string>
  & { TYPE_FLOAT32: number };
/** The vertex format description, in the order of instanceBlocks. */
export function instanceFormatDescription(pc: InstanceFormat): { semantic: string; components: number; type: number }[] {
  return [pc.SEMANTIC_ATTR11, pc.SEMANTIC_ATTR12, pc.SEMANTIC_ATTR14, pc.SEMANTIC_ATTR15, pc.SEMANTIC_ATTR10]
    .map(semantic => ({ semantic, components: 4, type: pc.TYPE_FLOAT32 }));
}

export const INSTANCE_COLOR_ATTRIBUTE = 'instance_color';

type ChunkSet = Record<'litUserDeclarationVS' | 'litUserMainEndVS' | 'litUserDeclarationPS' | 'diffusePS', string>;

/** The material chunks for both languages, from the device's stock diffusePS chunks. */
export function instanceColorChunks(stockGlsl: string | undefined, stockWgsl: string | undefined): { glsl: ChunkSet; wgsl: ChunkSet } {
  const glslSignature = 'void getAlbedo()', wgslSignature = 'fn getAlbedo()';
  if (!stockGlsl?.includes(glslSignature) || !stockWgsl?.includes(wgslSignature)) {
    throw new Error('PlayCanvas diffusePS chunk has an unexpected getAlbedo signature');
  }
  return {
    glsl: {
      litUserDeclarationVS: `attribute vec4 ${INSTANCE_COLOR_ATTRIBUTE};\nvarying vec3 vInstanceColor;\n`,
      litUserMainEndVS: `vInstanceColor = ${INSTANCE_COLOR_ATTRIBUTE}.rgb;\n`,
      litUserDeclarationPS: 'varying vec3 vInstanceColor;\n',
      diffusePS: `${stockGlsl.replace(glslSignature, 'void getStockAlbedo()')}
void getAlbedo() {
    getStockAlbedo();
    dAlbedo *= vInstanceColor;
}
`,
    },
    wgsl: {
      litUserDeclarationVS: `attribute ${INSTANCE_COLOR_ATTRIBUTE}: vec4f;\nvarying vInstanceColor: vec3f;\n`,
      litUserMainEndVS: `output.vInstanceColor = ${INSTANCE_COLOR_ATTRIBUTE}.rgb;\n`,
      litUserDeclarationPS: 'varying vInstanceColor: vec3f;\n',
      diffusePS: `${stockWgsl.replace(wgslSignature, 'fn getStockAlbedo()')}
fn getAlbedo() {
    getStockAlbedo();
    dAlbedo = dAlbedo * vInstanceColor;
}
`,
    },
  };
}

/** Makes `material` (a StandardMaterial used only by instanced mesh instances) read the instance colour. */
export function useInstanceColor<Device>(pc: {
  SHADERLANGUAGE_GLSL: string;
  SHADERLANGUAGE_WGSL: string;
  CHUNKAPI_2_8: string;
  SEMANTIC_ATTR10: string;
  ShaderChunks: { get(device: Device, language: string): { get(name: string): string | undefined } };
}, device: Device, material: {
  shaderChunksVersion: string;
  getShaderChunks(language: string): { set(name: string, code: string): void };
  setAttribute(name: string, semantic: string): void;
  update(): void;
}): void {
  const chunks = instanceColorChunks(
    pc.ShaderChunks.get(device, pc.SHADERLANGUAGE_GLSL).get('diffusePS'),
    pc.ShaderChunks.get(device, pc.SHADERLANGUAGE_WGSL).get('diffusePS'),
  );
  material.shaderChunksVersion = pc.CHUNKAPI_2_8;
  for (const [language, set] of [[pc.SHADERLANGUAGE_GLSL, chunks.glsl], [pc.SHADERLANGUAGE_WGSL, chunks.wgsl]] as const) {
    const own = material.getShaderChunks(language);
    for (const [name, code] of Object.entries(set)) own.set(name, code);
  }
  material.setAttribute(INSTANCE_COLOR_ATTRIBUTE, pc.SEMANTIC_ATTR10);
  material.update();
}

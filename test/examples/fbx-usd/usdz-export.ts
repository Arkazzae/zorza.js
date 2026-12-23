// A static glTF 2.0 binary written as USDZ: a usda layer with UsdGeomMesh and UsdPreviewSurface, the textures beside
// it (openusd.org: UsdGeom and UsdShade schemas, UsdPreviewSurface and usdz specifications). The input is a .glb, so
// engine content reaches it through `exportGltf`. What USD or this writer does not hold is listed.

import { fail } from '../../../src/core/assert.ts';
import { Losses, type ExchangeLoss } from '../../../src/exchange/common.ts';
import { writeZip, type ZipEntry } from './usdz.ts';

const FN = 'glbToUsdz';
const SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const WIDTHS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

// The parts of the glTF JSON this writer reads.
interface Info { index: number; texCoord?: number; scale?: number; strength?: number; extensions?: Record<string, unknown> }
interface Material {
  name?: string; alphaMode?: string; alphaCutoff?: number; doubleSided?: boolean; emissiveFactor?: number[];
  pbrMetallicRoughness?: { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number; baseColorTexture?: Info; metallicRoughnessTexture?: Info };
  normalTexture?: Info; occlusionTexture?: Info; emissiveTexture?: Info;
  extensions?: Record<string, Record<string, number> | undefined>;
}
interface Primitive { attributes: Record<string, number>; indices?: number; material?: number; mode?: number; targets?: unknown }
interface Node {
  name?: string; mesh?: number; children?: number[]; skin?: number; camera?: number; matrix?: number[];
  translation?: number[]; rotation?: number[]; scale?: number[]; extensions?: Record<string, { visible?: boolean }>;
}
interface Gltf {
  scene?: number; scenes?: { nodes?: number[] }[]; nodes?: Node[]; meshes?: { name?: string; primitives: Primitive[] }[];
  materials?: Material[]; animations?: unknown[]; extensionsUsed?: string[]; extensionsRequired?: string[];
  textures?: { source?: number; sampler?: number }[]; samplers?: { wrapS?: number; wrapT?: number }[];
  images?: { bufferView?: number; mimeType?: string }[];
  accessors?: { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string; normalized?: boolean; sparse?: unknown }[];
  bufferViews?: { byteOffset?: number; byteLength: number; byteStride?: number }[];
}

function readGlb(glb: Uint8Array): { json: Gltf; bin: Uint8Array } {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (glb.length < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) fail(`${FN}: this is not a glTF 2.0 binary`);
  const length = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + length > glb.length) fail(`${FN}: the JSON chunk is truncated`);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length))) as Gltf;
  const at = 20 + length;
  let bin = new Uint8Array(0);
  if (at + 8 <= glb.length) {
    const size = view.getUint32(at, true);
    if (at + 8 + size > glb.length) fail(`${FN}: the binary chunk is truncated`);
    bin = glb.subarray(at + 8, at + 8 + size) as Uint8Array<ArrayBuffer>;
  }
  return { json, bin };
}

function bytesOf(json: Gltf, bin: Uint8Array, index: number): Uint8Array {
  const v = json.bufferViews?.[index] ?? fail(`${FN}: buffer view ${index} is missing`);
  const start = v.byteOffset ?? 0;
  if (!(start >= 0 && v.byteLength >= 0 && start + v.byteLength <= bin.length)) fail(`${FN}: buffer view ${index} runs past the buffer`);
  return bin.subarray(start, start + v.byteLength);
}

/** The accessor's elements as numbers, normalized integers turned into fractions. */
function accessor(json: Gltf, bin: Uint8Array, index: number, width: number): number[] {
  const a = json.accessors?.[index] ?? fail(`${FN}: accessor ${index} is missing`);
  if (a.sparse !== undefined || a.bufferView === undefined) fail(`${FN}: sparse accessors are not read`);
  const size = SIZES[a.componentType], n = WIDTHS[a.type];
  if (!size || !n || (width && n !== width)) fail(`${FN}: accessor ${index} has an unexpected type`);
  const data = bytesOf(json, bin, a.bufferView!);
  const stride = json.bufferViews![a.bufferView!].byteStride ?? size * n, offset = a.byteOffset ?? 0;
  if (!(stride >= size * n && Number.isSafeInteger(a.count) && a.count >= 0 && (a.count === 0 || offset + (a.count - 1) * stride + size * n <= data.length))) {
    fail(`${FN}: accessor ${index} runs past its buffer view`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Array<number>(a.count * n);
  for (let i = 0; i < a.count; i++) {
    for (let c = 0; c < n; c++) {
      const at = offset + i * stride + c * size, t = a.componentType;
      let v = t === 5126 ? view.getFloat32(at, true) : t === 5125 ? view.getUint32(at, true) : t === 5123 ? view.getUint16(at, true)
        : t === 5122 ? view.getInt16(at, true) : t === 5121 ? view.getUint8(at) : view.getInt8(at);
      if (a.normalized) v = Math.max(-1, v / (t === 5121 ? 255 : t === 5120 ? 127 : t === 5123 ? 65535 : 32767));
      if (!Number.isFinite(v)) fail(`${FN}: accessor ${index} holds a number that is not finite`);
      out[i * n + c] = v;
    }
  }
  return out;
}

/** Most vertices and indices written: nodes that share a mesh each get a copy of it. */
const MAX_VERTICES = 6_000_000, MAX_INDICES = 6_000_000;

/** Required extensions that leave the data readable here; what they add and this writer drops is reported. */
const READABLE = /^(KHR_mesh_quantization|KHR_texture_transform|KHR_materials_\w+|KHR_lights_punctual|KHR_node_visibility|EXT_texture_webp|KHR_texture_basisu)$/;
const HANDLED = /^(KHR_mesh_quantization|KHR_lights_punctual|KHR_node_visibility|KHR_texture_transform|KHR_materials_(unlit|emissive_strength|ior|clearcoat))$/;

/** A USD identifier from a name, unique among those in `used`. */
function identifier(name: string, used: Set<string>): string {
  let base = name.replace(/[^A-Za-z0-9_]/g, '_');
  if (!/^[A-Za-z_]/.test(base)) base = `_${base}`;
  let out = base;
  for (let i = 2; used.has(out); i++) out = `${base}_${i}`;
  used.add(out);
  return out;
}

// float32 values come back from seven significant digits, so more is noise in the file.
const num = (v: number): string => String(Number.isInteger(v) ? v : Number(v.toPrecision(9)));
const tuple = (v: ArrayLike<number>): string => `(${Array.from(v, num).join(', ')})`;
const tuples = (flat: readonly number[], n: number): string => {
  const out: string[] = [];
  for (let i = 0; i < flat.length; i += n) out.push(tuple(flat.slice(i, i + n)));
  return `[${out.join(', ')}]`;
};

export function glbToUsdz(glb: Uint8Array): { usdz: Uint8Array; losses: ExchangeLoss[] } {
  try {
    return convert(glb);
  } catch (error) {
    // JSON that does not have the shape glTF gives it surfaces as these.
    if (error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError) fail(`${FN}: malformed glTF: ${error.message}`);
    throw error;
  }
}

function convert(glb: Uint8Array): { usdz: Uint8Array; losses: ExchangeLoss[] } {
  const { json, bin } = readGlb(glb);
  const losses = new Losses();
  const lines: string[] = [];
  let indent = '';
  const put = (line: string): void => { lines.push(indent + line); };
  const open = (head: string): void => { put(head); put('{'); indent += '    '; };
  const close = (): void => { indent = indent.slice(4); put('}'); };
  const files: ZipEntry[] = [];
  const imageNames = new Map<number, string | null>();
  const needed = json.extensionsRequired?.find((e) => !READABLE.test(e));
  if (needed !== undefined) fail(`${FN}: the file requires ${needed}, which is not read`);
  for (const extension of json.extensionsUsed ?? []) if (!HANDLED.test(extension)) losses.add(extension, 'not applied');
  if (json.animations?.length) losses.add('animations', 'not written', json.animations.length);

  const image = (index: number): string | null => {
    let name = imageNames.get(index);
    if (name === undefined) {
      const img = json.images?.[index] ?? fail(`${FN}: image ${index} is missing`);
      const type = img.mimeType === 'image/png' ? 'png' : img.mimeType === 'image/jpeg' ? 'jpg' : null;
      name = type && img.bufferView !== undefined ? `textures/image${index}.${type}` : null;
      if (name) files.push({ name, bytes: bytesOf(json, bin, img.bufferView!) });
      else losses.add(`image ${index}`, 'only embedded PNG and JPEG images are written');
      imageNames.set(index, name);
    }
    return name;
  };

  const materialNames = new Set<string>();
  const materials = (json.materials ?? []).map((m, i) => identifier(m.name ?? `material${i}`, materialNames));

  const writeMaterial = (m: Material, name: string): void => {
    const path = `/Root/Materials/${name}`;
    const pbr = m.pbrMetallicRoughness ?? {};
    const inputs: string[] = [];
    const shaders: (() => void)[] = [];
    let needsSt = false;
    /** A texture shader for `info`; null where there is none or it cannot be written. */
    const sample = (info: Info | undefined, id: string, space: 'sRGB' | 'raw', scale?: number[], bias?: number[]): string | null => {
      if (!info) return null;
      const t = json.textures?.[info.index] ?? fail(`${FN}: texture ${info.index} is missing`);
      const file = t.source === undefined ? null : image(t.source);
      if (file === null) { if (t.source === undefined) losses.add(name, 'a texture without a PNG or JPEG source'); return null; }
      if (info.texCoord) { losses.add(name, 'a texture on a second UV set is not written'); return null; }
      if (info.extensions?.KHR_texture_transform) losses.add(name, 'texture transforms are not written');
      const s = json.samplers?.[t.sampler ?? -1];
      const wrap = (v: number | undefined): string => (v === 33071 ? 'clamp' : v === 33648 ? 'mirror' : 'repeat');
      needsSt = true;
      shaders.push(() => {
        open(`def Shader "${id}"`);
        put('uniform token info:id = "UsdUVTexture"');
        put(`asset inputs:file = @${file}@`);
        put(`float2 inputs:st.connect = <${path}/st.outputs:result>`);
        put(`token inputs:wrapS = "${wrap(s?.wrapS)}"`);
        put(`token inputs:wrapT = "${wrap(s?.wrapT)}"`);
        put(`token inputs:sourceColorSpace = "${space}"`);
        if (scale) put(`float4 inputs:scale = ${tuple(scale)}`);
        if (bias) put(`float4 inputs:bias = ${tuple(bias)}`);
        for (const [type, output] of [['float', 'r'], ['float', 'g'], ['float', 'b'], ['float', 'a'], ['float3', 'rgb']]) put(`${type} outputs:${output}`);
        close();
      });
      return `${path}/${id}.outputs:`;
    };
    const connect = (type: string, input: string, from: string): void => { inputs.push(`${type} inputs:${input}.connect = <${from}>`); };
    const set = (type: string, input: string, value: string): void => { inputs.push(`${type} inputs:${input} = ${value}`); };

    const unlit = m.extensions?.KHR_materials_unlit !== undefined;
    if (unlit) losses.add(name, 'unlit is written as a lit material');
    const factor = pbr.baseColorFactor ?? [1, 1, 1, 1];
    const blend = m.alphaMode === 'BLEND', mask = m.alphaMode === 'MASK';
    const base = sample(pbr.baseColorTexture, 'diffuse', 'sRGB', factor);
    if (base) connect('color3f', 'diffuseColor', `${base}rgb`); else set('color3f', 'diffuseColor', tuple(factor.slice(0, 3)));
    if (blend || mask) {
      if (base) connect('float', 'opacity', `${base}a`); else set('float', 'opacity', num(factor[3]));
      if (mask) set('float', 'opacityThreshold', num(m.alphaCutoff ?? 0.5));
    }
    const metallic = pbr.metallicFactor ?? 1, roughness = pbr.roughnessFactor ?? 1;
    const orm = sample(pbr.metallicRoughnessTexture, 'orm', 'raw', [1, roughness, metallic, 1]);
    if (orm) { connect('float', 'roughness', `${orm}g`); connect('float', 'metallic', `${orm}b`); } else {
      set('float', 'roughness', num(roughness));
      set('float', 'metallic', num(metallic));
    }
    const occlusion = m.occlusionTexture;
    if (occlusion) {
      if ((occlusion.strength ?? 1) !== 1) losses.add(name, 'occlusion strength is not written');
      const same = orm && occlusion.index === pbr.metallicRoughnessTexture?.index;
      const from = same ? orm : sample(occlusion, 'occlusion', 'raw');
      if (from) connect('float', 'occlusion', `${from}r`);
    }
    const scale = m.normalTexture?.scale ?? 1;
    const normal = sample(m.normalTexture, 'normal', 'raw', [2 * scale, 2 * scale, 2, 1], [-scale, -scale, -1, 0]);
    if (normal) connect('normal3f', 'normal', `${normal}rgb`);
    const strength = m.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1;
    const emissive = (m.emissiveFactor ?? [0, 0, 0]).map((v) => v * strength);
    const glow = sample(m.emissiveTexture, 'emissive', 'sRGB', [...emissive, 1]);
    if (glow) connect('color3f', 'emissiveColor', `${glow}rgb`);
    else if (emissive.some((v) => v !== 0)) set('color3f', 'emissiveColor', tuple(emissive));
    const ior = m.extensions?.KHR_materials_ior?.ior;
    if (ior !== undefined) set('float', 'ior', num(ior));
    const coat = m.extensions?.KHR_materials_clearcoat;
    if (coat) {
      set('float', 'clearcoat', num(coat.clearcoatFactor ?? 0));
      set('float', 'clearcoatRoughness', num(coat.clearcoatRoughnessFactor ?? 0));
      if (Object.keys(coat).some((k) => k.endsWith('Texture'))) losses.add(name, 'clearcoat textures are not written');
    }
    for (const extension of Object.keys(m.extensions ?? {})) {
      if (!/^KHR_materials_(unlit|emissive_strength|ior|clearcoat)$/.test(extension)) losses.add(name, `${extension} is not written`);
    }

    open(`def Material "${name}"`);
    put(`token outputs:surface.connect = <${path}/surface.outputs:surface>`);
    open('def Shader "surface"');
    put('uniform token info:id = "UsdPreviewSurface"');
    inputs.forEach(put);
    put('token outputs:surface');
    close();
    if (needsSt) {
      open('def Shader "st"');
      put('uniform token info:id = "UsdPrimvarReader_float2"');
      put('string inputs:varname = "st"');
      put('float2 outputs:result');
      close();
    }
    shaders.forEach((write) => write());
    close();
  };

  let vertices = 0, written = 0;
  const writePrimitive = (p: Primitive, name: string): void => {
    if ((p.mode ?? 4) !== 4) { losses.add(name, 'only triangle lists are written'); return; }
    for (const attribute of Object.keys(p.attributes)) {
      if (!['POSITION', 'NORMAL', 'TEXCOORD_0', 'COLOR_0'].includes(attribute)) losses.add(`attribute ${attribute}`, 'not written');
    }
    if (p.targets) losses.add(name, 'morph targets are not written');
    const position = accessor(json, bin, p.attributes.POSITION, 3);
    const count = position.length / 3;
    if ((vertices += count) > MAX_VERTICES) fail(`${FN}: more than ${MAX_VERTICES} vertices to write`);
    const indices = p.indices === undefined ? Array.from({ length: count }, (_, i) => i) : accessor(json, bin, p.indices, 1);
    if ((written += indices.length) > MAX_INDICES) fail(`${FN}: more than ${MAX_INDICES} indices to write`);
    if (indices.length % 3 !== 0 || indices.some((i) => i >= count)) fail(`${FN}: mesh '${name}' has indices that are not whole triangles of its vertices`);
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < position.length; i++) {
      low[i % 3] = Math.min(low[i % 3], position[i]);
      high[i % 3] = Math.max(high[i % 3], position[i]);
    }
    const material = p.material === undefined ? undefined : json.materials?.[p.material];
    open(`def Mesh "${name}"${material ? ' (\n' + indent + '    prepend apiSchemas = ["MaterialBindingAPI"]\n' + indent + ')' : ''}`);
    if (count > 0) put(`float3[] extent = [${tuple(low)}, ${tuple(high)}]`);
    put(`int[] faceVertexCounts = [${new Array(indices.length / 3).fill(3).join(', ')}]`);
    put(`int[] faceVertexIndices = [${indices.join(', ')}]`);
    put(`point3f[] points = ${tuples(position, 3)}`);
    put('uniform token subdivisionScheme = "none"');
    if (material?.doubleSided) put('uniform bool doubleSided = true');
    const primvar = (type: string, attribute: string, data: number[], n: number): void => {
      put(`${type}[] ${attribute} = ${tuples(data, n)} (`);
      put('    interpolation = "vertex"');
      put(')');
    };
    if (p.attributes.NORMAL !== undefined) primvar('normal3f', 'normals', accessor(json, bin, p.attributes.NORMAL, 3), 3);
    if (p.attributes.TEXCOORD_0 !== undefined) {
      const uv = accessor(json, bin, p.attributes.TEXCOORD_0, 2);
      for (let i = 1; i < uv.length; i += 2) uv[i] = 1 - uv[i];
      primvar('texCoord2f', 'primvars:st', uv, 2);
    }
    if (p.attributes.COLOR_0 !== undefined) {
      // UsdPreviewSurface does not multiply displayColor, and three.js would replace the material's colour with it.
      if (material) losses.add('vertex colours', 'not written under a material');
      else {
        const raw = accessor(json, bin, p.attributes.COLOR_0, 0), n = WIDTHS[json.accessors![p.attributes.COLOR_0].type];
        if (n === 4 && raw.some((v, i) => i % 4 === 3 && v !== 1)) losses.add(name, 'vertex alpha is not written');
        primvar('color3f', 'primvars:displayColor', raw.filter((_, i) => i % n < 3), 3);
      }
    }
    if (material) put(`rel material:binding = </Root/Materials/${materials[p.material!]}>`);
    close();
  };

  const nodes = json.nodes ?? [];
  const seen = new Set<number>();
  const writeNode = (index: number, used: Set<string>, depth: number): void => {
    const node = nodes[index] ?? fail(`${FN}: node ${index} is missing`);
    if (seen.has(index) || depth > 64) fail(`${FN}: node ${index} is in a cycle, has two parents or is nested deeper than 64`);
    seen.add(index);
    open(`def Xform "${identifier(node.name ?? `node${index}`, used)}"`);
    if (node.extensions?.KHR_node_visibility?.visible === false) put('token visibility = "invisible"');
    if (node.extensions?.KHR_lights_punctual) losses.add('lights', 'not written');
    if (node.camera !== undefined) losses.add('cameras', 'not written');
    if (node.skin !== undefined) losses.add('skins', 'the mesh is written at its bind pose');
    const order: string[] = [];
    if (node.matrix) {
      put(`matrix4d xformOp:transform = (${[0, 4, 8, 12].map((i) => tuple(node.matrix!.slice(i, i + 4))).join(', ')})`);
      order.push('xformOp:transform');
    } else {
      if (node.translation) { put(`double3 xformOp:translate = ${tuple(node.translation)}`); order.push('xformOp:translate'); }
      const q = node.rotation;
      if (q) { put(`quatf xformOp:orient = ${tuple([q[3], q[0], q[1], q[2]])}`); order.push('xformOp:orient'); }
      if (node.scale) { put(`float3 xformOp:scale = ${tuple(node.scale)}`); order.push('xformOp:scale'); }
    }
    if (order.length > 0) put(`uniform token[] xformOpOrder = [${order.map((o) => `"${o}"`).join(', ')}]`);
    const inside = new Set<string>();
    if (node.mesh !== undefined) {
      const mesh = json.meshes?.[node.mesh] ?? fail(`${FN}: mesh ${node.mesh} is missing`);
      mesh.primitives.forEach((p, i) => writePrimitive(p, identifier(`${mesh.name ?? 'mesh'}${mesh.primitives.length > 1 ? `_${i}` : ''}`, inside)));
    }
    for (const child of node.children ?? []) writeNode(child, inside, depth + 1);
    close();
  };

  lines.push('#usda 1.0', '(', '    defaultPrim = "Root"', '    metersPerUnit = 1', '    upAxis = "Y"', ')', '');
  open('def Xform "Root"');
  const used = new Set<string>(['Materials']);
  for (const root of json.scenes?.[json.scene ?? 0]?.nodes ?? []) writeNode(root, used, 0);
  // Inside the default prim, so that a file which references this one gets the materials with it.
  if (materials.length > 0) {
    open('def Scope "Materials"');
    (json.materials ?? []).forEach((m, i) => writeMaterial(m, materials[i]));
    close();
  }
  close();
  files.unshift({ name: 'scene.usda', bytes: new TextEncoder().encode(`${lines.join('\n')}\n`) });
  return { usdz: writeZip(files), losses: losses.list() };
}

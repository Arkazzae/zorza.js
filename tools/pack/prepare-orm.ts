// Optional, offline preprocessing. Usage: node tools/pack/prepare-orm.ts source.glb prepared.glb
// Append new PNGs and preserve every existing index. In particular a colour map can share the input image.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { parseGlb, bufferViewBytes, type Glb, type GltfJson } from '../../src/pack/glb.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { crc32 } from '../../src/asset/pack-format.ts';
import { nodeCodecs } from './node-codecs.ts';

const MAX_FILE = 256 * 1024 ** 2;
const MAX_IMAGE_PIXELS = 4096 ** 2;
const MAX_TOTAL_PIXELS = 4 * MAX_IMAGE_PIXELS;
const align = (n: number) => Math.ceil(n / 4) * 4;

function entry(list: GltfJson[] | undefined, index: number, kind: string): GltfJson {
  if (!Number.isInteger(index) || index < 0 || !list?.[index]) throw Error('Missing ' + kind + ' ' + index);
  return list[index];
}

function sampling(j: GltfJson, info: GltfJson): string {
  const texture = entry(j.textures, info.index, 'texture');
  const s = texture.sampler === undefined ? {} : entry(j.samplers, texture.sampler, 'sampler');
  const { wrapS = 10497, wrapT = 10497, magFilter = 9729, minFilter = 9987 } = s;
  if (s.extensions || ![wrapS, wrapT].every(v => [33071, 33648, 10497].includes(v))
    || ![9728, 9729].includes(magFilter) || ![9728, 9729, 9984, 9985, 9986, 9987].includes(minFilter)) {
    throw Error('Unsupported sampler');
  }
  return JSON.stringify([wrapS, wrapT, magFilter, minFilter]);
}

function placement(info: GltfJson): string {
  if (Object.keys(info.extensions ?? {}).some(k => k !== 'KHR_texture_transform')) throw Error('Unsupported texture info extension');
  if (info.extensions?.KHR_texture_transform?.extensions) throw Error('Unsupported nested texture transform extension');
  const { offset = [0, 0], scale = [1, 1], rotation = 0, texCoord = info.texCoord ?? 0 } = info.extensions?.KHR_texture_transform ?? {};
  if (![0, 1].includes(texCoord) || !Number.isFinite(rotation)
    || ![offset, scale].every(v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite))) {
    throw Error('Invalid UV set or texture transform');
  }
  return JSON.stringify([texCoord, offset, scale, rotation]);
}

function* textureSlots(material: GltfJson): Generator<[string, GltfJson]> {
  const groups = [material, material.pbrMetallicRoughness, ...Object.entries(material.extensions ?? {})
    .filter(([name]) => name.startsWith('KHR_materials_')).map(([, group]) => group)];
  for (const group of groups) {
    for (const [key, ref] of Object.entries(group ?? {})) {
      if (key.endsWith('Texture')) yield [key, ref as GltfJson];
    }
  }
}

// Converted materials already checked every slot before replacing their indices. Check the
// remaining references against the original tables, without imposing a sampler or image format.
function checkReferences(j: GltfJson, converted: Set<number>): void {
  for (const [i, material] of j.materials.entries()) {
    if (converted.has(i)) continue;
    for (const [, ref] of textureSlots(material)) entry(j.textures, ref.index, 'texture');
  }
  for (const texture of j.textures) {
    const ext = texture.extensions;
    for (const source of [texture.source, ext?.EXT_texture_webp?.source, ext?.KHR_texture_basisu?.source, ext?.EXT_texture_avif?.source]) {
      if (source !== undefined) entry(j.images, source, 'image');
    }
  }
  function view(ref?: GltfJson) {
    if (ref?.bufferView !== undefined) entry(j.bufferViews, ref.bufferView, 'bufferView');
  }
  for (const image of j.images) view(image);
  for (const accessor of j.accessors ?? []) {
    view(accessor);
    view(accessor.sparse?.indices);
    view(accessor.sparse?.values);
  }
  for (const mesh of j.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) view(primitive.extensions?.KHR_draco_mesh_compression);
  }
}

function png(glb: Glb, texture: GltfJson, remaining: number) {
  const j = glb.json;
  if (texture.extensions) throw Error('Compressed or extended texture source');
  const image = entry(j.images, texture.source, 'image');
  if (image.mimeType !== 'image/png' || image.uri !== undefined || image.extensions) {
    throw Error('Expected embedded PNG, got ' + (image.mimeType ?? 'external image'));
  }
  const view = entry(j.bufferViews, image.bufferView, 'bufferView');
  if (view.extensions || view.byteStride !== undefined) throw Error('Compressed or interleaved image bufferView');
  const bytes = bufferViewBytes(glb, image.bufferView, 'image');
  if (bytes.length < 33) throw Error('Truncated PNG');
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const pixels = data.getUint32(16) * data.getUint32(20);
  if (pixels > MAX_IMAGE_PIXELS || pixels > remaining) throw Error('PNG pixel budget exceeded');
  if (bytes[24] > 8) throw Error('Converting a 16-bit PNG would lose precision');
  for (let at = 8; at < bytes.length;) {
    if (at + 12 > bytes.length) throw Error('Truncated PNG chunk');
    const end = at + 8 + data.getUint32(at);
    if (end + 4 > bytes.length || crc32(bytes.subarray(at + 4, end)) !== data.getUint32(end)) throw Error('Invalid PNG chunk or CRC');
    const type = data.getUint32(at + 4);
    if (type === 0x6163544c) throw Error('Animated PNG is unsupported');
    if (type === 0x49454e44 && (end !== at + 8 || end + 4 !== bytes.length)) throw Error('Invalid PNG end chunk');
    at = end + 4;
  }
  return decodePngPixels(bytes, nodeCodecs.inflate);
}

function container(json: GltfJson, parts: readonly Uint8Array[], length: number): Uint8Array {
  json.buffers[0].byteLength = length;
  const text = Buffer.from(JSON.stringify(json));
  const bin = 20 + align(text.length);
  const size = bin + 8 + align(length);
  if (size > MAX_FILE) throw Error('Output GLB exceeds 256 MiB');
  const out = Buffer.alloc(size);
  out.writeUInt32LE(0x46546c67);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(size, 8);
  out.writeUInt32LE(align(text.length), 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  out.set(text, 20);
  out.fill(32, 20 + text.length, bin);
  out.writeUInt32LE(align(length), bin);
  out.writeUInt32LE(0x004e4942, bin + 4);
  let at = bin + 8;
  for (const part of parts) {
    out.set(part, at);
    at += align(part.length);
  }
  return out;
}

/** All or nothing. No-op inputs retain even their original JSON formatting. */
export function prepareOrm(input: Uint8Array, file = 'input.glb'): { bytes: Uint8Array; converted: number[] } {
  if (input.length > MAX_FILE) throw Error('Input GLB exceeds 256 MiB');
  const glb = parseGlb(input, file);
  const j = glb.json;
  const header = new DataView(input.buffer, input.byteOffset, input.length);
  const bin = 20 + header.getUint32(12, true);
  if (glb.buffers.length !== 1 || bin % 4 || bin + 8 > input.length || header.getUint32(8, true) !== input.length
    || header.getUint32(bin + 4, true) !== 0x004e4942 || header.getUint32(bin, true) !== align(glb.buffers[0].length)
    || bin + 8 + align(glb.buffers[0].length) !== input.length) throw Error('Expected just JSON and one embedded BIN chunk');
  const animated = new Set<number>();
  for (const animation of j.animations ?? []) {
    for (const channel of animation.channels ?? []) {
      const pointer = channel.target?.extensions?.KHR_animation_pointer?.pointer;
      if (typeof pointer !== 'string') continue;
      const match = /^\/materials\/(\d+)\/(?:occlusionTexture|pbrMetallicRoughness\/metallicRoughnessTexture)(?:\/|$)/.exec(pointer);
      if (match) animated.add(Number(match[1]));
      if (/^\/(textures|images|samplers)\//.test(pointer)) throw Error('Animated texture or sampler source');
    }
  }
  const parts = [glb.buffers[0]];
  // Only original indices are valid as inputs. Appending a texture for one material must not
  // accidentally resolve a dangling reference in a later material.
  const sources = { ...j, textures: j.textures?.slice(), images: j.images?.slice(), bufferViews: j.bufferViews?.slice() };
  const original = { ...glb, json: sources };
  const converted: number[] = [];
  const reused = new Map<string, number>();
  let length = parts[0].length, remaining = MAX_TOTAL_PIXELS;
  for (const [index, m] of (j.materials ?? []).entries()) {
    const ao = m.occlusionTexture;
    if (!ao || m.extensions?.KHR_materials_unlit) continue;
    try {
      const pbr = m.pbrMetallicRoughness ??= {};
      const mr = pbr.metallicRoughnessTexture;
      if (animated.has(index)) throw Error('Animated AO or metallic-roughness texture');
      if (ao.strength !== undefined && (!Number.isFinite(ao.strength) || ao.strength < 0 || ao.strength > 1)) {
        throw Error('Expected occlusion strength in [0, 1]');
      }
      const uv = placement(ao);
      if (mr && placement(mr) !== uv) throw Error('Incompatible UV set or texture transform');
      const a = entry(sources.textures, ao.index, 'texture');
      const b = mr ? entry(sources.textures, mr.index, 'texture') : undefined;
      if (a.extensions || b?.extensions) throw Error('Compressed or extended texture source');
      entry(sources.images, a.source, 'image');
      if (b) entry(sources.images, b.source, 'image');
      if (b && a.source === b.source) continue;
      // Inserting an ORM slot must preserve the sampler chosen for every other map.
      const sampler = sampling(sources, ao);
      for (const [key, ref] of textureSlots(m)) {
        if (sampling(sources, ref) !== sampler) throw Error('Incompatible sampler on ' + key);
      }
      const key = JSON.stringify([a.source, b?.source ?? null, a.sampler ?? null]);
      let target = reused.get(key);
      if (target === undefined) {
        const { width, height, rgba } = png(original, a, remaining);
        remaining -= width * height;
        const metal = b && png(original, b, remaining);
        if (metal && (width !== metal.width || height !== metal.height)) throw Error('Image sizes differ');
        if (metal) remaining -= width * height;
        for (let i = 0; i < rgba.length; i += 4) {
          rgba[i + 1] = metal ? metal.rgba[i + 1] : 255;
          rgba[i + 2] = metal ? metal.rgba[i + 2] : 255;
          rgba[i + 3] = 255;
        }
        const image = encodeRgbaPng(width, height, rgba, nodeCodecs.deflateRaw);
        const byteOffset = align(length);
        length = byteOffset + image.length;
        if (length > MAX_FILE) throw Error('Output BIN exceeds 256 MiB');
        const bufferView = j.bufferViews.push({ buffer: 0, byteOffset, byteLength: image.length }) - 1;
        parts.push(image);
        const source = j.images.push({ name: 'ORM-' + index, mimeType: 'image/png', bufferView }) - 1;
        target = j.textures.push({ source, sampler: a.sampler }) - 1;
        reused.set(key, target);
      }
      ao.index = target;
      pbr.metallicRoughnessTexture = mr ? { ...mr, index: target }
        : { index: target, texCoord: ao.texCoord, extensions: ao.extensions };
      converted.push(index);
    } catch (error) {
      throw Error(file + ' materials[' + index + '] ' + (m.name ?? '') + ': ' + (error as Error).message);
    }
  }
  if (converted.length) checkReferences(sources, new Set(converted));
  return { bytes: converted.length ? container(j, parts, length) : input, converted };
}

if (import.meta.main) {
  try {
    const [input, output, ...extra] = process.argv.slice(2);
    if (!input || !output || extra.length) throw Error('Usage: node tools/pack/prepare-orm.ts input.glb output.glb');
    const info = statSync(input);
    if (!info.isFile() || info.size > MAX_FILE) throw Error('Expected a regular GLB up to 256 MiB');
    const { bytes, converted } = prepareOrm(readFileSync(input), input);
    writeFileSync(output, bytes, { flag: 'wx' });
    console.log(JSON.stringify({ output, converted, bytes: bytes.length }));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

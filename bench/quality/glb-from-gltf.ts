// A GLB assembled from a model that the sample repository holds only as .gltf
// with external files (bench/fetch-models.sh, ModelSpec.container). Nothing is
// decoded or re-encoded: every external buffer and image is copied byte for
// byte into the one BIN chunk, images become buffer views with their MIME
// type, and the rest of the JSON is left as the file has it. All three engines
// then read the same GLB, as they do for every other model.
//
//   node bench/quality/glb-from-gltf.ts <dir> <name>   reads <dir>/<name>.gltf, writes <dir>/<name>.glb

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

/** The GLB of a .gltf whose buffers and images are files next to it; `read` returns a file's bytes by URI. */
export function glbFromGltf(gltf: string, read: (uri: string) => Uint8Array): Uint8Array {
  const json = JSON.parse(gltf);
  const parts: Uint8Array[] = [];
  let length = 0;
  /** Appends bytes on a 4-byte boundary; returns their offset in the BIN chunk. */
  const append = (bytes: Uint8Array): number => {
    const pad = (4 - (length % 4)) % 4;
    if (pad) { parts.push(new Uint8Array(pad)); length += pad; }
    const at = length;
    parts.push(bytes);
    length += bytes.length;
    return at;
  };
  const uriOf = (u: unknown, what: string): string => {
    if (typeof u !== 'string' || u.startsWith('data:') || /^[a-z]+:\/\//i.test(u)) throw new Error(`${what}: only relative file URIs are assembled (got ${String(u).slice(0, 40)})`);
    return decodeURIComponent(u);
  };

  const buffers: any[] = json.buffers ?? [];
  const bufferAt = buffers.map((b, i) => {
    if (b.uri === undefined) throw new Error(`buffers[${i}] has no URI: the file is a GLB already`);
    const bytes = read(uriOf(b.uri, `buffers[${i}]`));
    if (bytes.length < b.byteLength) throw new Error(`buffers[${i}] is ${bytes.length} bytes, the file says ${b.byteLength}`);
    return append(bytes.subarray(0, b.byteLength));
  });
  for (const v of json.bufferViews ?? []) {
    v.byteOffset = (v.byteOffset ?? 0) + bufferAt[v.buffer];
    v.buffer = 0;
  }
  json.bufferViews ??= [];
  for (const [i, img] of (json.images ?? []).entries()) {
    if (img.uri === undefined) continue;
    const uri = uriOf(img.uri, `images[${i}]`);
    const mimeType = img.mimeType ?? MIME[uri.split('.').pop()?.toLowerCase() ?? ''];
    if (!mimeType) throw new Error(`images[${i}]: no MIME type for ${uri}`);
    const bytes = read(uri);
    json.bufferViews.push({ buffer: 0, byteOffset: append(bytes), byteLength: bytes.length });
    img.bufferView = json.bufferViews.length - 1;
    img.mimeType = mimeType;
    delete img.uri;
  }
  const bin = new Uint8Array(Math.ceil(length / 4) * 4);
  let o = 0;
  for (const p of parts) { bin.set(p, o); o += p.length; }
  json.buffers = [{ byteLength: length }];

  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonChunk = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
  jsonChunk.set(text);
  const out = new Uint8Array(12 + 8 + jsonChunk.length + 8 + bin.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jsonChunk.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  dv.setUint32(20 + jsonChunk.length, bin.length, true); dv.setUint32(24 + jsonChunk.length, 0x004e4942, true);
  out.set(bin, 28 + jsonChunk.length);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, name] = process.argv.slice(2);
  if (!dir || !name) {
    console.error('usage: node bench/quality/glb-from-gltf.ts <dir> <name>');
    process.exit(2);
  }
  const glb = glbFromGltf(readFileSync(join(dir, `${name}.gltf`), 'utf8'), (uri) => new Uint8Array(readFileSync(join(dir, uri))));
  writeFileSync(join(dir, `${name}.glb`), glb);
  console.log(`assembled ${name}.glb (${glb.length} bytes)`);
}

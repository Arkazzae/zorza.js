// Assemble JSON glTF in the caller's environment. Only the resolver can do I/O.
// The packer still validates accessors, decodes images and checks required extensions.
import type { GltfJson } from './glb.ts';
import { BUDGET_BYTES_CAP, BUDGET_BYTES_FLOOR, GlbError } from './limits.ts';
import { MESHOPT_EXTENSIONS } from './meshopt.ts';

/** Options for glbFromGltf. @experimental */
export interface GltfOptions {
  /** Return bytes for one relative URI, exactly as written. Throw or reject for missing files. */
  readonly resolve?: (uri: string, signal?: AbortSignal) => Uint8Array | Promise<Uint8Array>;
  /** Combined size of decoded data URIs and resolver results, in bytes. At most 2 GiB. @default 268435456 */
  readonly maxBytes?: number;
  /** Stop waiting for the current resource and skip later ones. Passed to the resolver. */
  readonly signal?: AbortSignal;
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif', ktx2: 'image/ktx2',
};

interface Source {
  uri: string;
  what: string;
  /** For data URIs, the start of the body. */
  body?: number;
  base64?: boolean;
  mimeType?: string;
}

function source(uri: unknown, what: string): Source {
  if (typeof uri !== 'string' || !uri) throw new GlbError(`glbFromGltf: ${what} needs a URI`);
  if (/^data:/i.test(uri)) {
    const comma = uri.indexOf(',');
    if (comma < 0) throw new GlbError(`glbFromGltf: ${what} data URI has no comma`);
    const header = uri.slice(5, comma);
    return { uri, what, body: comma + 1, base64: /;base64$/i.test(header), mimeType: header.split(';', 1)[0].toLowerCase() };
  }
  let path: string;
  try {
    path = decodeURIComponent(uri.split(/[?#]/, 1)[0]);
  } catch {
    throw new GlbError(`glbFromGltf: ${what} has a broken URI escape`);
  }
  // Reject absolute, protocol-relative and drive paths even when escaped. The resolver owns the base and access policy.
  if (!path || /^[\s/]|^[a-z][a-z0-9+.-]*:|[\\\x00-\x1f\x7f]/i.test(path)) {
    throw new GlbError(`glbFromGltf: ${what} needs a relative or data URI`);
  }
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? '';
  return { uri, what, mimeType: Object.hasOwn(MIME, ext) ? MIME[ext] : undefined };
}

function checkSize(size: number, left: number, what: string): void {
  if (size > left) throw new GlbError(`glbFromGltf: ${what} exceeds maxBytes (${left} bytes remaining)`);
}

function decodeData({ uri, what, body, base64 }: Source, left: number): Uint8Array {
  const text = uri.slice(body);
  if (base64) {
    // At most three URI characters per encoded digit. Count padding before allocating the decoded bytes.
    if (text.length > 12 * Math.ceil(left / 3)) {
      throw new GlbError(`glbFromGltf: ${what} encoded data exceeds maxBytes`);
    }
    let binary: string;
    try {
      const digits = decodeURIComponent(text).replace(/[\t\n\f\r ]/g, '');
      const end = digits.length - (digits.endsWith('==') ? 2 : digits.endsWith('=') ? 1 : 0);
      checkSize(Math.floor(end * 3 / 4), left, what);
      binary = atob(digits);
    } catch (error) {
      if (error instanceof GlbError) throw error;
      throw new GlbError(`glbFromGltf: ${what} has invalid base64`);
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return decodePercentBytes(text, left, what);
}

/** Percent escapes represent arbitrary bytes, including values that are invalid UTF-8. */
export function decodePercentBytes(text: string, left: number, what: string): Uint8Array {
  // Every chunk stays live until assembly. Size its backing store by decoded bytes, including for mixed
  // literal and escaped text. A subarray of the encoded length could retain three times the bytes charged.
  checkSize(Math.ceil(text.length / 3), left, what);
  let length = 0;
  for (let i = 0; i < text.length; i += text[i] === '%' ? 3 : 1) length++;
  checkSize(length, left, what);
  const bytes = new Uint8Array(length);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '%') {
      const pair = text.slice(i + 1, i + 3);
      if (!/^[\da-f]{2}$/i.test(pair)) throw new GlbError(`glbFromGltf: ${what} has a broken data URI escape`);
      bytes[n++] = parseInt(pair, 16);
      i += 2;
    } else {
      if (text.charCodeAt(i) > 127) throw new GlbError(`glbFromGltf: ${what} data URI needs percent-encoded bytes`);
      bytes[n++] = text.charCodeAt(i);
    }
  }
  return bytes;
}

// Stop waiting even for a resolver that ignores the signal. Observe any late rejection after cancellation.
function external({ uri, what }: Source, { resolve, signal }: GltfOptions): Uint8Array | Promise<Uint8Array> {
  if (!resolve) throw new GlbError(`glbFromGltf: ${what} needs a resolver for ${uri.slice(0, 100)}`);
  const failed = (): never => {
    signal?.throwIfAborted();
    throw new GlbError(`glbFromGltf: cannot resolve ${what} at ${uri.slice(0, 100)}`);
  };
  try {
    const result = resolve(uri, signal);
    if (result instanceof Uint8Array) return result;
    if (!signal) return Promise.resolve(result).catch(failed);
    return new Promise<Uint8Array>((accept, reject) => {
      const abort = (): void => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      Promise.resolve(result).then(
        bytes => { signal.removeEventListener('abort', abort); accept(bytes); },
        error => { signal.removeEventListener('abort', abort); reject(error); },
      );
    }).catch(failed);
  } catch {
    return failed();
  }
}

function entries(json: GltfJson, key: string): GltfJson[] {
  const items = json[key];
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new GlbError(`glbFromGltf: ${key} must be an array of objects`);
  }
  return items;
}

/** Appending image views must never make a missing geometry view valid. Check the original table before I/O. */
function checkGeometryViews(json: GltfJson, count: number): void {
  const check = (index: unknown, path: string): void => {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count) {
      throw new GlbError(`glbFromGltf: ${path}.bufferView must refer to an original buffer view`);
    }
  };
  for (const [i, accessor] of entries(json, 'accessors').entries()) {
    // Implicit zeros and Draco attributes can omit the base view.
    if (accessor.bufferView !== undefined) check(accessor.bufferView, `accessors[${i}]`);
    if (accessor.sparse !== undefined) {
      check(accessor.sparse?.indices?.bufferView, `accessors[${i}].sparse.indices`);
      check(accessor.sparse?.values?.bufferView, `accessors[${i}].sparse.values`);
    }
  }
  for (const [i, mesh] of entries(json, 'meshes').entries()) {
    for (const [j, primitive] of entries(mesh, 'primitives').entries()) {
      const draco = primitive.extensions?.KHR_draco_mesh_compression;
      if (draco !== undefined) check(draco?.bufferView, `meshes[${i}].primitives[${j}].extensions.KHR_draco_mesh_compression`);
    }
  }
}

const align = (n: number): number => Math.ceil(n / 4) * 4;

/**
 * Converts JSON glTF 2 to GLB for buildPack. Resolves external files in order, never fetches a URI itself.
 * Returns a self-contained byte array and leaves the caller's files untouched.
 * @experimental
 */
export async function glbFromGltf(gltf: string, options: GltfOptions = {}): Promise<Uint8Array> {
  const { signal, resolve, maxBytes = BUDGET_BYTES_FLOOR } = options;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BUDGET_BYTES_CAP) {
    throw new GlbError(`glbFromGltf: maxBytes must be an integer from 1 to ${BUDGET_BYTES_CAP}`);
  }
  let json: GltfJson;
  try {
    json = JSON.parse(gltf);
  } catch {
    throw new GlbError('glbFromGltf: invalid JSON');
  }
  if (typeof json?.asset?.version !== 'string' || !/^2\.\d+$/.test(json.asset.version)) {
    throw new GlbError('glbFromGltf: expected a glTF 2 asset');
  }

  const buffers = entries(json, 'buffers'), views = entries(json, 'bufferViews'), images = entries(json, 'images');
  checkGeometryViews(json, views.length);
  const required = Array.isArray(json.extensionsRequired) ? json.extensionsRequired : [];
  const fallback: GltfJson[] = [];
  const parts: { source: Source; length?: number; image?: GltfJson }[] = [];
  let declared = 0, length = 0;
  const locations = buffers.map((b, i) => {
    const what = `buffers[${i}]`;
    if (!Number.isSafeInteger(b.byteLength) || b.byteLength < 1) {
      throw new GlbError(`glbFromGltf: ${what} needs a positive byteLength`);
    }
    // A meshopt placeholder has no bytes. Its views must still address it after combining the real buffers.
    if (b.uri === undefined && MESHOPT_EXTENSIONS.some(name => required.includes(name) || b.extensions?.[name]?.fallback === true)) {
      return { buffer: fallback.push(b), offset: 0 };
    }
    declared += b.byteLength;
    checkSize(declared, maxBytes, what);
    const offset = align(length);
    length = offset + b.byteLength;
    parts.push({ source: source(b.uri, what), length: b.byteLength });
    return { buffer: 0, offset };
  });

  // Check original ranges first. A short buffer must not become readable by spilling into the next part.
  const relocate = (span: GltfJson, what: string): void => {
    const { buffer, byteOffset = 0, byteLength } = span ?? {};
    if (!Number.isInteger(buffer) || !locations[buffer] || !Number.isSafeInteger(byteOffset) || byteOffset < 0 ||
        !Number.isSafeInteger(byteLength) || byteLength < 1 || byteOffset + byteLength > buffers[buffer].byteLength) {
      throw new GlbError(`glbFromGltf: ${what} is outside its original buffer`);
    }
    span.byteOffset = locations[buffer].offset + byteOffset;
    span.buffer = locations[buffer].buffer;
  };
  for (const [i, view] of views.entries()) {
    relocate(view, `bufferViews[${i}]`);
    for (const name of MESHOPT_EXTENSIONS) {
      const ext = view.extensions?.[name];
      if (ext !== undefined) relocate(ext, `bufferViews[${i}].extensions.${name}`);
    }
  }

  for (const [i, image] of images.entries()) {
    const what = `images[${i}]`;
    if (image.uri !== undefined) {
      if (image.bufferView !== undefined) throw new GlbError(`glbFromGltf: ${what} has both uri and bufferView`);
      const src = source(image.uri, what);
      if (image.mimeType === undefined) image.mimeType = src.mimeType;
      parts.push({ source: src, image });
    } else if (!Number.isInteger(image.bufferView) || !views[image.bufferView]) {
      throw new GlbError(`glbFromGltf: ${what} needs a URI or an existing bufferView`);
    }
    if (!Object.values(MIME).includes(image.mimeType)) throw new GlbError(`glbFromGltf: ${what} needs a supported image MIME type`);
  }

  const chunks: Uint8Array[] = [];
  let left = maxBytes;
  for (const { source: src, length: size, image } of parts) {
    signal?.throwIfAborted();
    checkSize(size ?? 1, left, src.what);
    // A synchronous resolver may reuse its storage in another conversion on the same turn.
    const resource = src.body === undefined ? external(src, { signal, resolve }) : decodeData(src, left);
    const bytes = resource instanceof Uint8Array ? resource : await resource;
    signal?.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.length < (size ?? 1)) {
      throw new GlbError(`glbFromGltf: ${src.what} needs at least ${size ?? 1} bytes as a Uint8Array`);
    }
    checkSize(bytes.length, left, src.what);
    left -= bytes.length;
    if (image) {
      length = align(length);
      image.bufferView = views.push({ buffer: 0, byteOffset: length, byteLength: bytes.length }) - 1;
      length += bytes.length;
      delete image.uri;
    }
    // Copy resolver output before the next request, including Node buffers backed by a shared scratch array.
    chunks.push(src.body === undefined ? new Uint8Array(bytes.subarray(0, size)) : bytes.subarray(0, size));
  }
  if (views.length) json.bufferViews = views;
  if (length) json.buffers = [{ byteLength: length }, ...fallback];
  else if (fallback.length) throw new GlbError('glbFromGltf: meshopt fallback needs a real buffer');
  return assemble(json, length, chunks);
}

function assemble(json: GltfJson, length: number, chunks: Uint8Array[]): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const bin = 20 + align(text.length);
  const total = bin + (length ? 8 + align(length) : 0);
  if (total > 0xffffffff) throw new GlbError('glbFromGltf: GLB exceeds its 32-bit file length');
  const out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, bin - 20, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  out.fill(32, 20 + text.length, bin);
  if (length) {
    dv.setUint32(bin, align(length), true);
    dv.setUint32(bin + 4, 0x004e4942, true);
    let at = bin + 8;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += align(chunk.length);
    }
  }
  return out;
}

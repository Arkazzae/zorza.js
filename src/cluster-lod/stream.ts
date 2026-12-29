import { checkClusterMesh, clusterIndices } from '../core/cluster-lod.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { meshIndices, type ClusterMesh } from './mesh.ts';

interface Level {
  readonly error: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly indexBytes: number;
  readonly indexFormat: MeshDesc['indexFormat'];
  readonly bytes: number;
  readonly firstPage: number;
  readonly checksums: readonly number[];
}

/** JSON metadata. Pages hold the vertex and index bytes and, for the finest level, the view-dependent hierarchy. */
export interface ClusterManifest {
  readonly version: 1;
  readonly pageBytes: number;
  readonly levels: readonly Level[];
  readonly name: string;
  readonly material: number;
  readonly aabbMin: readonly number[];
  readonly aabbMax: readonly number[];
  readonly uvMin: readonly number[];
  readonly uvMax: readonly number[];
  readonly pick: boolean;
  readonly stretch: boolean;
  readonly radius: number;
  readonly pixelError: number;
  readonly groupCount: number;
  readonly clusterCount: number;
}

export type ClusterPageReader = (page: number, signal: AbortSignal) => Promise<Uint8Array>;

// Detect accidental page substitution or corruption. The manifest must come from the trusted asset catalogue.
export function checksum(bytes: Uint8Array): number {
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 16777619);
  return hash >>> 0;
}

function align(n: number): number { return Math.ceil(n / 8) * 8; }

/** Each intermediate level is independently drawable, including when a finer download stops half way. */
export function packClusterMesh(mesh: ClusterMesh, pageBytes = 128 * 1024): { manifest: ClusterManifest; pages: Uint8Array[] } {
  if (!Number.isSafeInteger(pageBytes) || pageBytes < 64 || pageBytes > 16 * 1024 * 1024) throw new RangeError('Invalid cluster page size');
  const lod = mesh.clusterLod, sub = mesh.submeshes[0];
  if (('material' in mesh && typeof mesh.material === 'string') || !Number.isSafeInteger(sub?.material) || sub.material < 0) {
    throw new RangeError('Resolve named materials to numeric indices before packing cluster pages');
  }
  if (!lod || mesh.attributes?.length || mesh.vertexColors || mesh.vertices.length !== 24 * mesh.vertexCount) {
    throw new RangeError('Packing requires a mesh built with a cluster hierarchy');
  }
  checkClusterMesh(mesh, lod);
  const levels: Level[] = [], pages: Uint8Array[] = [], pool = meshIndices(mesh);
  function add(error: number, vertices: Uint8Array, indices: Uint8Array, indexFormat: MeshDesc['indexFormat'], indexCount: number): void {
    const firstPage = pages.length, checksums: number[] = [];
    const size = align(vertices.length + indices.length);
    const bytes = new Uint8Array(size + (error ? 0 : lod!.groups.byteLength + lod!.clusters.byteLength));
    bytes.set(vertices);
    bytes.set(indices, vertices.length);
    if (!error) {
      new Float64Array(bytes.buffer, size, lod!.groups.length).set(lod!.groups);
      new Int32Array(bytes.buffer, size + lod!.groups.byteLength).set(lod!.clusters);
    }
    for (let i = 0; i < bytes.length; i += pageBytes) {
      const page = bytes.slice(i, i + pageBytes);
      pages.push(page);
      checksums.push(checksum(page));
    }
    levels.push({ error, vertexCount: vertices.length / 24, indexCount, indexFormat, indexBytes: indices.length,
      bytes: bytes.length, firstPage, checksums });
  }
  // Sweep group errors once. Keep a cut when it halves the index cost, plus the resident root.
  const delta = new Int32Array(lod.groups.length / 5), c = lod.clusters;
  for (let i = 0; i < c.length; i += 4) {
    if (c[i] >= 0) delta[c[i]] += c[i + 3];
    if (c[i + 1] >= 0) delta[c[i + 1]] -= c[i + 3];
  }
  const sorted = Array.from(delta.keys()).sort((a, b) => lod.groups[5 * a + 4] - lod.groups[5 * b + 4]);
  let target = sub.indexCount / 2, count = sub.indexCount;
  const cuts: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    count += delta[sorted[i]];
    const error = lod.groups[sorted[i] * 5 + 4];
    if (i + 1 < sorted.length && (count > target || lod.groups[sorted[i + 1] * 5 + 4] === error)) continue;
    if (error > 0) cuts.push(error);
    target = count / 2;
  }
  for (const error of cuts.reverse()) {
    const cut = clusterIndices(lod, pool, error);
    const map = new Int32Array(mesh.vertexCount).fill(-1);
    const vertices = new Uint8Array(24 * Math.min(cut.length, mesh.vertexCount));
    let n = 0;
    for (let i = 0; i < cut.length; i++) {
      const v = cut[i];
      if (map[v] < 0) {
        vertices.set(mesh.vertices.subarray(24 * v, 24 * v + 24), 24 * n);
        map[v] = n++;
      }
      cut[i] = map[v];
    }
    const indices = n <= 65535 ? new Uint16Array(cut) : cut;
    add(error, vertices.subarray(0, 24 * n), new Uint8Array(indices.buffer), n <= 65535 ? 'uint16' : 'uint32', cut.length);
  }
  // A shadow caster cut ends the pool, and streamed meshes do not carry one.
  const whole = lod.caster ? mesh.indices.subarray(0, lod.caster[0] * pool.BYTES_PER_ELEMENT) : mesh.indices;
  add(0, mesh.vertices, whole, mesh.indexFormat, sub.indexCount);
  return { manifest: { version: 1, name: mesh.name, material: sub.material, levels, pageBytes,
    aabbMin: Array.from(mesh.aabbMin), aabbMax: Array.from(mesh.aabbMax), uvMin: Array.from(mesh.uvMin), uvMax: Array.from(mesh.uvMax),
    pick: !!mesh.pick, stretch: !!mesh.stretch, radius: lod.radius, pixelError: lod.pixelError,
    groupCount: lod.groups.length / 5, clusterCount: lod.clusters.length / 4 }, pages };
}

/** A complete resident root plus at most one current cut and one incoming buffer, all charged to budgetBytes.
 * The application owns the GPU allocation. Publish stream.mesh through the scene editor once request resolves true. */
export class ClusterStream {
  readonly #manifest: ClusterManifest;
  readonly #read: ClusterPageReader;
  readonly #budget: number;
  readonly #root: MeshDesc;
  #current: MeshDesc;
  #level = 0;
  #pending?: AbortController;
  #wake?: () => void;
  #loading = 0;
  #uploaded = 0;
  #fallback = 0;

  private constructor(m: ClusterManifest, read: ClusterPageReader, budget: number, root: MeshDesc) {
    this.#manifest = m;
    this.#read = read;
    this.#budget = budget;
    this.#current = this.#root = root;
  }

  static async open(manifest: ClusterManifest, read: ClusterPageReader, budgetBytes: number, signal?: AbortSignal): Promise<ClusterStream> {
    const m = structuredClone(manifest);
    if (!(m.pixelError >= 0 && Number.isFinite(m.pixelError) && m.radius > 0 && Number.isFinite(m.radius)) ||
        !Number.isSafeInteger(m.material) || m.material < 0 || m.version !== 1 || !Number.isSafeInteger(m.pageBytes) || m.pageBytes < 64 || m.pageBytes > 16777216 ||
        !Number.isSafeInteger(budgetBytes) || !m.levels.length || !Number.isSafeInteger(m.groupCount) || m.groupCount <= 0 ||
        !Number.isSafeInteger(m.clusterCount) || m.clusterCount <= 0) throw new RangeError('Invalid cluster manifest');
    let page = 0, last = Infinity;
    for (const l of m.levels) {
      const width = l.indexFormat === 'uint16' ? 2 : l.indexFormat === 'uint32' ? 4 : 0;
      const bytes = align(l.vertexCount * 24 + l.indexBytes) + (l.error ? 0 : m.groupCount * 40 + m.clusterCount * 16);
      if (!Number.isSafeInteger(l.vertexCount) || l.vertexCount <= 0 || !width || !Number.isSafeInteger(l.indexBytes) || l.indexBytes % width ||
          !Number.isSafeInteger(l.indexCount) || l.indexCount <= 0 || l.indexCount % 3 || l.indexBytes < l.indexCount * width ||
          !(l.error >= 0 && l.error < last) || !Number.isSafeInteger(bytes) || bytes !== l.bytes || l.firstPage !== page ||
          l.checksums.length !== Math.ceil(bytes / m.pageBytes)) throw new RangeError('Invalid cluster level');
      page += l.checksums.length;
      last = l.error;
    }
    if (last !== 0 || m.levels[0].bytes > budgetBytes) throw new RangeError('Missing full level or insufficient cluster root budget');
    const root = await load(m, read, 0, signal ?? new AbortController().signal);
    return new ClusterStream(m, read, budgetBytes, root);
  }

  get mesh(): MeshDesc { return this.#current; }
  get level(): number { return this.#level; }
  get residentBytes(): number { return this.#manifest.levels[0].bytes + (this.#level ? this.#manifest.levels[this.#level].bytes : 0); }
  get loadingBytes(): number { return this.#loading; }
  /** Payload size of the latest request that switched levels, zero for a failed or skipped request.
   * Scene edits report GPU upload bytes separately, including padding and arena changes. */
  get uploadBytes(): number { return this.#uploaded; }
  get fallbackFrames(): number { return this.#fallback; }
  /** Call once each frame. A full hierarchy meets the requested fixed error by exposing its exact draw. */
  sample(error: number): MeshDesc {
    if (this.#manifest.levels[this.#level].error > error) this.#fallback++;
    return this.#current;
  }

  cancel(): void { this.#pending?.abort(); }

  /** Select the coarsest level within absolute object-space error. A late request cannot replace a newer cut. */
  async request(error: number, signal?: AbortSignal): Promise<boolean> {
    if (!(error >= 0)) { this.#uploaded = 0; throw new RangeError('Invalid cluster request error'); }
    const levels = this.#manifest.levels, wanted = levels.findIndex(l => l.error <= error);
    const previous = this.#pending;
    const controller = new AbortController(), abort = () => controller.abort();
    this.#pending = controller;
    this.#uploaded = 0;
    previous?.abort();
    const bytes = wanted === 0 ? 0 : levels[wanted].bytes;
    let reserved = 0;
    try {
      if (signal?.aborted || controller.signal.aborted || wanted === this.#level || bytes + this.residentBytes > this.#budget) return false;
      signal?.addEventListener('abort', abort, { once: true });
      // An aborted reader can still hold its complete buffer. Only the newest request
      // waits for space, and it can itself be cancelled before the old reader returns.
      while (bytes + this.residentBytes + this.#loading > this.#budget) {
        await new Promise<void>(resolve => {
          const wake = () => {
            if (this.#wake === wake) this.#wake = undefined;
            controller.signal.removeEventListener('abort', wake);
            resolve();
          };
          this.#wake = wake;
          controller.signal.addEventListener('abort', wake);
        });
        if (controller.signal.aborted) return false;
      }
      this.#loading += bytes;
      reserved = bytes;
      const next = wanted === 0 ? this.#root : await load(this.#manifest, this.#read, wanted, controller.signal);
      if (controller.signal.aborted) return false;
      this.#current = next;
      this.#level = wanted;
      this.#uploaded = next.vertices.length + next.indices.length;
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      this.#loading -= reserved;
      if (reserved) this.#wake?.();
      if (this.#pending === controller) this.#pending = undefined;
    }
  }
}

async function load(m: ClusterManifest, read: ClusterPageReader, level: number, signal: AbortSignal): Promise<MeshDesc> {
  const l = m.levels[level];
  signal.throwIfAborted();
  const bytes = new Uint8Array(l.bytes);
  for (let i = 0; i < l.checksums.length; i++) {
    const page = await read(l.firstPage + i, signal), offset = i * m.pageBytes;
    signal.throwIfAborted();
    if (page.length !== Math.min(m.pageBytes, l.bytes - offset) || checksum(page) !== l.checksums[i]) {
      throw new RangeError('Corrupt cluster page');
    }
    bytes.set(page, offset);
  }
  const v = l.vertexCount * 24, at = align(v + l.indexBytes);
  const mesh: MeshDesc = { name: m.name, layout: 'static', clusterStream: true, pick: m.pick, stretch: m.stretch,
    vertices: bytes.subarray(0, v), vertexCount: l.vertexCount, indexFormat: l.indexFormat,
    indices: bytes.subarray(v, v + l.indexBytes), submeshes: [{ firstIndex: 0, indexCount: l.indexCount, material: m.material }],
    aabbMin: m.aabbMin, aabbMax: m.aabbMax, uvMin: m.uvMin, uvMax: m.uvMax,
    clusterLod: l.error ? undefined : { radius: m.radius, pixelError: m.pixelError,
      groups: new Float64Array(bytes.buffer, at, 5 * m.groupCount),
      clusters: new Int32Array(bytes.buffer, at + m.groupCount * 40, 4 * m.clusterCount) } };
  if (mesh.clusterLod) checkClusterMesh(mesh, mesh.clusterLod);
  else for (const id of meshIndices(mesh)) if (id >= mesh.vertexCount) throw new RangeError('Cluster page index out of bounds');
  return mesh;
}

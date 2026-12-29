// Residency by group. A group's replacements (the clusters it consumes) are the unit: it may be split only when all of
// them are resident and every group above it may be split too. Pages hold whole clusters with their own vertices, and
// the drawn mesh is a pool of equal slots, so an arriving page is a bounded write and a byte budget fixes the pool.
import { checkClusterMesh, type ClusterLodData, type ClusterResidency } from '../core/cluster-lod.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { meshIndices, type ClusterMesh } from './mesh.ts';
import { checksum, type ClusterPageReader } from './stream.ts';

const VERTEX = 24;
/** Bytes of one group's bounds and error, and of one cluster's table row. */
const GROUP_BYTES = 40, CLUSTER_BYTES = 16;
/** A cluster of 256 vertices and 128 triangles fits. */
const MIN_PAGE = 8192, MAX_PAGE = 1024 * 1024;
/** Updates a page stays safe from eviction after its last use, and that a read survives without being wanted. */
const HOLD = 30;
/** A page in use gives its slot only to a request with more than this many times its projected error. */
const HYSTERESIS = 2;

export interface ClusterGroupPage {
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly checksum: number;
  /** The clusters in the page, in the order of its indices. */
  readonly clusters: readonly number[];
}

/** JSON metadata. Pages 0 to hierarchyChecksums.length − 1 hold the hierarchy, the rest follow `pages`. */
export interface ClusterGroupManifest {
  readonly version: 1;
  readonly kind: 'groups';
  readonly pageBytes: number;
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
  readonly hierarchyChecksums: readonly number[];
  readonly pages: readonly ClusterGroupPage[];
}

export interface ClusterGroupStreamOptions {
  /**
   * Bytes for the hierarchy, the slot pool and the pages being read. The pool is the mesh's vertex and index data; the
   * renderer's buffers hold one copy of it.
   */
  readonly budgetBytes: number;
  /**
   * Pages being read or waiting for their upload at once.
   * @default 4
   */
  readonly maxInFlight?: number;
  /**
   * Most vertex and index bytes one update() makes resident. At least one full slot.
   * @default 512 KiB
   */
  readonly uploadBytesPerFrame?: number;
  readonly signal?: AbortSignal;
}

/** Vertex ids of the leaf triangles taken from the source draw, so a full cut has its tangent splits bit for bit. */
function leafPool(mesh: ClusterMesh, lod: ClusterLodData): Uint32Array {
  const pool = Uint32Array.from(meshIndices(mesh)), v = mesh.vertices, source = mesh.submeshes[0].indexCount;
  const corner = (i: number) => {
    const at = v.byteOffset + i * VERTEX;
    return String.fromCharCode(...new Uint16Array(v.buffer, at, 3));
  };
  // Keyed by the three quantised positions, rotated to start at the smallest so the winding is kept.
  const key = (a: number, b: number, c: number) => {
    const x = corner(a), y = corner(b), z = corner(c);
    if (x <= y && x <= z) return [x + y + z, 0] as const;
    return y <= z ? [y + z + x, 1] as const : [z + x + y, 2] as const;
  };
  const found = new Map<string, number[]>();
  for (let t = 0; t < source; t += 3) {
    const [k, r] = key(pool[t], pool[t + 1], pool[t + 2]);
    let list = found.get(k);
    if (!list) found.set(k, list = []);
    list.push(pool[t + r], pool[t + (r + 1) % 3], pool[t + (r + 2) % 3]);
  }
  const c = lod.clusters;
  for (let i = 0; i < c.length; i += 4) {
    if (c[i] >= 0) continue;
    for (let t = c[i + 2]; t < c[i + 2] + c[i + 3]; t += 3) {
      const [k, r] = key(pool[t], pool[t + 1], pool[t + 2]), list = found.get(k);
      if (!list?.length) continue;
      const third = list.pop()!, second = list.pop()!, first = list.pop()!;
      pool[t + r] = first;
      pool[t + (r + 1) % 3] = second;
      pool[t + (r + 2) % 3] = third;
    }
  }
  return pool;
}

/**
 * Pages for {@link ClusterGroupStream}. The groups no group reduced come first in pages of their own, then each group's
 * replacements from the coarsest group down, sharing a page where they fit.
 */
export function packClusterGroups(mesh: ClusterMesh, pageBytes = 128 * 1024): { manifest: ClusterGroupManifest; pages: Uint8Array[] } {
  if (!Number.isSafeInteger(pageBytes) || pageBytes < MIN_PAGE || pageBytes > MAX_PAGE) throw new RangeError('Invalid cluster page size');
  const lod = mesh.clusterLod, sub = mesh.submeshes[0];
  if (('material' in mesh && typeof mesh.material === 'string') || !Number.isSafeInteger(sub?.material) || sub.material < 0) {
    throw new RangeError('Resolve named materials to numeric indices before packing cluster pages');
  }
  if (!lod || lod.residency || mesh.attributes?.length || mesh.vertexColors || mesh.vertices.length !== VERTEX * mesh.vertexCount) {
    throw new RangeError('Packing requires a mesh built with a cluster hierarchy');
  }
  checkClusterMesh(mesh, lod);
  const c = lod.clusters, groupCount = lod.groups.length / 5, clusterCount = c.length / 4;
  const pool = leafPool(mesh, lod);
  const units: number[][] = Array.from({ length: groupCount + 1 }, () => []);
  for (let k = 0; k < clusterCount; k++) units[c[4 * k + 1] + 1].push(k);

  const table = new Uint8Array(groupCount * GROUP_BYTES + clusterCount * CLUSTER_BYTES);
  new Float64Array(table.buffer, 0, 5 * groupCount).set(lod.groups);
  const rows = new Int32Array(table.buffer, groupCount * GROUP_BYTES, 4 * clusterCount);
  rows.set(c);
  for (let i = 2; i < rows.length; i += 4) rows[i] = 0;
  const out: Uint8Array[] = [], hierarchyChecksums: number[] = [];
  for (let i = 0; i < table.length; i += pageBytes) {
    const page = table.slice(i, i + pageBytes);
    out.push(page);
    hierarchyChecksums.push(checksum(page));
  }

  const pages: ClusterGroupPage[] = [];
  const local = new Int32Array(mesh.vertexCount).fill(-1);
  let vertices: number[] = [], indices: number[] = [], clusters: number[] = [];
  const fits = (n: number, m: number) => n * VERTEX + m * 2 <= pageBytes;
  function close(): void {
    if (!clusters.length) return;
    const bytes = new Uint8Array(vertices.length * VERTEX + indices.length * 2);
    vertices.forEach((v, i) => {
      bytes.set(mesh.vertices.subarray(v * VERTEX, (v + 1) * VERTEX), i * VERTEX);
      local[v] = -1;
    });
    new Uint16Array(bytes.buffer, vertices.length * VERTEX).set(indices);
    out.push(bytes);
    pages.push({ vertexCount: vertices.length, indexCount: indices.length, checksum: checksum(bytes), clusters });
    vertices = [];
    indices = [];
    clusters = [];
  }
  /** Distinct vertices `ids` add to the open page. */
  function added(ids: readonly number[]): number {
    const seen = new Set<number>();
    for (const k of ids) {
      for (let i = c[4 * k + 2], end = i + c[4 * k + 3]; i < end; i++) if (local[pool[i]] < 0) seen.add(pool[i]);
    }
    return seen.size;
  }
  function put(k: number): void {
    const first = c[4 * k + 2], count = c[4 * k + 3];
    for (let i = first; i < first + count; i++) {
      const v = pool[i];
      if (local[v] < 0) {
        local[v] = vertices.length;
        vertices.push(v);
      }
      indices.push(local[v]);
    }
    clusters.push(k);
  }
  for (let u = 0; u <= groupCount; u++) {
    // Slot 0 holds the clusters nothing consumes; then group ids from the coarsest, the last built.
    const unit = units[u === 0 ? 0 : groupCount + 1 - u];
    let size = 0;
    for (const k of unit) size += c[4 * k + 3];
    if (!fits(vertices.length + added(unit), indices.length + size)) close();
    for (const k of unit) {
      if (!fits(vertices.length + added([k]), indices.length + c[4 * k + 3])) close();
      if (!fits(added([k]), c[4 * k + 3])) throw new RangeError('A cluster does not fit in a page');
      put(k);
    }
    if (u === 0) close();
  }
  close();
  for (let i = hierarchyChecksums.length; i < out.length; i++) if (out[i].length > pageBytes) throw new RangeError('Cluster page overflow');
  return { manifest: { version: 1, kind: 'groups', pageBytes, name: mesh.name, material: sub.material,
    aabbMin: Array.from(mesh.aabbMin), aabbMax: Array.from(mesh.aabbMax), uvMin: Array.from(mesh.uvMin),
    uvMax: Array.from(mesh.uvMax), pick: !!mesh.pick, stretch: !!mesh.stretch, radius: lod.radius, pixelError: lod.pixelError,
    groupCount, clusterCount, hierarchyChecksums, pages }, pages: out };
}

interface Read {
  readonly page: number;
  readonly controller: AbortController;
  bytes?: Uint8Array;
}

/** The manifest's sizes, checked before anything is allocated. */
function checkManifest(m: ClusterGroupManifest): void {
  const vector = (v: readonly number[], n: number) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
  if (!(m.version === 1 && m.kind === 'groups' && Number.isSafeInteger(m.pageBytes) && m.pageBytes >= MIN_PAGE && m.pageBytes <= MAX_PAGE &&
      Number.isSafeInteger(m.material) && m.material >= 0 && m.pixelError >= 0 && Number.isFinite(m.pixelError) &&
      m.radius > 0 && Number.isFinite(m.radius) && Number.isSafeInteger(m.groupCount) && m.groupCount > 0 &&
      Number.isSafeInteger(m.clusterCount) && m.clusterCount > 0 && m.clusterCount <= 1 << 24 && m.groupCount <= m.clusterCount &&
      vector(m.aabbMin, 3) && vector(m.aabbMax, 3) && vector(m.uvMin, 2) && vector(m.uvMax, 2) && m.pages.length > 0 &&
      m.hierarchyChecksums.length === Math.ceil((m.groupCount * GROUP_BYTES + m.clusterCount * CLUSTER_BYTES) / m.pageBytes))) {
    throw new RangeError('Invalid cluster group manifest');
  }
  for (const p of m.pages) {
    if (!(Number.isSafeInteger(p.vertexCount) && p.vertexCount > 0 && p.vertexCount <= 65535 && Number.isSafeInteger(p.indexCount) &&
        p.indexCount > 0 && p.indexCount % 3 === 0 && p.vertexCount * VERTEX + p.indexCount * 2 <= m.pageBytes && p.clusters.length > 0)) {
      throw new RangeError('Invalid cluster group page');
    }
  }
}

/** The most vertices and indices a page has: the size of a slot. */
function slotSize(m: ClusterGroupManifest): [vertices: number, indices: number] {
  let vertices = 0, indices = 0;
  for (const p of m.pages) {
    vertices = Math.max(vertices, p.vertexCount);
    indices = Math.max(indices, p.indexCount);
  }
  return [vertices, indices];
}

/**
 * A mesh whose groups page in as the views ask for them. Give {@link mesh} to createScene and call {@link update} once a
 * frame; no scene edit is needed. A group that is not resident is drawn by its coarser parent. The groups no group
 * reduced are always resident; they are what shadows and picking see. One stream serves the scenes its mesh is in.
 */
export class ClusterGroupStream {
  readonly mesh: MeshDesc;
  readonly #m: ClusterGroupManifest;
  readonly #read: ClusterPageReader;
  readonly #cap: number;
  readonly #residency: ClusterResidency;
  readonly #vertices: Uint8Array;
  readonly #indices: Uint32Array;
  /** The live cluster table: word 2 is the cluster's first index in the pool while its page is resident. */
  readonly #clusters: Int32Array;
  readonly #tableBytes: number;
  readonly #slotBytes: number;
  /** Most clusters in one page: the places each slot has in pool order. */
  readonly #slotClusters: number;
  readonly #slotPage: Int32Array;
  readonly #pageSlot: Int32Array;
  readonly #pinned: Uint8Array;
  /** Updates a page was last used or wanted in, and the projected error it then served. */
  readonly #pageTick: Float64Array;
  readonly #pageUse: Float32Array;
  readonly #retry: Float64Array;
  readonly #failures: Uint8Array;
  /** The pages of each group's replacements, and the groups consuming each group's outputs, as offset lists. */
  readonly #unitStart: Int32Array;
  readonly #unitPages: Int32Array;
  readonly #consumerStart: Int32Array;
  readonly #consumers: Int32Array;
  readonly #reads: (Read | undefined)[];
  #tick = 0;
  #occupied = 0;
  #evicted = 0;
  #uploaded = 0;
  #peakUpload = 0;
  #peakMs = 0;
  #fallback = 0;
  #failed = 0;
  #missing = 0;
  #lastError: unknown;
  #destroyed = false;

  private constructor(m: ClusterGroupManifest, read: ClusterPageReader, table: Uint8Array, options: ClusterGroupStreamOptions) {
    this.#m = m;
    this.#read = read;
    const budget = options.budgetBytes, max = options.maxInFlight ?? 4, G = m.groupCount, P = m.pages.length;
    const [slotVertices, slotIndices] = slotSize(m), slotBytes = this.#slotBytes = slotVertices * VERTEX + slotIndices * 4;
    const cap = options.uploadBytesPerFrame ?? Math.max(512 * 1024, slotBytes);
    if (!(cap >= slotBytes)) throw new RangeError(`Cluster stream uploadBytesPerFrame must be at least ${slotBytes}`);
    this.#cap = cap;
    this.#tableBytes = table.length;
    const groups = new Float64Array(table.buffer, 0, 5 * G);
    const clusters = this.#clusters = new Int32Array(table.buffer, G * GROUP_BYTES, 4 * m.clusterCount);
    // Every cluster lies in exactly one page, with the count its page's size adds up to.
    const pageOf = new Int32Array(m.clusterCount).fill(-1);
    const pinned = this.#pinned = new Uint8Array(P);
    for (let p = 0; p < P; p++) {
      let sum = 0;
      for (const k of m.pages[p].clusters) {
        if (!(Number.isInteger(k) && k >= 0 && k < m.clusterCount && pageOf[k] < 0)) throw new RangeError('Invalid cluster group page');
        pageOf[k] = p;
        sum += clusters[4 * k + 3];
        if (clusters[4 * k + 1] < 0) pinned[p] = 1;
      }
      if (sum !== m.pages[p].indexCount) throw new RangeError('Invalid cluster group page');
    }
    const use = new Uint8Array(G), unitCount = new Int32Array(G + 1), consumerCount = new Int32Array(G + 1);
    for (let i = 0; i < groups.length; i++) {
      if (!Number.isFinite(groups[i]) || (i % 5 >= 3 && groups[i] < 0)) throw new RangeError('Invalid cluster bounds or error');
    }
    for (let k = 0; k < m.clusterCount; k++) {
      const a = clusters[4 * k], b = clusters[4 * k + 1], count = clusters[4 * k + 3];
      if (pageOf[k] < 0 || a < -1 || b < -1 || a >= G || b >= G || count < 3 || count % 3 ||
          (a >= 0 && b >= 0 && (b <= a || groups[a * 5 + 4] > groups[b * 5 + 4]))) throw new RangeError('Invalid cluster edge or index range');
      if (a >= 0) {
        use[a] |= 1;
        consumerCount[a]++;
      }
      if (b >= 0) {
        use[b] |= 2;
        unitCount[b]++;
      }
    }
    if (use.some(x => x !== 3)) throw new RangeError('Incomplete cluster mesh');
    let pins = 0;
    for (let p = 0; p < P; p++) pins += pinned[p];
    if (!pins) throw new RangeError('Cluster group manifest has no root page');
    const fixed = table.length + max * m.pageBytes;
    const slots = Number.isSafeInteger(budget) ? Math.min(P, Math.floor((budget - fixed) / slotBytes)) : 0;
    if (!(slots >= Math.min(P, pins + 1))) {
      throw new RangeError(`Cluster stream budgetBytes must be at least ${fixed + Math.min(P, pins + 1) * slotBytes}`);
    }
    // Page lists per group, one entry per distinct page, and consumer lists per group.
    this.#unitStart = new Int32Array(G + 1);
    this.#consumerStart = new Int32Array(G + 1);
    const byUnit: number[][] = Array.from({ length: G }, () => []);
    this.#consumers = new Int32Array(consumerCount.reduce((a, b) => a + b, 0));
    for (let g = 0; g < G; g++) this.#consumerStart[g + 1] = this.#consumerStart[g] + consumerCount[g];
    consumerCount.fill(0);
    for (let k = 0; k < m.clusterCount; k++) {
      const a = clusters[4 * k], b = clusters[4 * k + 1];
      if (a >= 0) this.#consumers[this.#consumerStart[a] + consumerCount[a]++] = b;
      if (b >= 0 && !byUnit[b].includes(pageOf[k])) byUnit[b].push(pageOf[k]);
    }
    for (let g = 0; g < G; g++) this.#unitStart[g + 1] = this.#unitStart[g] + byUnit[g].length;
    this.#unitPages = Int32Array.from(byUnit.flat());

    this.#vertices = new Uint8Array(slots * slotVertices * VERTEX);
    this.#indices = new Uint32Array(slots * slotIndices);
    this.#slotPage = new Int32Array(slots).fill(-1);
    this.#pageSlot = new Int32Array(P).fill(-1);
    this.#pageTick = new Float64Array(P);
    this.#pageUse = new Float32Array(P);
    this.#retry = new Float64Array(P);
    this.#failures = new Uint8Array(P);
    this.#reads = new Array<Read | undefined>(max).fill(undefined);
    let slotClusters = 0;
    for (const p of m.pages) slotClusters = Math.max(slotClusters, p.clusters.length);
    this.#slotClusters = slotClusters;
    this.#residency = { clusterPlace: new Int32Array(m.clusterCount), clusterAt: new Int32Array(slots * slotClusters),
      eligible: new Uint8Array(G), wanted: new Float32Array(G), used: new Float32Array(G),
      slotVertices, slotIndices, slotVersion: new Uint32Array(slots), slotVertexCount: new Uint32Array(slots),
      slotIndexCount: new Uint32Array(slots) };
    this.mesh = { name: m.name, layout: 'static', clusterStream: true, pick: m.pick, stretch: m.stretch,
      vertices: this.#vertices, vertexCount: slots * slotVertices, indexFormat: 'uint32',
      indices: new Uint8Array(this.#indices.buffer),
      // The root slots, with their unused tails as degenerate triangles.
      submeshes: [{ firstIndex: 0, indexCount: pins * slotIndices, material: m.material }],
      aabbMin: m.aabbMin, aabbMax: m.aabbMax, uvMin: m.uvMin, uvMax: m.uvMax,
      clusterLod: { pixelError: m.pixelError, radius: m.radius, groups, clusters, residency: this.#residency } };
  }

  /** Reads the hierarchy and the root pages. A missing or corrupt one of these rejects. */
  static async open(manifest: ClusterGroupManifest, read: ClusterPageReader, options: ClusterGroupStreamOptions): Promise<ClusterGroupStream> {
    const m = structuredClone(manifest), signal = options.signal ?? new AbortController().signal;
    checkManifest(m);
    const tableBytes = m.groupCount * GROUP_BYTES + m.clusterCount * CLUSTER_BYTES;
    const max = options.maxInFlight ?? 4, budget = options.budgetBytes, P = m.pages.length;
    if (!(Number.isSafeInteger(max) && max >= 1 && max <= 64)) throw new RangeError('Cluster stream maxInFlight must be 1 to 64');
    // Refused before the table is allocated and read. How many root pages there are only the table says, so this asks
    // for one and a slot beside it.
    const [slotVertices, slotIndices] = slotSize(m), slotBytes = slotVertices * VERTEX + slotIndices * 4, fixed = tableBytes + max * m.pageBytes;
    const least = fixed + Math.min(P, 2) * slotBytes;
    if (!(Number.isSafeInteger(budget) && budget >= least)) {
      throw new RangeError(`Cluster stream budgetBytes must be at least ${least}; ${fixed + P * slotBytes} holds every page`);
    }
    const table = new Uint8Array(tableBytes);
    for (let i = 0; i < m.hierarchyChecksums.length; i++) {
      signal.throwIfAborted();
      const page = await read(i, signal);
      signal.throwIfAborted();
      if (page.length !== Math.min(m.pageBytes, table.length - i * m.pageBytes) || checksum(page) !== m.hierarchyChecksums[i]) {
        throw new RangeError('Corrupt cluster page');
      }
      table.set(page, i * m.pageBytes);
    }
    const stream = new ClusterGroupStream(m, read, table, options);
    let slot = 0;
    for (let p = 0; p < m.pages.length; p++) {
      if (!stream.#pinned[p]) continue;
      const bytes = await read(m.hierarchyChecksums.length + p, signal);
      signal.throwIfAborted();
      if (!stream.#valid(p, bytes)) throw new RangeError('Corrupt cluster page');
      stream.#install(p, slot++, bytes);
    }
    stream.#refresh();
    return stream;
  }

  /** Bytes of the hierarchy and the occupied slots. */
  get residentBytes(): number { return this.#tableBytes + this.#occupied * this.#slotBytes; }
  /** Bytes allocated for the hierarchy and the whole pool. With inFlightBytes it never exceeds the budget. */
  get poolBytes(): number { return this.#tableBytes + this.#slotPage.length * this.#slotBytes; }
  /** Bytes reserved for pages being read or waiting for their upload, including cancelled reads that have not settled. */
  get inFlightBytes(): number {
    let n = 0;
    for (let i = 0; i < this.#reads.length; i++) if (this.#reads[i] !== undefined) n++;
    return n * this.#m.pageBytes;
  }
  /** Vertex and index bytes the latest update() made resident. */
  get uploadBytes(): number { return this.#uploaded; }
  get peakUploadBytes(): number { return this.#peakUpload; }
  /** Longest update() that made pages resident, in milliseconds. */
  get peakUpdateMs(): number { return this.#peakMs; }
  /** Updates before which a view wanted a group it could not draw. */
  get fallbackFrames(): number { return this.#fallback; }
  /** Pages that gave their slot to another. */
  get evictedPages(): number { return this.#evicted; }
  /** Reads that failed, or returned a page of the wrong size or checksum. Each is retried with a growing delay. */
  get failedReads(): number { return this.#failed; }
  get lastError(): unknown { return this.#lastError; }
  get pageCount(): number { return this.#m.pages.length; }
  get slotCount(): number { return this.#slotPage.length; }
  get residentPages(): number { return this.#occupied; }
  /** Nothing was wanted before the latest update() and no page is on its way. */
  get settled(): boolean { return this.#missing === 0 && this.inFlightBytes === 0; }

  /**
   * Once a frame, between engine frames: takes what the views asked for, makes arrived pages resident within the upload
   * cap and starts reads, the largest projected error first. Allocates nothing while there is nothing to read.
   */
  update(): void {
    if (this.#destroyed) return;
    const tick = ++this.#tick, r = this.#residency, start = this.#unitStart, list = this.#unitPages;
    this.#uploaded = 0;
    let missing = 0;
    for (let g = 0; g < r.eligible.length; g++) {
      const use = Math.max(r.used[g], r.wanted[g]);
      if (r.wanted[g] > 0) missing++;
      if (use > 0) {
        for (let i = start[g]; i < start[g + 1]; i++) {
          const p = list[i];
          this.#pageUse[p] = this.#pageTick[p] === tick ? Math.max(this.#pageUse[p], use) : use;
          this.#pageTick[p] = tick;
        }
      }
    }
    this.#missing = missing;
    if (missing) this.#fallback++;
    this.#commit();
    this.#request();
    // The requests of the next update come from the frames after this one.
    r.wanted.fill(0);
    r.used.fill(0);
  }

  /** Aborts the reads. The mesh keeps drawing what is resident. */
  readonly destroy = (): void => {
    this.#destroyed = true;
    for (const read of this.#reads) read?.controller.abort();
  };

  /** Makes arrived pages resident, the most wanted first, until the next one would pass the upload cap. */
  #commit(): void {
    const reads = this.#reads;
    let changed = false, began = 0;
    for (;;) {
      let best = -1;
      for (let i = 0; i < reads.length; i++) {
        const read = reads[i];
        if (read?.bytes !== undefined && (best < 0 || this.#pageUse[read.page] > this.#pageUse[reads[best]!.page])) best = i;
      }
      if (best < 0) break;
      const { page, bytes } = reads[best]!, spec = this.#m.pages[page];
      const size = spec.vertexCount * VERTEX + spec.indexCount * 4;
      if (this.#uploaded + size > this.#cap) break;
      const slot = this.#slotFor(this.#pageUse[page]);
      // No slot: a page nothing asks for any more is dropped, a wanted one waits.
      if (slot < 0) {
        if (this.#tick - this.#pageTick[page] < HOLD) break;
        reads[best] = undefined;
        continue;
      }
      if (!changed) began = performance.now();
      changed = true;
      const old = this.#slotPage[slot];
      if (old >= 0) {
        this.#pageSlot[old] = -1;
        this.#occupied--;
        this.#evicted++;
      }
      this.#install(page, slot, bytes!);
      this.#pageTick[page] = this.#tick;
      this.#uploaded += size;
      reads[best] = undefined;
    }
    if (!changed) return;
    this.#refresh();
    this.#peakUpload = Math.max(this.#peakUpload, this.#uploaded);
    this.#peakMs = Math.max(this.#peakMs, performance.now() - began);
  }

  /**
   * A free slot, or the one of the least useful page: the longest unused past the hold, the finer page first on a tie.
   * A page in use gives way only to a request with HYSTERESIS times its projected error. −1 when nothing may leave.
   */
  #slotFor(want: number): number {
    const slots = this.#slotPage;
    let stale = -1, weak = -1;
    for (let s = 0; s < slots.length; s++) {
      const p = slots[s];
      if (p < 0) return s;
      if (this.#pinned[p]) continue;
      if (this.#tick - this.#pageTick[p] >= HOLD) {
        const q = stale < 0 ? -1 : slots[stale];
        if (q < 0 || this.#pageTick[p] < this.#pageTick[q] || (this.#pageTick[p] === this.#pageTick[q] && p > q)) stale = s;
      } else if (want > HYSTERESIS * this.#pageUse[p] && (weak < 0 || this.#pageUse[p] < this.#pageUse[slots[weak]])) weak = s;
    }
    return stale >= 0 ? stale : weak;
  }

  /** Cancels reads nothing has asked for lately, then fills the free readers with the most wanted absent pages. */
  #request(): void {
    const reads = this.#reads, r = this.#residency, start = this.#unitStart, list = this.#unitPages;
    for (let i = 0; i < reads.length; i++) {
      const read = reads[i];
      if (read !== undefined && this.#tick - this.#pageTick[read.page] >= HOLD && !read.controller.signal.aborted) {
        if (read.bytes === undefined) read.controller.abort();
        else reads[i] = undefined;
      }
    }
    for (let i = 0; i < reads.length; i++) {
      if (reads[i] !== undefined) continue;
      let page = -1, most = 0;
      for (let g = 0; g < r.wanted.length; g++) {
        if (r.wanted[g] <= most) continue;
        for (let k = start[g]; k < start[g + 1]; k++) {
          const p = list[k];
          if (this.#pageSlot[p] >= 0 || this.#retry[p] > this.#tick || this.#reading(p)) continue;
          page = p;
          most = r.wanted[g];
          break;
        }
      }
      // Reading a page no slot could take would only repeat the read.
      if (page < 0 || this.#slotFor(most) < 0) return;
      this.#start(i, page);
    }
  }

  #reading(page: number): boolean {
    for (let i = 0; i < this.#reads.length; i++) if (this.#reads[i]?.page === page) return true;
    return false;
  }

  #start(i: number, page: number): void {
    const read: Read = { page, controller: new AbortController() };
    this.#reads[i] = read;
    const settle = (bytes: Uint8Array | undefined, error?: unknown) => {
      if (read.controller.signal.aborted || this.#destroyed) {
        this.#reads[i] = undefined;
        return;
      }
      if (bytes !== undefined && this.#valid(page, bytes)) {
        // The reader may reuse its buffer.
        read.bytes = bytes.slice();
        this.#failures[page] = 0;
        return;
      }
      this.#failed++;
      this.#lastError = error ?? new RangeError('Corrupt cluster page');
      this.#failures[page] = Math.min(this.#failures[page] + 1, 7);
      this.#retry[page] = this.#tick + (8 << this.#failures[page]);
      this.#reads[i] = undefined;
    };
    let pending: Promise<Uint8Array>;
    try {
      pending = this.#read(this.#m.hierarchyChecksums.length + page, read.controller.signal);
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(bytes => settle(bytes), error => settle(undefined, error));
  }

  #valid(page: number, bytes: Uint8Array): boolean {
    const spec = this.#m.pages[page], length = spec.vertexCount * VERTEX + spec.indexCount * 2;
    if (bytes.length !== length || checksum(bytes) !== spec.checksum) return false;
    for (let i = spec.vertexCount * VERTEX; i < length; i += 2) {
      if ((bytes[i] | bytes[i + 1] << 8) >= spec.vertexCount) return false;
    }
    return true;
  }

  #install(page: number, slot: number, bytes: Uint8Array): void {
    const spec = this.#m.pages[page], r = this.#residency, v = spec.vertexCount * VERTEX;
    const base = slot * r.slotVertices, at = slot * r.slotIndices, out = this.#indices;
    this.#vertices.set(bytes.subarray(0, v), base * VERTEX);
    for (let i = 0; i < spec.indexCount; i++) out[at + i] = base + (bytes[v + 2 * i] | bytes[v + 2 * i + 1] << 8);
    let first = at, place = slot * this.#slotClusters;
    for (const k of spec.clusters) {
      this.#clusters[4 * k + 2] = first;
      first += this.#clusters[4 * k + 3];
      r.clusterPlace[k] = place;
      r.clusterAt[place++] = k;
    }
    this.#slotPage[slot] = page;
    this.#pageSlot[page] = slot;
    this.#occupied++;
    r.slotVertexCount[slot] = spec.vertexCount;
    r.slotIndexCount[slot] = spec.indexCount;
    r.slotVersion[slot]++;
  }

  /** Eligibility from the top down: a consumer's id is always above its producer's. */
  #refresh(): void {
    const eligible = this.#residency.eligible, pages = this.#unitPages, start = this.#unitStart;
    const consumers = this.#consumers, first = this.#consumerStart;
    for (let g = eligible.length - 1; g >= 0; g--) {
      let ok = 1;
      for (let i = start[g]; i < start[g + 1]; i++) if (this.#pageSlot[pages[i]] < 0) ok = 0;
      for (let i = first[g]; i < first[g + 1]; i++) if (consumers[i] >= 0 && !eligible[consumers[i]]) ok = 0;
      eligible[g] = ok;
    }
  }
}

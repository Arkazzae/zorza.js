// A group-paged mesh drawn by ClusterDraws into stand-in GPU buffers: what a test reads is what a renderer would draw.
import { sphereMesh } from './meshes.ts';
import { buildClusterMesh, ClusterGroupStream, packClusterGroups, type ClusterGroupStreamOptions } from '../../src/cluster-lod/index.ts';
import { ClusterDraws, type ClusterBuffers } from '../../src/render/cluster-draws.ts';
import { createDrawList, pushDraw } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import type { GeometryTable } from '../../src/render/meshes.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

export const input = { ...sphereMesh(5, 17), name: 'rock', material: 0 };
const options = { clusterTriangles: 32, groupClusters: 8 };
export const mesh = buildClusterMesh(input, options);
export const exact = buildClusterMesh(input, { ...options, pixelError: 0 });
export const packed = packClusterGroups(mesh, 8192);

export interface Pending {
  readonly page: number;
  readonly signal: AbortSignal;
  resolve(bytes?: Uint8Array): void;
  reject(error: Error): void;
}

/** A reader whose data pages settle only when the test says. The hierarchy and the root pages arrive at once. */
export function reader(pack = packed) {
  const open: Pending[] = [];
  let immediate = true;
  const read = (page: number, signal: AbortSignal): Promise<Uint8Array> => {
    if (immediate) return Promise.resolve(pack.pages[page]);
    return new Promise((resolve, reject) => {
      const pending: Pending = { page, signal,
        resolve: bytes => { open.splice(open.indexOf(pending), 1); resolve(bytes ?? pack.pages[page]); },
        reject: error => { open.splice(open.indexOf(pending), 1); reject(error); } };
      open.push(pending);
    });
  };
  return { read, open, hold: () => { immediate = false; } };
}

/** Let the settled reads run their callbacks. */
export const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });

/** The smallest budget with `slots` slots, from the manifest's page sizes. */
export function budgetFor(slots: number, maxInFlight = 4, pack = packed): number {
  const m = pack.manifest;
  const slot = Math.max(...m.pages.map(p => p.vertexCount)) * 24 + Math.max(...m.pages.map(p => p.indexCount)) * 4;
  return m.groupCount * 40 + m.clusterCount * 16 + maxInFlight * m.pageBytes + slots * slot;
}

export async function rig(options: Partial<ClusterGroupStreamOptions> = {}, pack = packed) {
  const io = reader(pack);
  const stream = await ClusterGroupStream.open(pack.manifest, io.read, { budgetBytes: budgetFor(pack.manifest.pages.length, options.maxInFlight ?? 4, pack), ...options });
  io.hold();
  const content = stream.mesh;
  const cuts = new ClusterDraws([content]);
  // The mesh sits at an offset in shared buffers, as in an arena.
  const baseVertex = 7, firstIndex = 9;
  const vertexBuffer = new Uint8Array(baseVertex * 24 + content.vertices.length);
  const indexBuffer = new Uint8Array(firstIndex * 4 + content.indices.length);
  vertexBuffer.set(content.vertices, baseVertex * 24);
  indexBuffer.set(content.indices, firstIndex * 4);
  const geometry = { count: 1, mesh: Uint32Array.of(0), firstIndex: Uint32Array.of(firstIndex), baseVertex: Int32Array.of(baseVertex),
    indexCount: Uint32Array.of(content.submeshes[0].indexCount), vertexSlot: Uint16Array.of(0), indexSlot: Uint16Array.of(1) } as unknown as GeometryTable;
  const set = { drawOrder: Uint32Array.of(0), itemInstance: Uint32Array.of(0), list: createDrawList(1),
    transforms: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1) } as DynamicSet;
  const written = { bytes: 0 };
  // Stand-ins for the device and the arena's buffers: the renderer's own writer fills them.
  const device = { queue: { writeBuffer(target: Uint8Array, offset: number, source: Uint8Array, sourceOffset: number, length: number) {
    for (let i = 0; i < length; i++) target[offset + i] = source[sourceOffset + i];
    written.bytes += length;
  } } } as unknown as GPUDevice;
  const buffers = { vertexBuffers: [vertexBuffer], indexBuffers: [null, indexBuffer] } as unknown as ClusterBuffers;
  const camera = createCamera();
  return {
    stream, io, cuts, set, camera, written, geometry, vertexBuffer, indexBuffer,
    look(x: number, y: number, z: number, tx = 0, ty = 0, tz = 0): void {
      lookAt(camera, x, y, z, tx, ty, tz);
      updateCamera(camera, 1920, 1080);
    },
    draw(): void {
      set.list.count = 0;
      pushDraw(set.list, 0, 0, 0, 0, 1);
      set.glassStart = set.opaqueEnd = 1;
      cuts.prepare(set, geometry, camera, 1920, 1080, -1, device, buffers);
    },
    /** The vertex ids of the drawn triangles, read back from the stand-in buffers. */
    drawn(): number[] {
      const out: number[] = [], words = new Uint32Array(indexBuffer.buffer), list = set.list;
      for (let d = 0; d < list.count; d++) {
        const start = list.ranges![2 * d], count = list.ranges![2 * d + 1];
        for (let i = start; i < start + count; i++) out.push(words[i] + baseVertex);
      }
      return out;
    },
    triangles(): string[] { return triangles(vertexBuffer, this.drawn()); },
  };
}

/** One string per triangle from the packed vertex bytes, rotated to a canonical start so winding is compared. */
export function triangles(vertices: Uint8Array, ids: ArrayLike<number>): string[] {
  const vertex = (v: number) => vertices.subarray(24 * v, 24 * v + 24).join(',');
  const out: string[] = [];
  for (let t = 0; t < ids.length; t += 3) {
    const a = vertex(ids[t]), b = vertex(ids[t + 1]), c = vertex(ids[t + 2]);
    out.push([`${a};${b};${c}`, `${b};${c};${a}`, `${c};${a};${b}`].sort()[0]);
  }
  return out.sort();
}

/** Directed edges, by quantised position, that no other triangle walks the other way: holes and doubled surfaces. */
export function openEdges(vertices: Uint8Array, ids: ArrayLike<number>): number {
  const view = new DataView(vertices.buffer, vertices.byteOffset);
  const position = (v: number) => view.getUint32(24 * v, true) * 65536 + view.getUint16(24 * v + 4, true);
  const edges = new Map<string, number>();
  for (let t = 0; t < ids.length; t += 3) {
    const p = [position(ids[t]), position(ids[t + 1]), position(ids[t + 2])];
    if (p[0] === p[1] || p[1] === p[2] || p[2] === p[0]) continue;
    for (let k = 0; k < 3; k++) {
      const a = p[k], b = p[(k + 1) % 3], key = a < b ? `${a}|${b}` : `${b}|${a}`;
      edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1));
    }
  }
  let open = 0;
  for (const n of edges.values()) if (n !== 0) open++;
  return open;
}

import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { Renderer2D } from './renderer.ts';
import type { Texture2D, TextureRecord } from './scene.ts';
import { ShapeBatch } from './shapes.ts';

export interface MeshOptions2D {
  /** World x,y pairs. The mesh borrows these arrays for its lifetime. */
  positions: Float32Array;
  /** Normalized u,v pairs, top left at zero. */
  uvs?: Float32Array;
  /** Straight linear RGBA per vertex, white by default. */
  colors?: Float32Array;
  indices: Uint32Array;
  /** Nearest RGBA texture. Defaults to white. */
  texture?: Texture2D;
  layer?: number;
}

/** @internal */
export interface MeshDraw {
  draw(mesh: TriangleBatch, projection: Float32Array, y: number, pass?: GPURenderPassEncoder, target?: boolean, bloom?: boolean): number;
  close?(): void;
}

/** Give the result to one scene in shapes, then await scene.ready. */
export function createMesh(options: MeshOptions2D): Mesh2D { return new TriangleBatch(options); }

const fields = ['positions', 'uvs', 'colors', 'indices'] as const;
type Field = typeof fields[number];

// Four finite float32 values cannot overflow a JS number. Any NaN or infinity
// makes the sum non-finite, including infinities with opposite signs.
function finiteStream(data: Float32Array): boolean {
  const n = data.length;
  if (!n) return false; // A transferred buffer leaves an empty view.
  let i = 0;
  for (; i + 3 < n; i += 4) {
    if (!Number.isFinite((data[i] + data[i + 1]) + (data[i + 2] + data[i + 3]))) return false;
  }
  for (; i < n; i++) if (!Number.isFinite(data[i])) return false;
  return true;
}

/** Editable indexed geometry in one scene's shapes list. */
export interface Mesh2D {
  readonly layer: number;
  readonly positions: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly indices: Uint32Array;
  readonly texture?: Texture2D;
  /** Number of active triangles. */
  readonly count: number;
  /** Draw this many leading indices, a multiple of three. */
  indexCount: number;
  /** Cumulative stream uploads since creation. */
  readonly uploadWrites: number;
  readonly uploadBytes: number;
  clear(): void;
  changed(field?: Field): void;
}

/** @internal */
export class TriangleBatch extends ShapeBatch implements Mesh2D {
  readonly positions: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly indices: Uint32Array;
  readonly texture?: Texture2D;
  /** @internal */
  readonly streams: readonly (Float32Array | Uint32Array)[];
  /** @internal Grid positions followed by UVs in one allocation, the same size as the color stream. */
  readonly coords?: Float32Array;
  /** @internal */
  source?: TextureRecord;
  /** @internal */
  driver?: MeshDraw;
  /** @internal */
  mask = 15;
  #size: number;
  #closed = false;
  #writes = 0;
  #bytes = 0;

  constructor(options: MeshOptions2D, coords?: Float32Array) {
    super({ capacity: 0, layer: options.layer });
    const { positions, indices, uvs, colors, texture } = options;
    if (!(positions instanceof Float32Array) || positions.length < 6 || positions.length % 2 ||
      !(indices instanceof Uint32Array) || !indices.length || indices.length % 3 ||
      (uvs !== undefined && (!(uvs instanceof Float32Array) || uvs.length !== positions.length)) ||
      (colors !== undefined && (!(colors instanceof Float32Array) || colors.length !== positions.length * 2))) {
      fail('2D mesh: expected xy and uv pairs, RGBA colors and index triples');
    }
    this.coords = coords;
    this.positions = positions;
    this.indices = indices;
    this.uvs = uvs ?? new Float32Array(positions.length);
    this.colors = colors ?? new Float32Array(positions.length * 2).fill(1);
    this.texture = texture;
    this.streams = [positions, this.uvs, this.colors, indices];
    this.#size = indices.length;
    this.triangles = this;
    this.changed();
  }

  override get count(): number { return this.#size / 3; }
  override get dirty(): boolean { return false; }
  override clear(): void { this.indexCount = 0; }
  get indexCount(): number { return this.#size; }
  set indexCount(n: number) {
    if (this.#closed || !Number.isInteger(n) || n < 0 || n > this.indices.length || n % 3) fail('2D mesh: invalid index count or closed mesh');
    this.#size = n;
  }
  /** Cumulative buffer writes and bytes, including the first draw. */
  get uploadWrites(): number { return this.#writes; }
  get uploadBytes(): number { return this.#bytes; }

  /** @internal Recheck after asynchronous compilation, before allocating the grid's shared buffer. */
  get uvOffset(): number {
    if (!this.coords) return 0;
    if (!this.coords.length) fail('2D mesh: invalid vertex or triangle index');
    return this.positions.byteLength;
  }

  /** Signal edits before the next draw. Omit the field to update all four streams. */
  changed(field?: Field): void {
    if (this.#closed) fail('2D mesh: scene destroyed');
    const which = field === undefined ? 15 : 1 << fields.indexOf(field);
    if (which < 0) fail('2D mesh: unknown stream');
    if ((which & 1 && !finiteStream(this.positions)) || (which & 2 && !finiteStream(this.uvs)) ||
        (which & 4 && !finiteStream(this.colors))) fail('2D mesh: invalid vertex or triangle index');
    if (which & 8) {
      const indices = this.indices, count = this.positions.length / 2;
      for (let i = 0; i < indices.length; i++) if (indices[i] >= count) fail('2D mesh: invalid vertex or triangle index');
    }
    this.mask |= which;
  }

  /** @internal */
  validate(lookup: ReadonlyMap<Texture2D, TextureRecord>, white: TextureRecord, limit: number): void {
    const source = this.texture ? lookup.get(this.texture) : white;
    if (!source || source.linear || (source.format ?? 'rgba8') !== 'rgba8') fail('2D mesh: expected a live nearest RGBA texture of this engine');
    if (this.streams.some(a => a.byteLength > limit)) fail('2D mesh: buffer limit exceeded');
    this.source = source;
  }
  override adopt(emission: boolean): void {
    super.adopt(emission);
    this.source!.users++;
  }
  /** @internal */
  async prepare(base: Renderer2D['base'], mem: GpuMemory): Promise<void> {
    const driver = 'gpu' in base ? await (await import('./mesh-webgpu.ts')).prepare(base, mem, this)
      : await (await import('./mesh-gl.ts')).prepare(base, mem, this);
    if (this.#closed) driver.close?.();
    else this.driver = driver;
  }
  /** @internal */
  draw(projection: Float32Array, y: number, pass?: GPURenderPassEncoder, target?: boolean, bloom?: boolean): number {
    if ((this.mask & 3) && this.coords?.length === 0) fail('2D mesh: invalid vertex or triangle index');
    const bytes = this.driver!.draw(this, projection, y, pass, target, bloom);
    if (this.mask) {
      this.#bytes += bytes;
      const mask = this.coords && (this.mask & 3) === 3 ? this.mask & ~2 : this.mask;
      for (let k = 0; k < 4; k++) this.#writes += (mask >> k) & 1;
      this.mask = 0;
    }
    return bytes;
  }
  override close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.source && this.adopted) this.source.users--;
    this.source = undefined;
    this.driver?.close?.();
    this.driver = undefined;
    super.close();
  }
}

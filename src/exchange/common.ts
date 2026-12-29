// What the importers and exporters of `zorzajs/exchange` share: options, the loss list, limits, the unit and
// up-axis transform, and pausing a long parse. Load-time code: it allocates.

import { fail } from '../core/assert.ts';
import type { MaterialDesc, MeshDesc, TextureDesc } from '../scene-contract/content-types.ts';

/** One thing of the source that the result does not hold, or holds changed. */
export interface ExchangeLoss {
  /**
   * The element: a keyword or property of the file, such as `map_Pr`, or a field of the content, such as
   * `mesh 'door'.skin` or `light 'sun'.castShadows`.
   */
  readonly element: string;
  readonly detail: string;
}

/** Metres per file unit: a positive number, or `'m'`, `'cm'`, `'mm'`, `'in'`. */
export type ExchangeUnit = number | 'm' | 'cm' | 'mm' | 'in';

/** The axis that points up in the file. Engine content is Y up. */
export type ExchangeUpAxis = 'y' | 'z';

/** Bounds checked before anything is allocated for what they count. */
export interface ExchangeLimits {
  /** Bytes (or characters) of the input and of all side files together. @default 268435456 */
  readonly bytes?: number;
  /** Vertices read, and vertices of the result. @default 6000000 */
  readonly vertices?: number;
  /** Triangles after polygons are triangulated. @default 2000000 */
  readonly triangles?: number;
}

/** Options every importer takes. */
export interface ImportOptions {
  /** Name of the mesh where the file names none: 'obj', 'ply' or 'stl' without it. */
  readonly name?: string;
  /** Metres per file unit. @default 1 */
  readonly unit?: ExchangeUnit;
  /** Up axis of the file. `'z'` is rotated to Y up: (x, y, z) becomes (x, z, -y). @default 'y' */
  readonly up?: ExchangeUpAxis;
  readonly limits?: ExchangeLimits;
  /** Stops the import between chunks; the returned promise rejects with the signal's reason. */
  readonly signal?: AbortSignal;
}

/** Options every exporter takes. */
export interface ExportOptions {
  /** Metres per unit of the written file. @default 1 */
  readonly unit?: ExchangeUnit;
  /** Up axis of the written file. @default 'y' */
  readonly up?: ExchangeUpAxis;
}

/** What an importer gives. It is valid `createScene` content; it places no instances. */
export interface ImportResult {
  readonly meshes: MeshDesc[];
  readonly materials: MaterialDesc[];
  readonly textures: TextureDesc[];
  readonly losses: ExchangeLoss[];
}

/** What an exporter takes: the meshes, materials and textures of scene content, or an {@link ImportResult}. */
export interface ExportContent {
  readonly meshes: readonly import('../scene-contract/content-types.ts').NamedMesh[];
  readonly materials?: readonly MaterialDesc[];
  readonly textures?: readonly TextureDesc[];
  /** Placements and lights are not written; they are listed in the losses. */
  readonly statics?: readonly unknown[];
  readonly lights?: unknown;
}

/** The loss list every exporter and importer builds: one entry per element and detail. */
export class Losses {
  private readonly seen = new Map<string, { element: string; detail: string; count: number }>();

  add(element: string, detail: string, count = 1): void {
    const key = `${element}\n${detail}`;
    const e = this.seen.get(key);
    if (e) e.count += count;
    else this.seen.set(key, { element, detail, count });
  }

  /** For a caller that can meet the same loss again while it works, so that a count would say nothing. */
  once(element: string, detail: string): void {
    const key = `${element}\n${detail}`;
    if (!this.seen.has(key)) this.seen.set(key, { element, detail, count: 1 });
  }

  list(): ExchangeLoss[] {
    return [...this.seen.values()].map((e) => ({ element: e.element, detail: e.count > 1 ? `${e.detail} (${e.count} times)` : e.detail }));
  }
}

export interface Limits { readonly bytes: number; readonly vertices: number; readonly triangles: number }

export function limitsOf(fn: string, given: ExchangeLimits | undefined): Limits {
  const out = { bytes: given?.bytes ?? 268435456, vertices: given?.vertices ?? 6_000_000, triangles: given?.triangles ?? 2_000_000 };
  for (const [key, value] of Object.entries(out)) {
    if (!Number.isSafeInteger(value) || value <= 0) fail(`${fn}: limits.${key} is ${value}, not a positive integer`);
  }
  return out;
}

export function checkVertices(fn: string, n: number, limits: Limits, where: string): void {
  if (n > limits.vertices) fail(`${fn}: ${where}: ${n} vertices, more than limits.vertices (${limits.vertices})`);
}

export function checkTriangles(fn: string, n: number, limits: Limits, where: string): void {
  if (n > limits.triangles) fail(`${fn}: ${where}: ${n} triangles, more than limits.triangles (${limits.triangles})`);
}

/** The input as given, refused when over the byte limit. */
export function checkInput(fn: string, input: Uint8Array | string, limits: Limits): void {
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) fail(`${fn}: the input is not a Uint8Array or a string`);
  if (input.length > limits.bytes) fail(`${fn}: the input is ${input.length} long, more than limits.bytes (${limits.bytes})`);
}

export function textOf(input: Uint8Array | string): string {
  const text = typeof input === 'string' ? input : new TextDecoder().decode(input);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * As textOf, for the formats that old programs write in their own code page (OBJ and MTL): bytes that are not valid
 * UTF-8 are read as windows-1252, so that names which differ in an accented letter stay apart.
 */
export function legacyTextOf(input: Uint8Array | string): string {
  if (typeof input === 'string') return textOf(input);
  try {
    // The decoder takes a byte order mark off itself.
    return new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch {
    return new TextDecoder('windows-1252').decode(input);
  }
}

/**
 * The lines of a text with their numbers from 1, without splitting the whole text at once. A line ends at LF, CR LF
 * or a lone CR. Every text format is read through this.
 */
export class Lines {
  line = 0;
  /** Where the next line starts. */
  offset: number;
  private readonly text: string;
  /** The next LF and CR, kept so that a text without one of them is not searched again for every line. */
  private lf = -1;
  private cr = -1;

  constructor(text: string, at = 0, line = 0) {
    this.text = text;
    this.offset = at;
    this.line = line;
  }

  next(): string | null {
    const { text, offset: at } = this;
    if (at >= text.length) return null;
    if (this.lf < at) this.lf = (text.indexOf('\n', at) + 1 || text.length + 1) - 1;
    if (this.cr < at) this.cr = (text.indexOf('\r', at) + 1 || text.length + 1) - 1;
    const end = Math.min(this.lf, this.cr);
    this.offset = end + (end === this.cr && this.lf === end + 1 ? 2 : 1);
    this.line++;
    return text.slice(at, end);
  }
}

export const tokens = (line: string): string[] => {
  const t = line.trim();
  return t === '' ? [] : t.split(/\s+/);
};

/** Items a parser reads between two calls of its pacer. */
export const PACE_ITEMS = 4096;

/**
 * Lets a parse be stopped: without a signal it returns null every time and the parse never yields. With one, it
 * throws the signal's reason once aborted and, when some milliseconds have passed, returns a promise that gives
 * the event loop a turn, so that an abort from a timer or a message can arrive.
 */
export function pacer(signal: AbortSignal | undefined): () => Promise<void> | null {
  if (signal === undefined) return () => null;
  signal.throwIfAborted();
  let last = performance.now(), calls = 0;
  return () => {
    signal.throwIfAborted();
    // By time, and every eighth chunk whatever the clock says: a fast machine yields too.
    if (++calls % 8 !== 0 && performance.now() - last < 12) return null;
    return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
      signal.throwIfAborted();
      last = performance.now();
    });
  };
}

/** The unit and up axis of a file against the engine's metres and Y up. */
export interface Space {
  readonly unit: number;
  readonly zUp: boolean;
}

const UNITS = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254 } as const;

export function spaceOf(fn: string, unit: ExchangeUnit | undefined, up: ExchangeUpAxis | undefined): Space {
  const metres = typeof unit === 'string' ? UNITS[unit] : unit ?? 1;
  if (!(typeof metres === 'number' && Number.isFinite(metres) && metres > 0)) {
    fail(`${fn}: unit is ${String(unit)}, not a positive number or 'm', 'cm', 'mm' or 'in'`);
  }
  if (up !== undefined && up !== 'y' && up !== 'z') fail(`${fn}: up is ${String(up)}, not 'y' or 'z'`);
  return { unit: metres, zUp: up === 'z' };
}

/** File space to engine space, in place: the Z up rotation, then `scale`. Directions take a scale of 1. */
export function toEngine(values: Float32Array, zUp: boolean, scale: number): void {
  if (!zUp && scale === 1) return;
  for (let i = 0; i < values.length; i += 3) {
    const x = values[i] * scale, y = values[i + 1] * scale, z = values[i + 2] * scale;
    values[i] = x;
    values[i + 1] = zUp ? z : y;
    values[i + 2] = zUp ? -y : z;
  }
}

/** Engine space to file space, in place: the inverse of {@link toEngine}. */
export function toFile(values: Float32Array, zUp: boolean, scale: number): void {
  if (!zUp && scale === 1) return;
  for (let i = 0; i < values.length; i += 3) {
    const x = values[i] * scale, y = values[i + 1] * scale, z = values[i + 2] * scale;
    values[i] = x;
    values[i + 1] = zUp ? -z : y;
    values[i + 2] = zUp ? y : z;
  }
}

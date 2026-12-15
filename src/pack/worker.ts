// A pack worker (zorzajs/pack/worker): it runs the first and last parts of a build for createPackWorkers (workers.ts)
// and encodes bands of texture levels, over its own scope in a dedicated worker or over an application-owned port.
// protocol.ts has the messages. Importing this module in a dedicated worker serves that worker's scope.

import { PackError, type TextureBlockFormat } from '../asset/pack-format.ts';
import { encodeTexture, finishPack, preparePack, textureJobs, type EncodedTexture, type PackInput, type PreparedPack } from './build.ts';
import { GlbError } from './glb.ts';
import {
  bandBlockBytes, bandCount, bandRows, isJobShape, isRecord, MAX_BAND_TEXELS, ownBytes, PACK_PROTOCOL, type ErrorKind,
  type JobMessage,
} from './protocol.ts';
import { encodeInThread, encodeJob, type VariantLayout } from './texture-variants.ts';

type Listener = (event: { readonly data: unknown }) => void;

/** The scope of a dedicated worker, or an application-owned port inside one. @experimental */
export interface PackWorkerScope {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: Listener): void;
  removeEventListener?(type: 'message', listener: Listener): void;
  start?(): void;
}

/** A band of a held build: its texture, its job, its rows and the bytes of its blocks. */
interface HeldBand {
  readonly texture: number;
  readonly job: number;
  readonly y0: number;
  readonly y1: number;
  readonly bytes: number;
}

/** A build between its first part and its last: what this worker made and sent. */
interface Held {
  readonly id: number;
  readonly prepared: PreparedPack;
  readonly layouts: VariantLayout[];
  /** Per texture, per job: its format and size. */
  readonly jobs: { readonly format: TextureBlockFormat; readonly width: number; readonly height: number }[][];
  readonly bands: HeldBand[];
}

const NO_TRANSFER: ArrayBuffer[] = [];

/**
 * Serves createPackWorkers over `scope`: a browser dedicated worker that imports zorzajs/pack/worker serves its own
 * scope; call this for a port the application hands to its worker. It holds at most one build at a time.
 * @experimental
 */
export function servePack(scope: PackWorkerScope): void {
  let held: Held | null = null, closed = false;

  function post(message: unknown, transfer: ArrayBuffer[]): void {
    scope.postMessage(message, transfer);
  }

  function receive(event: { readonly data: unknown }): void {
    if (closed) return;
    const data = event.data;
    const id = isRecord(data) && Number.isSafeInteger(data.id) ? data.id as number : -1;
    try {
      if (!isRecord(data) || data.zorzaPack !== PACK_PROTOCOL) throw new PackError('pack worker received a message of another protocol version');
      switch (data.type) {
        case 'encode': return encode(id, data);
        case 'build': held = null; return build(id, data);
        case 'redo': return redo(id, data);
        case 'finish': return finish(id, data);
        case 'close':
          closed = true;
          held = null;
          scope.removeEventListener?.('message', receive);
          return;
        default: throw new PackError('pack worker received a request it does not know');
      }
    } catch (e) {
      // A build ends at its first refusal: the client sends no more of it.
      if (!isRecord(data) || data.type !== 'encode') held = null;
      refuse(id, e);
    }
  }

  function refuse(id: number, e: unknown): void {
    const kind: ErrorKind = e instanceof GlbError ? 'glb' : e instanceof PackError ? 'pack' : 'other';
    let message = '';
    try { message = e instanceof Error ? String(e.message) : String(e); } catch { /* A thrown value that cannot be read. */ }
    try { post({ zorzaPack: PACK_PROTOCOL, type: 'error', id, kind, message }, NO_TRANSFER); } catch { /* The port is gone. */ }
  }

  function encode(id: number, data: Record<string, unknown>): void {
    const { format, width, height, channels, rgba } = data;
    if (!isJobShape(format, width, height, channels) || !(rgba instanceof Uint8Array) || rgba.byteLength !== (width as number) * (height as number) * 4) {
      throw new PackError('pack worker received a band whose texels do not match its size');
    }
    const blocks = ownBytes(encodeJob({ format, rgba, width: width as number, height: height as number, channels: channels as 'rgba' | 'rg' }));
    if (blocks.byteLength !== bandBlockBytes(format, width as number, height as number)) throw new PackError('pack worker encoded a band to the wrong size');
    post({ zorzaPack: PACK_PROTOCOL, type: 'blocks', id, blocks }, [blocks.buffer]);
  }

  function build(id: number, data: Record<string, unknown>): void {
    const bandTexels = data.bandTexels;
    if (!Number.isSafeInteger(bandTexels) || (bandTexels as number) < 1 || (bandTexels as number) > MAX_BAND_TEXELS || !Array.isArray(data.inputs)) {
      throw new PackError('pack worker received a build request it cannot read');
    }
    const prepared = preparePack(data.inputs as PackInput[], isRecord(data.options) ? data.options : {});
    const layouts: VariantLayout[] = [], jobs: Held['jobs'] = [], bands: HeldBand[] = [];
    for (let k = 0; k < prepared.textures.length; k++) {
      // One texture's pixels at a time: its levels are cut into bands that leave with its jobs message.
      const made = textureJobs(prepared, k);
      const sent: JobMessage[] = [], transfer: ArrayBuffer[] = [];
      layouts.push(made.layout);
      jobs.push(made.jobs.map(({ format, width, height }) => ({ format, width, height })));
      made.jobs.forEach((job, j) => {
        const { format, width, height, channels, rgba } = job, rows = bandRows(format, width, bandTexels as number), cut: Uint8Array[] = [];
        for (let b = 0, n = bandCount(height, rows); b < n; b++) {
          const y0 = b * rows, y1 = Math.min(height, y0 + rows), band = new Uint8Array(rgba.subarray(y0 * width * 4, y1 * width * 4));
          cut.push(band);
          transfer.push(band.buffer);
          bands.push({ texture: k, job: j, y0, y1, bytes: bandBlockBytes(format, width, y1 - y0) });
        }
        sent.push({ format, width, height, channels, bands: cut });
      });
      post({ zorzaPack: PACK_PROTOCOL, type: 'jobs', id, texture: k, jobs: sent }, transfer);
    }
    held = { id, prepared, layouts, jobs, bands };
    post({ zorzaPack: PACK_PROTOCOL, type: 'prepared', id, textures: prepared.textures.length }, NO_TRANSFER);
  }

  /** The build a redo or finish request names: the one this worker holds. */
  function heldFor(data: Record<string, unknown>): Held {
    if (held === null || data.build !== held.id) throw new PackError('pack worker holds no such build');
    return held;
  }

  function redo(id: number, data: Record<string, unknown>): void {
    const h = heldFor(data), index = data.band;
    if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= h.bands.length) {
      throw new PackError('pack worker was asked for a band it did not cut');
    }
    const band = h.bands[index as number];
    // The texture's jobs again: the same pixels the first part cut this band from.
    const job = textureJobs(h.prepared, band.texture).jobs[band.job];
    const { width } = job;
    const [made] = encodeTexture(h.prepared, band.texture, [{
      ...job, height: band.y1 - band.y0, rgba: job.rgba.subarray(band.y0 * width * 4, band.y1 * width * 4),
    }], encodeInThread);
    const blocks = ownBytes(made);
    if (blocks.byteLength !== band.bytes) throw new PackError('pack worker encoded a band to the wrong size');
    post({ zorzaPack: PACK_PROTOCOL, type: 'blocks', id, blocks }, [blocks.buffer]);
  }

  function finish(id: number, data: Record<string, unknown>): void {
    const h = heldFor(data), blocks = data.blocks;
    held = null;
    if (!Array.isArray(blocks) || blocks.length !== h.bands.length) throw new PackError('pack worker received the blocks of another build');
    for (let g = 0; g < h.bands.length; g++) {
      if (!(blocks[g] instanceof Uint8Array) || (blocks[g] as Uint8Array).byteLength !== h.bands[g].bytes) {
        throw new PackError('pack worker received the blocks of another build');
      }
    }
    // Each level's blocks, its bands joined in order: a level's blocks are stored row by row.
    let g = 0;
    const encoded: EncodedTexture[] = h.layouts.map((layout, k) => ({
      layout,
      blocks: h.jobs[k].map(({ format, width, height }) => {
        const level = new Uint8Array(bandBlockBytes(format, width, height));
        for (let at = 0; at < level.length; g++) {
          level.set(blocks[g] as Uint8Array, at);
          at += (blocks[g] as Uint8Array).byteLength;
        }
        return level;
      }),
    }));
    const { bytes, toc, stats, warnings } = finishPack(h.prepared, encoded);
    const own = ownBytes(bytes);
    post({ zorzaPack: PACK_PROTOCOL, type: 'result', id, bytes: own, toc, stats, warnings }, [own.buffer]);
  }

  scope.addEventListener('message', receive);
  scope.start?.();
}

const dedicated = (globalThis as { DedicatedWorkerGlobalScope?: new () => object }).DedicatedWorkerGlobalScope;
if (typeof dedicated === 'function' && globalThis instanceof dedicated) {
  servePack(globalThis as unknown as PackWorkerScope);
}

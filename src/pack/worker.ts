// A pack worker (zorzajs/pack/worker): it runs the first and last parts of a build for createPackWorkers (workers.ts)
// and encodes bands of texture levels, over its own scope in a dedicated worker or over an application-owned port.
// protocol.ts has the messages. Importing this module in a dedicated worker serves that worker's scope.

import { PackError, type TextureBlockFormat } from '../asset/pack-format.ts';
import { encodeTexture, finishPack, preparePack, textureJobs, type EncodedTexture, type PackInput, type PreparedPack } from './build.ts';
import { GlbError } from './glb.ts';
import {
  bandAt, bandBlockBytes, bandCount, bandRows, batchSize, isRecord, MAX_BAND_TEXELS, MIN_BATCH_TEXELS, ownBytes, PACK_PROTOCOL,
  shapeWords, type BandShape, type BatchMessage, type ErrorKind,
} from './protocol.ts';
import { encodeInThread, encodeJob, type EncodeJob, type VariantLayout } from './texture-variants.ts';

type Listener = (event: { readonly data: unknown }) => void;

/** The scope of a dedicated worker, or an application-owned port inside one. @experimental */
export interface PackWorkerScope {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: 'message', listener: Listener): void;
  removeEventListener?(type: 'message', listener: Listener): void;
  start?(): void;
}

/** A band of a held build: its texture, its job and its rows. */
interface HeldBand {
  readonly texture: number;
  readonly job: number;
  readonly y0: number;
  readonly y1: number;
}

/** A batch of a held build: its bands, in order, and the bytes of their blocks. */
interface HeldBatch {
  readonly bands: readonly HeldBand[];
  readonly bytes: number;
}

/** A build between its first part and its last: what this worker made and sent. */
interface Held {
  readonly id: number;
  readonly prepared: PreparedPack;
  readonly layouts: VariantLayout[];
  /** Per texture, per job: its format and size. */
  readonly jobs: { readonly format: TextureBlockFormat; readonly width: number; readonly height: number }[][];
  /** The batches it sent, in order. */
  readonly batches: HeldBatch[];
  /** The bands left at the end, too few texels for a batch, and the blocks this worker encoded them to. */
  readonly kept: { readonly bands: readonly HeldBand[]; readonly blocks: readonly Uint8Array[] };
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
    // fetchPack's worker may serve the same scope: its messages are its own.
    if (isRecord(data) && data.zorzaFetch !== undefined) return;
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
    const { shapes, rgba } = data;
    const size = shapes instanceof Uint32Array ? batchSize(shapes) : null;
    if (size === null || !(rgba instanceof Uint8Array) || rgba.byteLength !== size.texels * 4) {
      throw new PackError('pack worker received a batch whose texels do not match its bands');
    }
    const blocks = new Uint8Array(size.bytes);
    for (let i = 0, from = 0, at = 0; i < size.bands; i++) {
      const band = bandAt(shapes as Uint32Array, i)!, n = band.width * band.height * 4;
      const made = encodeJob({ ...band, rgba: rgba.subarray(from, from + n) });
      if (made.byteLength !== bandBlockBytes(band.format, band.width, band.height)) throw new PackError('pack worker encoded a band to the wrong size');
      blocks.set(made, at);
      from += n;
      at += made.byteLength;
    }
    post({ zorzaPack: PACK_PROTOCOL, type: 'blocks', id, blocks }, [blocks.buffer]);
  }

  function build(id: number, data: Record<string, unknown>): void {
    const bandTexels = data.bandTexels;
    if (!Number.isSafeInteger(bandTexels) || (bandTexels as number) < 1 || (bandTexels as number) > MAX_BAND_TEXELS || !Array.isArray(data.inputs)) {
      throw new PackError('pack worker received a build request it cannot read');
    }
    const prepared = preparePack(data.inputs as PackInput[], isRecord(data.options) ? data.options : {});
    const layouts: VariantLayout[] = [], jobs: Held['jobs'] = [], batches: HeldBatch[] = [];
    // Bands of fewer than MIN_BATCH_TEXELS texels wait here, their texels copied, until together they make a batch.
    let small: { bands: HeldBand[]; shapes: BandShape[]; rgba: Uint8Array[]; texels: number } = { bands: [], shapes: [], rgba: [], texels: 0 };
    for (let k = 0; k < prepared.textures.length; k++) {
      // One texture's pixels at a time: its levels are cut into bands that leave in its batches message.
      const made = textureJobs(prepared, k);
      const sent: BatchMessage[] = [], transfer: ArrayBuffer[] = [];
      const send = (bands: HeldBand[], shapes: BandShape[], parts: Uint8Array[], texels: number): void => {
        const rgba = new Uint8Array(texels * 4), words = shapeWords(shapes);
        let at = 0, bytes = 0;
        for (const part of parts) {
          rgba.set(part, at);
          at += part.byteLength;
        }
        for (const { format, width, height } of shapes) bytes += bandBlockBytes(format, width, height);
        sent.push({ shapes: words, rgba });
        transfer.push(words.buffer, rgba.buffer);
        batches.push({ bands, bytes });
      };
      layouts.push(made.layout);
      jobs.push(made.jobs.map(({ format, width, height }) => ({ format, width, height })));
      made.jobs.forEach((job, j) => {
        const { format, width, height, channels, rgba } = job, rows = bandRows(format, width, bandTexels as number);
        for (let b = 0, n = bandCount(height, rows); b < n; b++) {
          const y0 = b * rows, y1 = Math.min(height, y0 + rows), texels = width * (y1 - y0);
          const band: HeldBand = { texture: k, job: j, y0, y1 }, shape: BandShape = { format, width, height: y1 - y0, channels };
          const pixels = rgba.subarray(y0 * width * 4, y1 * width * 4);
          if (texels >= MIN_BATCH_TEXELS) {
            send([band], [shape], [pixels], texels);
            continue;
          }
          small.bands.push(band);
          small.shapes.push(shape);
          small.rgba.push(pixels.slice());
          small.texels += texels;
          if (small.texels >= MIN_BATCH_TEXELS) {
            send(small.bands, small.shapes, small.rgba, small.texels);
            small = { bands: [], shapes: [], rgba: [], texels: 0 };
          }
        }
      });
      if (sent.length > 0) post({ zorzaPack: PACK_PROTOCOL, type: 'batches', id, batches: sent }, transfer);
    }
    // Fewer texels than a batch: encoded here, as buildPack would.
    const kept = { bands: small.bands, blocks: small.bands.map((band, i) => encodeTexture(prepared, band.texture, [{ ...small.shapes[i], rgba: small.rgba[i] }], encodeInThread)[0]) };
    held = { id, prepared, layouts, jobs, batches, kept };
    post({ zorzaPack: PACK_PROTOCOL, type: 'prepared', id }, NO_TRANSFER);
  }

  /** The build a redo or finish request names: the one this worker holds. */
  function heldFor(data: Record<string, unknown>): Held {
    if (held === null || data.build !== held.id) throw new PackError('pack worker holds no such build');
    return held;
  }

  function redo(id: number, data: Record<string, unknown>): void {
    const h = heldFor(data), index = data.batch;
    if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= h.batches.length) {
      throw new PackError('pack worker was asked for a batch it did not make');
    }
    const batch = h.batches[index as number], blocks = new Uint8Array(batch.bytes);
    let at = 0;
    for (let i = 0; i < batch.bands.length;) {
      // A texture's jobs again, once for its bands in a row: the same pixels the first part cut them from.
      const k = batch.bands[i].texture, { jobs } = textureJobs(h.prepared, k), run: EncodeJob[] = [];
      for (; i < batch.bands.length && batch.bands[i].texture === k; i++) {
        const band = batch.bands[i], job = jobs[band.job], { width } = job;
        run.push({ ...job, height: band.y1 - band.y0, rgba: job.rgba.subarray(band.y0 * width * 4, band.y1 * width * 4) });
      }
      for (const made of encodeTexture(h.prepared, k, run, encodeInThread)) {
        if (at + made.byteLength > blocks.byteLength) throw new PackError('pack worker encoded a band to the wrong size');
        blocks.set(made, at);
        at += made.byteLength;
      }
    }
    if (at !== blocks.byteLength) throw new PackError('pack worker encoded a band to the wrong size');
    post({ zorzaPack: PACK_PROTOCOL, type: 'blocks', id, blocks }, [blocks.buffer]);
  }

  function finish(id: number, data: Record<string, unknown>): void {
    const h = heldFor(data), blocks = data.blocks;
    held = null;
    if (!Array.isArray(blocks) || blocks.length !== h.batches.length) throw new PackError('pack worker received the blocks of another build');
    for (let g = 0; g < h.batches.length; g++) {
      if (!(blocks[g] instanceof Uint8Array) || (blocks[g] as Uint8Array).byteLength !== h.batches[g].bytes) {
        throw new PackError('pack worker received the blocks of another build');
      }
    }
    // Each level's blocks, its bands put in place: a level's blocks are stored row by row, and a band is whole block
    // rows, so the blocks of the rows above it come first.
    const levels = h.jobs.map((js) => js.map(({ format, width, height }) => new Uint8Array(bandBlockBytes(format, width, height))));
    const place = (band: HeldBand, made: Uint8Array): void => {
      const { format, width } = h.jobs[band.texture][band.job];
      levels[band.texture][band.job].set(made, bandBlockBytes(format, width, band.y0));
    };
    h.batches.forEach(({ bands }, g) => {
      let at = 0;
      for (const band of bands) {
        const { format, width } = h.jobs[band.texture][band.job], n = bandBlockBytes(format, width, band.y1 - band.y0);
        place(band, (blocks[g] as Uint8Array).subarray(at, at + n));
        at += n;
      }
    });
    h.kept.bands.forEach((band, i) => place(band, h.kept.blocks[i]));
    const encoded: EncodedTexture[] = h.layouts.map((layout, k) => ({ layout, blocks: levels[k] }));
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

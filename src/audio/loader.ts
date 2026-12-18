// Decoded-buffer cache.
//
// Every file is fetched and decoded at most once while anything references
// it: some hosts serve files with Cache-Control: no-store, so a second fetch
// would be a second download. Entries are keyed by the URL of the first
// usable alternative (or the caller's key for byte sources) and reference
// counted; concurrent requests for the same key share one in-flight promise;
// the last release drops the buffer.

import { EngineError } from '../core/assert.ts';
import { decodeBytes, rankSources, type FormatSupport, type ResolvedSource } from './formats.ts';
import type { Envelope } from './envelope.ts';
import type { ResponseLike } from './types.ts';

export const ENTRY_IDLE = 0;
export const ENTRY_LOADING = 1;
export const ENTRY_READY = 2;
export const ENTRY_ERROR = 3;

export class CacheEntry {
  readonly key: string;
  sources: ResolvedSource[];
  state = ENTRY_IDLE;
  buffer: AudioBuffer | null = null;
  refs = 0;
  /** Decoded PCM bytes. */
  bytes = 0;
  bytesLoaded = 0;
  bytesTotal = 0;
  chosen: ResolvedSource | null = null;
  error: Error | null = null;
  promise: Promise<CacheEntry> | null = null;
  envelope: Envelope | null = null;
  wantEnvelope = false;
  readonly listeners = new Set<() => void>();
  constructor(key: string, sources: ResolvedSource[]) {
    this.key = key;
    this.sources = sources;
  }
}

export interface LoaderHooks {
  context(): BaseAudioContext;
  support: FormatSupport;
  fetch(url: string): Promise<ResponseLike>;
  concurrency: number;
  onDecodeError(): void;
  onLoadError(): void;
  /** The loudness envelope of a decoded buffer, or null while the engine has no envelope code (no createDialogue yet). */
  envelope(buffer: AudioBuffer): Envelope | null;
}

export class BufferCache {
  readonly entries = new Map<string, CacheEntry>();
  private readonly hooks: LoaderHooks;
  private active = 0;
  private readonly queue: (() => void)[] = [];
  /** Number of fetch/decode jobs started (tests check dedupe with it). */
  fetches = 0;
  /** Bumped on every change that affects the totals, so stats refresh only then. */
  version = 0;

  constructor(hooks: LoaderHooks) {
    this.hooks = hooks;
  }

  /** Key an alternatives list maps to under the current format support. */
  keyFor(sources: ResolvedSource[]): string {
    const ranked = rankSources(sources, this.hooks.support, 'decode');
    return (ranked[0] ?? sources[0]).key;
  }

  /** Takes a reference and starts loading if needed. */
  acquire(sources: ResolvedSource[], wantEnvelope: boolean): CacheEntry {
    const ranked = rankSources(sources, this.hooks.support, 'decode');
    const key = (ranked[0] ?? sources[0]).key;
    let e = this.entries.get(key);
    if (!e) {
      e = new CacheEntry(key, ranked.length ? ranked : sources);
      this.entries.set(key, e);
    }
    e.refs++;
    if (wantEnvelope && !e.wantEnvelope) {
      e.wantEnvelope = true;
      if (e.buffer && !e.envelope) e.envelope = this.hooks.envelope(e.buffer);
    }
    if (e.state === ENTRY_IDLE) this.start(e);
    return e;
  }

  /** Drops a reference; the buffer goes with the last one. */
  release(e: CacheEntry): void {
    if (e.refs <= 0) return;
    e.refs--;
    if (e.refs === 0) {
      this.entries.delete(e.key);
      e.buffer = null;
      e.envelope = null;
      e.bytes = 0;
      this.version++;
    }
  }

  private start(e: CacheEntry): void {
    e.state = ENTRY_LOADING;
    this.version++;
    e.promise = new Promise<CacheEntry>(resolve => {
      const run = (): void => {
        this.active++;
        this.fetches++;
        this.loadEntry(e).then(() => {
          this.active--;
          this.version++;
          const next = this.queue.shift();
          if (next) next();
          resolve(e);
          for (const l of e.listeners) l();
        });
      };
      if (this.active < this.hooks.concurrency) run(); else this.queue.push(run);
    });
  }

  private async loadEntry(e: CacheEntry): Promise<void> {
    let lastError: Error | null = null;
    for (const src of e.sources) {
      let data: ArrayBuffer;
      try {
        data = src.bytes ? copyBytes(src.bytes) : await this.download(src.url, e);
      } catch (err) {
        lastError = err as Error;
        this.hooks.onLoadError();
        continue;
      }
      if (e.refs === 0) { e.state = ENTRY_IDLE; return; } // unloaded while fetching
      try {
        const buffer = await decodeBytes(this.hooks.context(), data);
        e.buffer = buffer;
        e.bytes = buffer.length * buffer.numberOfChannels * 4;
        e.chosen = src;
        if (e.wantEnvelope) e.envelope = this.hooks.envelope(buffer);
        e.state = ENTRY_READY;
        e.error = null;
        if (e.refs === 0) { e.buffer = null; e.envelope = null; e.bytes = 0; e.state = ENTRY_IDLE; }
        return;
      } catch (err) {
        lastError = err as Error;
        this.hooks.onDecodeError();
      }
    }
    e.state = ENTRY_ERROR;
    e.error = lastError ?? new EngineError(`audio: no source for '${e.key}'`);
  }

  private async download(url: string, e: CacheEntry): Promise<ArrayBuffer> {
    const res = await this.hooks.fetch(url);
    if (!res.ok) throw new EngineError(`audio: ${url}: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    e.bytesTotal = total;
    const body = res.body;
    if (!body || typeof body.getReader !== 'function') {
      const buf = await res.arrayBuffer();
      e.bytesLoaded = buf.byteLength;
      for (const l of e.listeners) l();
      return buf;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      e.bytesLoaded = size;
      for (const l of e.listeners) l();
    }
    const out = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.byteLength; }
    return out.buffer;
  }

  totalBytes(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.bytes;
    return n;
  }

  readyCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.state === ENTRY_READY) n++;
    return n;
  }

  loadingCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.state === ENTRY_LOADING) n++;
    return n;
  }

  clear(): void {
    for (const e of this.entries.values()) { e.buffer = null; e.envelope = null; e.refs = 0; }
    this.entries.clear();
    this.version++;
  }
}

/** decodeAudioData detaches its argument, so byte sources are copied (the pack may keep its buffer). */
function copyBytes(b: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (b instanceof ArrayBuffer) return b.slice(0);
  const out = new Uint8Array(b.byteLength);
  out.set(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  return out.buffer;
}

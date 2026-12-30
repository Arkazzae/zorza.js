// Decoded-buffer cache.
//
// Every file is fetched and decoded at most once while anything references
// it: some hosts serve files with Cache-Control: no-store, so a second fetch
// would be a second download. An ordered list of alternatives holds its
// own reference to the file it is trying. Different lists can share a
// download and still take different paths if the same file fails.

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
  resolve: ((entry: CacheEntry) => void) | null = null;
  controller: AbortController | null = null;
  /** Only on alternatives lists. The file currently being tried, or the one that worked. */
  file: CacheEntry | null = null;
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
  fetch(url: string, init: { signal: AbortSignal }): Promise<ResponseLike>;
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
  private readonly queue: CacheEntry[] = [];
  private readonly choices = new Map<string, CacheEntry>();
  /** Number of fetch/decode jobs started (tests check dedupe with it). */
  fetches = 0;
  /** Bumped on every change that affects the totals, so stats refresh only then. */
  version = 0;

  constructor(hooks: LoaderHooks) {
    this.hooks = hooks;
  }

  /** Takes a reference and starts loading if needed. */
  acquire(sources: ResolvedSource[], wantEnvelope: boolean): CacheEntry {
    return this.hold(rankSources(sources, this.hooks.support, 'decode'), wantEnvelope);
  }

  private hold(sources: ResolvedSource[], wantEnvelope: boolean): CacheEntry {
    const list = sources.length > 1, cache = list ? this.choices : this.entries;
    const key = list ? JSON.stringify(sources.map(s => s.key)) : sources[0].key;
    let e = cache.get(key);
    if (!e) {
      e = new CacheEntry(key, sources);
      cache.set(key, e);
    }
    e.refs++;
    if (wantEnvelope) {
      e.wantEnvelope = true;
      const file = e.file ?? e;
      file.wantEnvelope = true;
      if (file.buffer && !file.envelope) file.envelope = this.hooks.envelope(file.buffer);
    }
    if (e.state === ENTRY_IDLE) this.start(e);
    return e;
  }

  /** The last release ends waiters too, even if a decoder or injected fetch never settles. */
  release(e: CacheEntry): void {
    if (e.refs <= 0 || --e.refs > 0) return;
    if (e.sources.length > 1) this.choices.delete(e.key);
    else this.entries.delete(e.key);
    e.buffer = null;
    e.envelope = null;
    e.bytes = 0;
    this.version++;
    e.listeners.clear();
    if (e.state === ENTRY_LOADING) {
      const i = this.queue.indexOf(e);
      if (i !== -1) this.queue.splice(i, 1);
      e.state = ENTRY_ERROR;
      e.resolve?.(e);
      e.resolve = null;
      e.controller?.abort();
    }
    if (e.file) { this.release(e.file); e.file = null; }
  }

  private start(e: CacheEntry): void {
    e.state = ENTRY_LOADING;
    this.version++;
    e.promise = new Promise<CacheEntry>(resolve => { e.resolve = resolve; });
    if (e.sources.length > 1) {
      void this.choose(e);
      return;
    }
    if (this.active < this.hooks.concurrency) this.run(e);
    else this.queue.push(e);
  }

  private run(e: CacheEntry): void {
    this.active++;
    // Count slots until the public job settles, including cancellations.
    void e.promise!.then(() => {
      this.active--;
      while (this.queue.length) {
        const next = this.queue.shift()!;
        if (next.refs) { this.run(next); break; }
      }
    });
    // Finish installing references before calling an injected fetch.
    queueMicrotask(() => { if (e.refs) void this.loadFile(e); });
  }

  private settle(e: CacheEntry, state: number): void {
    e.state = state;
    this.version++;
    e.resolve!(e);
    e.resolve = null;
    e.controller = null;
    for (const l of e.listeners) l();
  }

  private async choose(e: CacheEntry): Promise<void> {
    for (const src of e.sources) {
      const file = e.file = this.hold([src], e.wantEnvelope);
      const report = (): void => {
        e.bytesLoaded = file.bytesLoaded;
        e.bytesTotal = file.bytesTotal;
        for (const l of e.listeners) l();
      };
      file.listeners.add(report);
      // Other lists can keep the file alive after this list is released.
      await Promise.race([file.promise, e.promise]);
      file.listeners.delete(report);
      if (!e.refs) return;
      if (file.state === ENTRY_READY) {
        e.chosen = src;
        e.error = null;
        e.buffer = file.buffer;
        e.bytesLoaded = file.bytesLoaded;
        e.bytesTotal = file.bytesTotal;
        this.settle(e, ENTRY_READY);
        return;
      }
      e.error = file.error;
      e.file = null;
      this.release(file);
    }
    this.settle(e, ENTRY_ERROR);
  }

  private async loadFile(e: CacheEntry): Promise<void> {
    const src = e.sources[0];
    this.fetches++;
    let decoding = false;
    try {
      const data = src.bytes ? copyBytes(src.bytes) : await this.download(src.url, e);
      if (!e.refs) return;
      decoding = true;
      const buffer = await decodeBytes(this.hooks.context(), data);
      if (!e.refs) return;
      if (e.wantEnvelope) e.envelope = this.hooks.envelope(buffer);
      e.buffer = buffer;
      e.bytes = buffer.length * buffer.numberOfChannels * 4;
      e.chosen = src;
    } catch (err) {
      if (!e.refs) return;
      if (decoding) this.hooks.onDecodeError(); else this.hooks.onLoadError();
      e.error = err as Error;
      this.settle(e, ENTRY_ERROR);
      return;
    }
    this.settle(e, ENTRY_READY);
  }

  private async download(url: string, e: CacheEntry): Promise<ArrayBuffer> {
    const { signal } = e.controller = new AbortController();
    const res = await this.hooks.fetch(url, { signal });
    signal.throwIfAborted();
    if (!res.ok) throw new EngineError(`audio: ${url}: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    e.bytesTotal = total;
    const body = res.body;
    if (!body || typeof body.getReader !== 'function') {
      const buf = await res.arrayBuffer();
      signal.throwIfAborted();
      e.bytesLoaded = buf.byteLength;
      for (const l of e.listeners) l();
      return buf;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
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
    this.queue.length = 0;
    for (const cache of [this.choices, this.entries]) {
      for (const e of cache.values()) { e.refs = 1; this.release(e); }
    }
  }
}

/** decodeAudioData detaches its argument, so byte sources are copied (the pack may keep its buffer). */
function copyBytes(b: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (b instanceof ArrayBuffer) return b.slice(0);
  const out = new Uint8Array(b.byteLength);
  out.set(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  return out.buffer;
}

// Format identification and choice.
//
// A sound lists its sources by format, best first. Which ones are usable
// depends on the mode:
//   - decoded sounds: what decodeAudioData really accepts. probeDecoding()
//     decodes a tiny embedded file of each format once (format-probes.ts);
//     canPlayType answers until the probes finish, and a source that still
//     fails to decode falls through to the next one at load time.
//   - streamed sounds: what a media element can play (canPlayType).

import { EngineError } from '../core/assert.ts';
import { FORMAT_PROBES, base64ToBytes, wavProbe } from './format-probes.ts';
import type { MediaElementLike, SourceSpec } from './types.ts';

export const FORMATS = ['opus', 'webm', 'ogg', 'm4a', 'mp3', 'flac', 'wav'] as const;
export type Format = (typeof FORMATS)[number];

export const FORMAT_MIME: Record<Format, string> = {
  opus: 'audio/ogg; codecs="opus"',
  webm: 'audio/webm; codecs="opus"',
  ogg: 'audio/ogg; codecs="vorbis"',
  m4a: 'audio/mp4; codecs="mp4a.40.2"',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav; codecs="1"',
};

const ALIASES: Record<string, Format> = {
  opus: 'opus', webm: 'webm', weba: 'webm', ogg: 'ogg', oga: 'ogg', m4a: 'm4a', mp4: 'm4a', aac: 'm4a',
  mp3: 'mp3', mpeg: 'mp3', flac: 'flac', wav: 'wav', wave: 'wav',
};

/** Normalises a format name or file extension; null when unknown. */
export function normaliseFormat(name: string | undefined | null): Format | null {
  if (!name) return null;
  return ALIASES[name.toLowerCase().replace(/^\./, '')] ?? null;
}

/** Format from a URL's path extension (query and hash ignored). */
export function formatFromUrl(url: string): Format | null {
  let end = url.length;
  const q = url.indexOf('?'); if (q >= 0) end = q;
  const h = url.indexOf('#'); if (h >= 0 && h < end) end = h;
  const path = url.slice(0, end);
  const slash = path.lastIndexOf('/');
  const dot = path.lastIndexOf('.');
  if (dot <= slash) return null;
  return normaliseFormat(path.slice(dot + 1));
}

/** Identifies encoded audio from its first bytes. */
export function sniffFormat(bytes: ArrayBuffer | ArrayBufferView): Format | null {
  const b = bytes instanceof ArrayBuffer ? new Uint8Array(bytes, 0, Math.min(64, bytes.byteLength))
    : new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(64, bytes.byteLength));
  const s = (o: number, t: string): boolean => {
    if (o + t.length > b.length) return false;
    for (let i = 0; i < t.length; i++) if (b[o + i] !== t.charCodeAt(i)) return false;
    return true;
  };
  if (s(0, 'RIFF') && s(8, 'WAVE')) return 'wav';
  if (s(0, 'fLaC')) return 'flac';
  if (s(0, 'OggS')) {
    // First page carries the codec identification header.
    for (let i = 26; i + 8 <= b.length; i++) if (s(i, 'OpusHead')) return 'opus';
    return 'ogg';
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  if (s(4, 'ftyp')) return 'm4a';
  if (s(0, 'ID3')) return 'mp3';
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) {
    // MPEG audio frame sync; layer bits 01 = layer III. ADTS AAC has layer 00.
    return ((b[1] >> 1) & 3) === 0 ? 'm4a' : 'mp3';
  }
  return null;
}

export type Support = 'probably' | 'maybe' | '';

/** What this browser can decode and stream. */
export class FormatSupport {
  /** decodeAudioData result per format: true, false, or undefined (not probed yet). */
  readonly decode: Partial<Record<Format, boolean>> = {};
  readonly stream: Partial<Record<Format, Support>> = {};
  probed = false;
  private probing: Promise<void> | null = null;

  /** Fills `stream` from canPlayType (synchronous). */
  queryElement(el: Pick<MediaElementLike, 'canPlayType'> | null): void {
    for (const f of FORMATS) {
      let r: Support = '';
      try { r = el ? (el.canPlayType(FORMAT_MIME[f]) as Support) : ''; } catch { r = ''; }
      this.stream[f] = r === 'probably' || r === 'maybe' ? r : '';
    }
  }

  /** Decodes each embedded probe once; never rejects. */
  probeDecoding(ctx: BaseAudioContext): Promise<void> {
    if (this.probing) return this.probing;
    const jobs: Promise<void>[] = [];
    for (const f of FORMATS) {
      const bytes = f === 'wav' ? wavProbe() : FORMAT_PROBES[f] ? base64ToBytes(FORMAT_PROBES[f]) : null;
      if (!bytes) continue;
      jobs.push(decodeBytes(ctx, bytes).then(b => { this.decode[f] = b.length > 0; }, () => { this.decode[f] = false; }));
    }
    this.probing = Promise.all(jobs).then(() => { this.probed = true; });
    return this.probing;
  }

  /** Whether a format can be used in the given mode (decode uses probe results when known). */
  usable(format: Format | null, mode: 'decode' | 'stream'): boolean {
    if (format === null) return true; // unknown: let the decoder decide
    if (mode === 'decode') {
      const d = this.decode[format];
      if (d !== undefined) return d;
    }
    const s = this.stream[format];
    // Before probing (or without an element) assume the common formats work.
    if (s === undefined) return format === 'mp3' || format === 'wav';
    return s !== '';
  }
}

export interface ResolvedSource {
  /** URL, or '' for byte sources. */
  url: string;
  bytes: ArrayBuffer | ArrayBufferView | null;
  /** Cache key: URL or the caller's key. */
  key: string;
  format: Format | null;
}

let byteKeySerial = 0;

/** Normalises one SourceSpec (sprite references are resolved by the caller). */
export function resolveSpec(spec: SourceSpec): ResolvedSource | null {
  if (typeof spec === 'string') return { url: spec, bytes: null, key: spec, format: formatFromUrl(spec) };
  if ('url' in spec) return { url: spec.url, bytes: null, key: spec.url, format: normaliseFormat(spec.format) ?? formatFromUrl(spec.url) };
  if ('bytes' in spec) {
    const key = spec.key ?? `bytes:${++byteKeySerial}`;
    return { url: '', bytes: spec.bytes, key, format: normaliseFormat(spec.format) ?? sniffFormat(spec.bytes) };
  }
  return null;
}

/**
 * Orders alternatives for loading: usable ones in authoring order, a 'maybe'
 * after the 'probably' ones for streams. Formats known to be unusable are left
 * out (every fetch is a full download under no-store), unless nothing else
 * is left, in which case they are tried as a last resort.
 */
export function rankSources(sources: ResolvedSource[], support: FormatSupport, mode: 'decode' | 'stream'): ResolvedSource[] {
  const good: ResolvedSource[] = [], maybe: ResolvedSource[] = [], bad: ResolvedSource[] = [];
  for (const s of sources) {
    if (!support.usable(s.format, mode)) bad.push(s);
    else if (mode === 'stream' && s.format && support.stream[s.format] === 'maybe') maybe.push(s);
    else good.push(s);
  }
  const ranked = good.concat(maybe);
  return ranked.length ? ranked : bad;
}

/** decodeAudioData with both the promise and the callback forms (old Safari). */
export function decodeBytes(ctx: BaseAudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((ok, fail) => {
    let settled = false;
    const resolve = (b: AudioBuffer): void => { if (!settled) { settled = true; ok(b); } };
    const reject = (e: unknown): void => { if (!settled) { settled = true; fail(e instanceof Error ? e : new EngineError(`audio: ${String(e ?? 'decode failed')}`)); } };
    try {
      const p = ctx.decodeAudioData(data, resolve, reject) as Promise<AudioBuffer> | undefined;
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    } catch (e) { reject(e); }
  });
}

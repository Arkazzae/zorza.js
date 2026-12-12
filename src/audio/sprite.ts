// Audio sprites and playback-position arithmetic.
//
// A sprite is one encoded file holding many clips; each region has an offset
// and a duration in the decoded buffer, and may loop. Two definition formats
// are accepted:
//   - Howler's: { src: [...], sprite: { name: [offsetMs, durationMs, loop?] } }
//   - seconds:  { src: [...], regions: { name: { offset, duration, loop?, loopStart?, loopEnd? } } }
// tools/audio/sprite.ts writes the Howler form (plus sampleRate and gap), so
// existing Howler tooling can read the same files.

import { EngineError } from '../core/assert.ts';
import type { Alternatives } from './types.ts';

export interface SpriteRegion {
  name: string;
  /** Seconds from the start of the decoded buffer. */
  offset: number;
  duration: number;
  loop: boolean;
  /** Loop region relative to the region start (seconds). */
  loopStart: number;
  loopEnd: number;
}

export interface SpriteDef {
  src: Alternatives;
  regions: SpriteRegion[];
}

export interface SpriteJson {
  src?: Alternatives;
  urls?: Alternatives;
  sprite?: Record<string, [number, number] | [number, number, boolean]>;
  regions?: Record<string, { offset: number; duration: number; loop?: boolean; loopStart?: number; loopEnd?: number }>;
  sampleRate?: number;
}

/** Parses either sprite format; throws on invalid regions (load time). */
export function parseSprite(json: SpriteJson, srcOverride?: Alternatives): SpriteDef {
  const src = srcOverride ?? json.src ?? json.urls;
  if (src === undefined) throw new EngineError('sprite: no src');
  const regions: SpriteRegion[] = [];
  if (json.sprite) {
    for (const name of Object.keys(json.sprite)) {
      const r = json.sprite[name];
      if (!Array.isArray(r) || r.length < 2) throw new EngineError(`sprite: region '${name}' must be [offsetMs, durationMs, loop?]`);
      const offset = r[0] / 1000, duration = r[1] / 1000;
      regions.push(checkRegion({ name, offset, duration, loop: r[2] === true, loopStart: 0, loopEnd: duration }));
    }
  }
  if (json.regions) {
    for (const name of Object.keys(json.regions)) {
      const r = json.regions[name];
      regions.push(checkRegion({
        name, offset: r.offset, duration: r.duration, loop: r.loop === true,
        loopStart: r.loopStart ?? 0, loopEnd: r.loopEnd ?? r.duration,
      }));
    }
  }
  if (regions.length === 0) throw new EngineError('sprite: no regions');
  return { src, regions };
}

function checkRegion(r: SpriteRegion): SpriteRegion {
  if (!(r.offset >= 0) || !(r.duration > 0)) throw new EngineError(`sprite: region '${r.name}' needs offset ≥ 0 and duration > 0`);
  if (!(r.loopStart >= 0) || !(r.loopEnd > r.loopStart) || r.loopEnd > r.duration + 1e-9) {
    throw new EngineError(`sprite: region '${r.name}' loop points must satisfy 0 ≤ loopStart < loopEnd ≤ duration`);
  }
  return r;
}

/**
 * The part of a buffer a voice plays, in absolute buffer seconds. A clip that
 * is a whole file has start 0 and end = buffer duration.
 */
export interface Clip {
  start: number;
  end: number;
  /** Absolute loop points (buffer seconds), used when the voice loops. */
  loopStart: number;
  loopEnd: number;
  loop: boolean;
}

export function clipFromRegion(r: SpriteRegion, out: Clip): Clip {
  out.start = r.offset; out.end = r.offset + r.duration;
  out.loopStart = r.offset + r.loopStart; out.loopEnd = r.offset + r.loopEnd;
  out.loop = r.loop;
  return out;
}

export function wholeClip(duration: number, loopStart: number | undefined, loopEnd: number | undefined, loop: boolean, out: Clip): Clip {
  out.start = 0; out.end = duration;
  out.loopStart = clamp(loopStart ?? 0, 0, duration);
  out.loopEnd = clamp(loopEnd ?? duration, out.loopStart, duration);
  if (out.loopEnd <= out.loopStart) { out.loopStart = 0; out.loopEnd = duration; }
  out.loop = loop;
  return out;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Wraps an absolute buffer position into a loop. Positions before loopEnd are
 * returned unchanged (an intro before loopStart plays once).
 */
export function wrapLoop(pos: number, loopStart: number, loopEnd: number): number {
  if (pos < loopEnd) return pos;
  const len = loopEnd - loopStart;
  if (!(len > 0)) return loopStart;
  return loopStart + ((pos - loopStart) % len);
}

/**
 * Buffer position after `elapsed` seconds of context time from `anchorPos`,
 * playing at `rate`. Returns −1 when a non-looping clip has finished.
 */
export function advancePosition(anchorPos: number, elapsed: number, rate: number, loop: boolean, clip: Clip): number {
  const raw = anchorPos + (elapsed > 0 ? elapsed : 0) * rate;
  if (loop) return wrapLoop(raw, clip.loopStart, clip.loopEnd);
  return raw >= clip.end ? -1 : raw;
}

/** Context time at which a non-looping voice at `pos` reaches the clip end. */
export function endTimeFrom(anchorTime: number, pos: number, rate: number, clip: Clip): number {
  return rate > 0 ? anchorTime + (clip.end - pos) / rate : Infinity;
}

/**
 * Arguments for AudioBufferSourceNode.start(when, offset, duration?) for a
 * voice at buffer position `pos`. A looping voice gets no duration; a clip
 * that ends before the buffer does gets one (in buffer time, so it holds at
 * any playback rate). Returns the duration or −1 for "omit".
 */
export function startDuration(pos: number, loop: boolean, clip: Clip, bufferDuration: number): number {
  if (loop) return -1;
  if (clip.end >= bufferDuration - 1e-9) return -1;
  return Math.max(0, clip.end - pos);
}

/** Groups names that differ only by a trailing _NN into variant lists, keeping order. */
export function groupVariants(names: readonly string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const n of names) {
    const m = /^(.*)_(\d+)$/.exec(n);
    const base = m ? m[1] : n;
    let g = groups.get(base);
    if (!g) groups.set(base, g = []);
    g.push(n);
  }
  for (const g of groups.values()) g.sort(byIndexThenName);
  return groups;
}

function byIndexThenName(a: string, b: string): number {
  const ia = /_(\d+)$/.exec(a), ib = /_(\d+)$/.exec(b);
  if (ia && ib) return Number(ia[1]) - Number(ib[1]);
  return a < b ? -1 : a > b ? 1 : 0;
}

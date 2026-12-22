// Every frame of a track drawn twice side by side, without and with zorzajs/occlusion, compared pixel by pixel
// (?mode=occlusion): the engine's depth, which must be bit for bit the same, both against the reference pass, and the
// colour before the temporal resolve. WebGPU only; WebGL 2 reads no depth back.
//
// ?fault=stale stops rebuilding the depth pyramid after a few frames and ?fault=limit drops instances past a group's
// first 64, to show that the comparison catches holes; a run with a fault passes only when it finds them.

import type { TrackManifest } from './manifest.ts';
import { openPlayer, settle, type PlayOptions } from './player.ts';
import type { Capture } from './capture.ts';

/** The frame from which fault=stale keeps its pyramid. */
const STALE_FROM = 8;

export interface OcclusionComparison {
  frames: number;
  /** Pixels, over all frames, where the engine's depth differs with occlusion on: farther or empty, or nearer. */
  farther: number;
  nearer: number;
  /** Frames with such pixels, and the worst one. */
  frameHoles: number[];
  /** Pixels where the engine is farther than the reference by more than 2 % + 2 cm, without and with occlusion. */
  referenceHolesOff: number;
  referenceHolesOn: number;
  /** Pixels that are such a hole with occlusion on and not without. */
  missing: number;
  /** Depth samples (all of every multisampled pixel) farther or empty, or nearer, with occlusion on. */
  samplesFarther: number;
  samplesNearer: number;
  /** Pixels whose colour before the resolve differs. */
  colourDiffers: number;
  /** Per manifest capture frame: what the counters said a few frames back. */
  counters: Record<string, unknown>[];
}

export async function compareOcclusion(
  manifest: TrackManifest, options: PlayOptions, fault: string | null, progress: (frame: number) => void,
): Promise<OcclusionComparison> {
  const { installTap } = await import('./capture.ts');
  const tap = installTap(options.backend);
  const result: OcclusionComparison = {
    frames: manifest.frames.length, farther: 0, nearer: 0, frameHoles: [], referenceHolesOff: 0, referenceHolesOn: 0, missing: 0, samplesFarther: 0, samplesNearer: 0, colourDiffers: 0, counters: [],
  };
  try {
    const off = await openPlayer(manifest, options);
    const on = await openPlayer(manifest, { ...options, occlusion: { counters: true } });
    try {
      await settle(off);
      await settle(on);
      const { culling } = on.culling as unknown as { culling: { fault: { stale: boolean; limit: number } } };
      for (let f = 0; f < manifest.frames.length; f++) {
        await new Promise(requestAnimationFrame);
        progress(f);
        // Late enough for the kept pyramid to hold statics: the first frames have no history, so no static is drawn early.
        if (f === STALE_FROM && fault === 'stale') culling.fault.stale = true;
        if (fault === 'limit') culling.fault.limit = 64;
        const a: Capture = await tap.capture(off, f), b: Capture = await tap.capture(on, f);
        const x = a.engineDepth!, y = b.engineDepth!;
        let farther = 0, nearer = 0;
        for (let i = 0; i < x.length; i++) {
          if (x[i] !== y[i]) {
            if (y[i] === 0 || (x[i] !== 0 && y[i] > x[i])) farther++;
            else nearer++;
          }
          const want = a.depth[i];
          if (want <= 0) continue;
          const holeOff = x[i] === 0 || x[i] > want * 1.02 + 0.02, holeOn = y[i] === 0 || y[i] > want * 1.02 + 0.02;
          if (holeOff) result.referenceHolesOff++;
          if (holeOn) result.referenceHolesOn++;
          if (holeOn && !holeOff) result.missing++;
        }
        // Reverse-Z as stored: smaller is farther, 0 is empty.
        const m = a.engineSamples!, n = b.engineSamples!;
        let lost = 0, gained = 0;
        for (let i = 0; i < m.length; i++) if (m[i] !== n[i]) { if (n[i] < m[i]) lost++; else gained++; }
        result.samplesFarther += lost;
        result.samplesNearer += gained;
        const p = new Uint32Array(a.preResolve.buffer), q = new Uint32Array(b.preResolve.buffer);
        for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) result.colourDiffers++;
        result.farther += farther;
        result.nearer += nearer;
        if (farther + nearer + lost + gained > 0) result.frameHoles.push(f);
        if (manifest.capture.includes(f)) {
          result.counters.push({ ...on.culling!.stats });
        }
      }
      for (const player of [off, on]) {
        const s = player.engine.stats;
        if (s.lateCompiles !== 0 || s.gpuErrors !== 0) throw new Error(`late compiles ${s.lateCompiles}, GPU errors ${s.gpuErrors}`);
      }
    } finally { off.close(); on.close(); }
  } finally { tap.close(); }
  return result;
}

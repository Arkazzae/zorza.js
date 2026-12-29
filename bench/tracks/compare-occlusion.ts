// Every frame of a track drawn twice side by side, without and with zorzajs/occlusion, compared pixel by pixel
// (?mode=occlusion): the engine's depth, which must be bit for bit the same, both against the reference pass, and the
// colour before the temporal resolve. WebGPU only; WebGL 2 reads no depth back.
//
// ?fault=stale stops rebuilding the depth pyramid after a few frames and ?fault=limit drops instances past a group's
// first 64, to show that the comparison catches holes; a run with a fault passes only when it finds them.

import { compareShadowAtlases } from '../../examples/shared/shadow-atlas.ts';
import type { TrackManifest } from './manifest.ts';
import { openPlayer, settle, type PlayOptions } from './player.ts';
import type { Capture } from './capture.ts';

/** The frame from which fault=stale keeps its pyramid. */
const STALE_FROM = 8;

export interface OcclusionComparison {
  frames: number;
  /** Number of raster samples per pixel and total samples checked, excluding frames skipped by --burst. */
  msaa: number;
  samplesCompared: number;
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
  /** Frames the culling had put itself aside (stats.suspended). */
  suspended: number;
  /** The variant's changes: the frame, CPU milliseconds of its draw and of the next without and with occlusion, and the instances counted hidden 8 frames on. */
  steps: { frame: number; name: string; off: number[]; on: number[]; hidden?: number; layouts?: number }[];
  /** Median CPU milliseconds of a draw without and with occlusion, and the mean over the frames no change was made near. */
  medianMs: number[];
  meanMs: number[];
  /** Per frame: CPU milliseconds of the draw without and with occlusion, and the chunks still waiting to be taken in. */
  ms: number[][];
  waiting: number[];
  /** Per manifest capture frame: what the counters said a few frames back. */
  counters: Record<string, unknown>[];
  /**
   * With PlayOptions.shadows, every compared frame's two atlases, texel by texel: the texels compared and drawn in, those
   * that differ and the frames with such, and in how many frames the maps were not the ones before.
   */
  shadows?: { frames: number; texels: number; covered: number; differing: number; differingFrames: number[]; changed: number };
}

export async function compareOcclusion(
  manifest: TrackManifest, options: PlayOptions, fault: string | null, progress: (frame: number) => void, control = false, burst = 1,
): Promise<OcclusionComparison> {
  const { installTap } = await import('./capture.ts');
  const tap = installTap(options.backend);
  const result: OcclusionComparison = {
    frames: manifest.frames.length, msaa: options.msaa ?? 4, samplesCompared: 0, farther: 0, nearer: 0, frameHoles: [], referenceHolesOff: 0, referenceHolesOn: 0, missing: 0, samplesFarther: 0, samplesNearer: 0, colourDiffers: 0, suspended: 0, steps: [], medianMs: [], meanMs: [], ms: [], waiting: [], counters: [],
  };
  try {
    const off = await openPlayer(manifest, options);
    // The control: both without occlusion, so that what differs between any two players is known.
    const on = await openPlayer(manifest, control ? options : { ...options, occlusion: { counters: true } });
    try {
      await settle(off);
      await settle(on);
      if (!control && !on.culling?.stats.active) throw new Error('the occlusion comparison has no active culling');
      const culling = (on.culling as unknown as { culling: { fault: { stale: boolean; limit: number } } } | null)?.culling;
      const times: number[][] = [[], []];
      let last = -1;
      for (let f = 0; f < manifest.frames.length; f++) {
        // In a burst the frames between two compared ones are drawn without a pause, as a page that writes a video does.
        const alone = f % burst === burst - 1 || manifest.capture.includes(f);
        if (alone) await new Promise(requestAnimationFrame);
        progress(f);
        // Late enough for the kept pyramid to hold statics: the first frames have no history, so no static is drawn early.
        if (f === STALE_FROM && fault === 'stale') culling!.fault.stale = true;
        if (fault === 'limit') culling!.fault.limit = 64;
        const name = await off.change(f);
        await on.change(f);
        if (!alone && name === null) {
          off.draw(f);
          times[0].push(off.drawMs);
          on.draw(f);
          times[1].push(on.drawMs);
          result.waiting.push(on.culling?.stats.waiting ?? 0);
          if (on.culling?.stats.suspended) result.suspended++;
          continue;
        }
        const a: Capture = await tap.capture(off, f);
        times[0].push(off.drawMs);
        const b: Capture = await tap.capture(on, f);
        times[1].push(on.drawMs);
        result.waiting.push(on.culling?.stats.waiting ?? 0);
        if (options.shadows) {
          const d = await compareShadowAtlases(off.scene, on.scene);
          const sum = (result.shadows ??= { frames: 0, texels: 0, covered: 0, differing: 0, differingFrames: [], changed: 0 });
          sum.frames++; sum.texels += d.texels; sum.covered += d.covered; sum.differing += d.differing;
          if (d.differing > 0) sum.differingFrames.push(f);
          if (d.sum !== last) sum.changed++;
          last = d.sum;
        }
        if (name !== null) result.steps.push({ frame: f, name, off: [], on: [] });
        if (on.culling?.stats.suspended) result.suspended++;
        for (const step of result.steps) if (f === step.frame + 8 && on.culling) { step.hidden = on.culling.stats.hidden; step.layouts = on.culling.stats.layouts; }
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
        if (m.length !== n.length || m.length !== a.width * a.height * result.msaa) throw new Error(`frame ${f}: expected ${result.msaa} depth samples per pixel`);
        result.samplesCompared += m.length;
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
          result.counters.push({ ...on.culling?.stats });
        }
      }
      for (const step of result.steps) {
        step.off = times[0].slice(step.frame, step.frame + 2);
        step.on = times[1].slice(step.frame, step.frame + 2);
      }
      result.ms = times;
      result.medianMs = times.map((t) => [...t].sort((x, y) => x - y)[t.length >> 1]);
      const near = new Set(result.steps.flatMap((s) => [s.frame, s.frame + 1]));
      result.meanMs = times.map((t) => {
        const still = t.filter((_, i) => !near.has(i));
        return still.reduce((sum, x) => sum + x, 0) / still.length;
      });
      for (const player of [off, on]) {
        const s = player.engine.stats;
        if (s.lateCompiles !== 0 || s.gpuErrors !== 0) throw new Error(`late compiles ${s.lateCompiles}, GPU errors ${s.gpuErrors}`);
      }
    } finally { off.close(); on.close(); }
  } finally { tap.close(); }
  return result;
}

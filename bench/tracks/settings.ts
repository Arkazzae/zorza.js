// What a run of a track may change from the control settings of player.ts: the sample count, the render scale and
// the upscaler. run.ts refuses before it starts a browser and page.ts reads the same, so that a run never times
// something other than what was asked.

import { ROW_MS } from '../../examples/lifecycle/row-window.ts';
import { MIN_FIXED_SCALE } from '../../src/render/post-dynres.ts';

/** Choose the window before drawing. The short protocol still records at least three whole passes after warmup. */
export function recording(
  given: { readonly short?: string | null; readonly paced?: string | null; readonly loops?: string | null },
  mode: string, backend: string,
) {
  if (given.short == null || given.short === '0') return { short: false, minimumMs: 3000, samples: 240 };
  if (given.short !== '1' || mode !== 'timed' || backend !== 'webgpu' || given.paced !== '1') {
    throw new Error('--short 1 requires --mode timed --backend webgpu --paced 1');
  }
  const loops = Number(given.loops ?? 3);
  if (!Number.isSafeInteger(loops) || loops < 3) throw new Error('--short 1 requires at least three recorded passes');
  return { short: true, minimumMs: ROW_MS, samples: 120 };
}

export interface TimedSettings {
  /** Absent: the tier's own, 4. */
  readonly msaa: 1 | 4 | undefined;
  readonly scale: number;
  readonly upscaler: boolean;
}

/** The settings from the strings of the command line or of the page's URL. Throws on what the engine does not draw. */
export function timedSettings(
  given: { readonly msaa?: string | null; readonly scale?: string | null; readonly upscaler?: string | null },
  mode: string, backend: string,
): TimedSettings {
  const { msaa, scale, upscaler } = given;
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('--backend is webgpu or webgl2');
  if (mode === 'occlusion' && backend !== 'webgpu') throw new Error('--mode occlusion needs WebGPU depth readback');
  if (mode !== 'timed' && mode !== 'replay' && (scale || upscaler || (msaa && mode !== 'occlusion'))) throw new Error('--mode timed and replay take --scale, --upscaler and --msaa, --mode occlusion takes only --msaa');
  if (msaa && msaa !== '1' && msaa !== '4') throw new Error('--msaa is 1 or 4');
  // A number, or a fraction such as 2/3.
  const [top, under = '1', ...rest] = (scale || '1').split('/');
  const value = Number(top) / Number(under);
  if (rest.length || !(value >= MIN_FIXED_SCALE && value <= 1)) throw new Error(`--scale is from ${MIN_FIXED_SCALE} to 1, as 0.5 or 2/3`);
  if (upscaler && upscaler !== '1' && upscaler !== '0') throw new Error('--upscaler is 1 or 0');
  const settings = { msaa: msaa ? Number(msaa) as 1 | 4 : undefined, scale: value, upscaler: upscaler === '1' };
  if (settings.upscaler && backend === 'webgl2') throw new Error('--upscaler 1: there is no upscaler on WebGL 2');
  if (settings.upscaler && settings.msaa !== 1) throw new Error('--upscaler 1 needs --msaa 1: the upscaler does not draw a multisampled pass');
  return settings;
}

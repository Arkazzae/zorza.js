import { requireMatchingBrowser, timingHealthReasons } from '../../tools/bench/browser-gate-health.ts';
import type { LaunchMachine } from '../../tools/bench/machine.ts';
import type { Lane } from './checkpoint.ts';

export const shotSettings = { page: 'pilot070-timing.html', mode: 'plain', width: 448, height: 252, dpr: 1, frames: 1, timeout: 90 };
export const metricNames = ['paint', 'pixels', 'submit', 'minimap', 'capture', 'png', 'firstFrame', 'frameP99'] as const;
export type Metric = typeof metricNames[number];
export type Metrics = Record<Metric, number>;
type Adapter = { vendor?: string; architecture?: string; description?: string; fallback: boolean };
interface Sample {
  lane: Lane;
  backend: string;
  glRenderer: string | null;
  points: [number, number][];
  thumbnailHash: string;
  pngHash: string;
  firstLateCompiles: number;
  lateCompiles: number;
  windows: Record<'draw' | 'pixels' | 'submit' | 'minimap' | 'frame' | 'capture' | 'endPng', number[]>;
  metrics: Metrics;
}
export interface Shot {
  ok: boolean;
  error?: string | null;
  page: string;
  url: string;
  mode: string;
  size: { width: number; height: number };
  dpr: number;
  frames: number;
  machine?: LaunchMachine;
  chrome: { version: string; flags: string[] };
  adapter?: Adapter;
  gpuErrors?: { count: number };
  stats?: { pyre?: Sample };
}

export function browserRejection(raw: Buffer): string | null {
  let shot: Shot;
  try { shot = JSON.parse(raw.toString('utf8')) as Shot; } catch { return null; }
  if (shot?.ok !== false) return null;
  const reason = shot.error ?? '';
  if ((shot.gpuErrors?.count ?? 0) > 0) return reason || 'GPU validation failed';
  return /^(?:page reported __zorza\.error:|page logged errors|\d+ (?:uncaught exception|console error)\(s\))/.test(reason) ? reason : null;
}

export function sampleVerifier(backend: 'webgpu' | 'webgl2', strict: boolean) {
  const matching = requireMatchingBrowser();
  let signature: string | undefined;
  return {
    signature: (): unknown => signature ? JSON.parse(signature) : null,
    inspect(data: Shot, lane: Lane, power: string | null, label: string): Metrics {
      const sample = data.stats?.pyre;
      const url = new URL(data.url);
      const settings = shotSettings;
      if (data.page !== settings.page || url.pathname !== '/' + settings.page || data.mode !== settings.mode ||
        data.size?.width !== settings.width || data.size?.height !== settings.height || data.dpr !== settings.dpr ||
        data.frames !== settings.frames || url.searchParams.toString() !== new URLSearchParams({ backend, lane }).toString() ||
        typeof data.chrome?.version !== 'string' || !data.chrome.version || !Array.isArray(data.chrome.flags) ||
        !data.chrome.flags.every(flag => typeof flag === 'string')) throw new Error(`Invalid browser settings in ${label}`);
      if (strict && timingHealthReasons({ machine: data.machine, power: power ?? data.machine?.limits ?? null }).length) {
        throw new Error(`Saved or current launch is not clean: ${label}`);
      }
      if (!data.ok || data.gpuErrors?.count !== 0 || !sample || sample.lane !== lane || sample.backend !== backend ||
          sample.firstLateCompiles !== 0 || sample.lateCompiles !== 0) throw new Error(`Invalid lane or late compiles in ${label}`);
      const hardware = backend === 'webgpu' ? data.adapter : sample.glRenderer;
      if (!hardware || (typeof hardware !== 'string' && hardware.fallback !== false) || (typeof hardware === 'string' && /swiftshader|llvmpipe|softpipe|software/i.test(hardware))) {
        throw new Error(`Missing hardware adapter for ${label}`);
      }
      matching(data.chrome, hardware);
      if (sample.points.length !== 4 || sample.points[0]?.[0] !== 0 || sample.points[0]?.[1] !== 1937280654 ||
          sample.points[1]?.[0] !== 144 || !sample.points.every(row => row.every(Number.isSafeInteger)) ||
          JSON.stringify(sample.points[1]) !== JSON.stringify(sample.points[2]) ||
          JSON.stringify(sample.points[1]) !== JSON.stringify(sample.points[3]) ||
          ![sample.thumbnailHash, sample.pngHash].every(hash => /^[a-f0-9]{64}$/.test(hash))) throw new Error(`Invalid world replay or capture in ${label}`);
      for (const [key, count] of [['draw', 120], ['pixels', 120], ['submit', 120], ['minimap', 20], ['frame', 120], ['capture', 12], ['endPng', 12]] as const) {
        const values = sample.windows[key];
        if (values.length !== count || !values.every(ms => Number.isFinite(ms) && ms >= 0)) throw new Error(`Invalid ${key} samples in ${label}`);
      }
      if (!metricNames.every(name => Number.isFinite(sample.metrics[name]) && sample.metrics[name] >= 0)) throw new Error(`Invalid timing summary in ${label}`);
      const identity = JSON.stringify([sample.points, sample.thumbnailHash, sample.pngHash]);
      signature ??= identity;
      if (identity !== signature) throw new Error(`State, minimap or PNG mismatch in ${label}`);
      return sample.metrics;
    },
  };
}

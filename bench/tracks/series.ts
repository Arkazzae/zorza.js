// One browser, a fresh page per case. The order can be reversed between rounds, or a subset replayed.
const CASES = ['native', 'flat', 'tree', 'visible', 'scaled', 'scaled-visible', 'upscaled', 'combined', 'repeat'] as const;
export type TrackCase = typeof CASES[number];

/** A 1× MSAA control and its repeat, both CPU visibility controls, then culling and reconstruction independently. */
export function trackSeries(names: string, backend: string): TrackCase[] {
  const cases = (names === 'all' ? [...CASES] : names.split(',')) as TrackCase[];
  if (new Set(cases).size !== cases.length) throw new Error('duplicate track case');
  for (const name of cases) {
    if (!CASES.includes(name)) throw new Error(`unknown track case ${name}, choose from ${CASES.join(', ')}`);
    if (backend !== 'webgpu' && name !== 'native' && name !== 'repeat') throw new Error(`case ${name} needs WebGPU`);
  }
  return cases;
}

/** Set every option explicitly so no previous case or caller can change the input resolution or number of samples. */
export function trackCase(name: TrackCase): Record<string, string> {
  const scaled = name === 'scaled' || name === 'scaled-visible' || name === 'upscaled' || name === 'combined';
  return {
    msaa: '1', scale: scaled ? '2/3' : '1',
    upscaler: name === 'upscaled' || name === 'combined' ? '1' : '0',
    occlusion: name === 'visible' || name === 'scaled-visible' || name === 'combined' ? '1' : '0',
    hierarchy: name === 'flat' || name === 'tree' ? name : 'auto',
  };
}

interface Sample { frame: number; ms: number }

/** The origin of a timer result may be a few frames before its readback. Exclude warm-up and drain draws by origin. */
export function measuredSamples(samples: readonly Sample[], first: number, last: number): Sample[] {
  const seen = new Set<number>();
  const out: Sample[] = [];
  for (const s of samples) {
    if (s.frame < first || s.frame > last || seen.has(s.frame) || !(s.ms > 0) || !Number.isFinite(s.ms) || !Number.isInteger(s.frame)) continue;
    seen.add(s.frame);
    out.push(s);
  }
  return out;
}

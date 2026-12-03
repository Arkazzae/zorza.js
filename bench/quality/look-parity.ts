import { comparePictures, pictureStats, type Difference, type Picture } from './metrics.ts';
import { distanceOf, judge, within, type Distance, type Tolerance, type Verdict } from './verdict.ts';

export const LOOK_PARITY_FRAMES = [60, 180, 420] as const;
export const LOOK_PARITY_TOLERANCE: Tolerance = { mean: 6.17, local: 18.46, sample: [], source: '0.5.0 release plan' };

export type RenderPictures = readonly [candidate: Picture | null, three: Picture | null, babylon: Picture | null];

export interface RenderFrameJudgement {
  verdict: Verdict;
  note: string;
  distances: { three: Distance | null; babylon: Distance | null; references: Distance | null };
}

function measured(first: Picture | null, second: Picture | null): Difference | null {
  return first && second ? comparePictures(first, second) : null;
}

function usable(picture: Picture | null): Picture | null {
  return picture && pictureStats(picture).litFraction >= 0.002 ? picture : null;
}

/** Judge a render frame using the same display-RGB measures as the glTF quality suite. */
export function judgeRenderFrame(zorza: Picture | null, three: Picture | null, babylon: Picture | null): RenderFrameJudgement {
  const actual = usable(zorza), first = usable(three), second = usable(babylon);
  const againstThree = measured(actual, first), againstBabylon = measured(actual, second);
  const betweenReferences = measured(first, second);
  const distances = {
    three: againstThree && distanceOf(againstThree),
    babylon: againstBabylon && distanceOf(againstBabylon),
    references: betweenReferences && distanceOf(betweenReferences),
  };
  if (distances.references && !within(distances.references, LOOK_PARITY_TOLERANCE)) {
    return { verdict: 'reference disagreement', note: 'three.js and Babylon.js exceed the shared tolerance', distances };
  }
  const result = judge({
    packed: true, zorza: actual !== null,
    against: { three: againstThree && [againstThree], babylon: againstBabylon && [againstBabylon] },
    references: betweenReferences && [betweenReferences],
    extensions: [], handles: { three: null, babylon: null },
  }, LOOK_PARITY_TOLERANCE);
  return { verdict: result.overall, note: result.note, distances };
}

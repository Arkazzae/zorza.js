import { comparePictures, isLocalTile, pictureStats, tileCorner, tileScore, type Difference, type Picture, type TileSums } from './metrics.ts';
import { distanceOf, judge, within, type Distance, type Tolerance, type Verdict } from './verdict.ts';

export const LOOK_PARITY_FRAMES = [60, 180, 420] as const;
export const LOOK_PARITY_TOLERANCE: Tolerance = { mean: 6.17, local: 18.46, sample: [], source: '0.5.0 release plan' };

export type RenderPictures = readonly [candidate: Picture | null, three: Picture | null, babylon: Picture | null];

/** A measure of the look comparison: the two display-RGB distances, and the shadow mask's agreement (shadows.ts). */
export type SpreadMeasure = 'mask' | 'mean' | 'local';

/** What the reports print beside an `agrees` that was judged by the references' spread (verdictLabel). */
export const SPREAD_LABEL = "within the references' spread";

export interface RenderFrameJudgement {
  verdict: Verdict;
  note: string;
  distances: { three: Distance | null; babylon: Distance | null; references: Distance | null };
  /**
   * Set when three.js and Babylon.js missed a limit against each other and the frame was judged by their spread
   * (judgeLookFrame, judgeShadowFrame; bench/render.md, Look parity): the measures they missed. An `agrees` that
   * carries it is not a plain pass, and the reports print it with SPREAD_LABEL.
   */
  spread?: SpreadMeasure[];
}

/** How a report prints a judgement's verdict: one that went through the references' spread never reads as a plain one. */
export function verdictLabel(j: Pick<RenderFrameJudgement, 'verdict' | 'spread'>): string {
  if (!j.spread) return j.verdict;
  const measures = j.spread.join(', ');
  return j.verdict === 'agrees' ? `agrees, ${SPREAD_LABEL} (${measures})` : `${j.verdict}, judged by the references' spread (${measures})`;
}

function measured(first: Picture | null, second: Picture | null): Difference | null {
  return first && second ? comparePictures(first, second) : null;
}

function usable(picture: Picture | null): Picture | null {
  return picture && pictureStats(picture).litFraction >= 0.002 ? picture : null;
}

interface Measured {
  zorza: boolean;
  three: Difference | null;
  babylon: Difference | null;
  references: Difference | null;
  distances: RenderFrameJudgement['distances'];
}

function measureFrame(zorza: Picture | null, three: Picture | null, babylon: Picture | null): Measured {
  const actual = usable(zorza), first = usable(three), second = usable(babylon);
  const againstThree = measured(actual, first), againstBabylon = measured(actual, second);
  const betweenReferences = measured(first, second);
  return {
    zorza: actual !== null, three: againstThree, babylon: againstBabylon, references: betweenReferences,
    distances: {
      three: againstThree && distanceOf(againstThree),
      babylon: againstBabylon && distanceOf(againstBabylon),
      references: betweenReferences && distanceOf(betweenReferences),
    },
  };
}

function judgeMeasured(m: Measured): RenderFrameJudgement {
  const { distances } = m;
  if (distances.references && !within(distances.references, LOOK_PARITY_TOLERANCE)) {
    return { verdict: 'reference disagreement', note: 'three.js and Babylon.js exceed the shared tolerance', distances };
  }
  const result = judge({
    packed: true, zorza: m.zorza,
    against: { three: m.three && [m.three], babylon: m.babylon && [m.babylon] },
    references: m.references && [m.references],
    extensions: [], handles: { three: null, babylon: null },
  }, LOOK_PARITY_TOLERANCE);
  return { verdict: result.overall, note: result.note, distances };
}

/**
 * Judge a render frame using the same display-RGB measures as the glTF quality suite. References that miss a limit
 * against each other leave the frame unjudged: this is the judge of the controls (shadows off, effects off, hook
 * off), which must pass without the spread rule.
 */
export function judgeRenderFrame(zorza: Picture | null, three: Picture | null, babylon: Picture | null): RenderFrameJudgement {
  return judgeMeasured(measureFrame(zorza, three, babylon));
}

const everyTile = (): boolean => true;
const d2 = (v: number): string => v.toFixed(2);

/** One side of a spread check: a comparison's two distances, the tiles they were read from and which of them count. */
export interface SpreadColors {
  distance: Distance;
  tiles: TileSums;
  /** The tiles the distances were read from (all of them when left out). */
  judged?: (tile: number) => boolean;
}

/**
 * The tile on which Zorza's difference to a reference is furthest above what it may be: the local limit, or the
 * references' own difference on that tile where they compared it and it is larger. `excess` above 0 is a miss.
 * Null when no tile of the local measure is judged.
 */
export function worstTileAgainstSpread(zorza: SpreadColors, references: SpreadColors, limit: number): { excess: number; at: [number, number]; zorza: number; bound: number } | null {
  const z = zorza.tiles, r = references.tiles;
  if (z.columns !== r.columns || z.rows !== r.rows) throw new Error('worstTileAgainstSpread: the comparisons are on different tile grids');
  const judged = zorza.judged ?? everyTile, compared = references.judged ?? everyTile;
  let worst: { excess: number; at: [number, number]; zorza: number; bound: number } | null = null;
  for (let i = 0; i < z.columns * z.rows; i++) {
    if (!isLocalTile(z, i) || !judged(i)) continue;
    const bound = compared(i) ? Math.max(limit, tileScore(r, i)) : limit;
    const score = tileScore(z, i);
    if (worst === null || score - bound > worst.excess) worst = { excess: score - bound, at: tileCorner(z, i), zorza: score, bound };
  }
  return worst;
}

/**
 * Zorza's colours against one reference, by the references' spread. Each measure may be as large as its limit, or as
 * the references' own difference where that is larger: the mean over the picture, and the local measure tile by
 * tile, so a dispute on one tile does not loosen the limit on the others. A candidate that lies between the two
 * references pixel by pixel passes both. Returns what missed, in words; empty when nothing did.
 */
export function colorsOutsideSpread(name: string, zorza: SpreadColors, references: SpreadColors, tolerance: Tolerance): string[] {
  const misses: string[] = [];
  const apart = references.distance.mean > tolerance.mean;
  if (zorza.distance.mean > Math.max(tolerance.mean, references.distance.mean)) {
    misses.push(`the mean against ${name} is ${d2(zorza.distance.mean)}, above ${apart ? `the references' ${d2(references.distance.mean)}` : `the limit ${d2(tolerance.mean)}`}`);
  }
  const worst = worstTileAgainstSpread(zorza, references, tolerance.local);
  if (worst !== null && worst.excess > 0) {
    misses.push(`the tile at (${worst.at.join(', ')}) against ${name} is ${d2(worst.zorza)}, above ` +
      (worst.bound > tolerance.local ? `the references' ${d2(worst.bound)} there` : `the limit ${d2(tolerance.local)}, where the references agree`));
  }
  return misses;
}

/** The three differences of a frame in words, for a note (the candidate is Zorza, or a `--look-engine` row). */
export function spreadNumbers(d: { three: Distance; babylon: Distance; references: Distance }): string {
  return `three.js and Babylon.js differ by mean ${d2(d.references.mean)}, local ${d2(d.references.local)}; ` +
    `the candidate differs from three.js by mean ${d2(d.three.mean)}, local ${d2(d.three.local)} and from Babylon.js by mean ${d2(d.babylon.mean)}, local ${d2(d.babylon.local)}`;
}

/**
 * The look-parity verdict of a frame (bench/render.md, Look parity): judgeRenderFrame's while the references agree.
 * Where they miss a limit against each other the frame is judged by their spread: Zorza passes when it is no further
 * from either reference than they are from each other on what they miss, and within the fixed limits on the rest
 * (colorsOutsideSpread). Such a pass carries `spread` and is labelled in the reports; a miss is `differs`.
 */
export function judgeLookFrame(zorza: Picture | null, three: Picture | null, babylon: Picture | null): RenderFrameJudgement {
  const m = measureFrame(zorza, three, babylon);
  const { distances } = m;
  const t = LOOK_PARITY_TOLERANCE;
  if (!m.references || !distances.references || within(distances.references, t)) return judgeMeasured(m);
  if (!m.three || !m.babylon || !distances.three || !distances.babylon) return { verdict: 'no picture', note: 'Zorza gave no picture', distances };
  const spread: SpreadMeasure[] = [];
  if (distances.references.mean > t.mean) spread.push('mean');
  if (distances.references.local > t.local) spread.push('local');
  const references: SpreadColors = { distance: distances.references, tiles: m.references.tiles };
  const misses = [
    ...colorsOutsideSpread('three.js', { distance: distances.three, tiles: m.three.tiles }, references, t),
    ...colorsOutsideSpread('Babylon.js', { distance: distances.babylon, tiles: m.babylon.tiles }, references, t),
  ];
  const numbers = spreadNumbers({ three: distances.three, babylon: distances.babylon, references: distances.references });
  return misses.length === 0
    ? { verdict: 'agrees', note: `${SPREAD_LABEL} (${spread.join(', ')}): ${numbers}`, distances, spread }
    : { verdict: 'differs', note: `outside the references' spread (${spread.join(', ')}): ${misses.join('; ')}; ${numbers}`, distances, spread };
}

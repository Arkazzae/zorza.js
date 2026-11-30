// From measured differences to a verdict per model. Two references on purpose:
// where they agree with each other and Zorza is further from them than they are
// from each other, the difference is Zorza's; where they disagree with each
// other, that part of the picture cannot judge, and a model on which they
// disagree everywhere, or on average, cannot judge at all. Pure and tested
// (test/bench/quality-verdict.test.ts).
//
// The rule (bench/README.md, Where the references disagree; ARCHITECTURE owner
// decisions 18 and 19) works on tiles: a tile of the local measure on which the
// references differ by more than the local limit is disputed, disputed tiles
// that touch form a group, Zorza is judged against both references outside the
// groups and against one reference on each group. judgeWhole is the rule the
// suite had before, on the whole picture; on a model with no disputed tile the
// two give the same verdict, note and numbers.

import { isLocalTile, regionDistance, tileCorner, tileScore, type Difference } from './metrics.ts';

export type Verdict =
  | 'agrees'
  | 'differs'
  /** tools/pack.ts refused the file: there is no pack to draw. */
  | 'not packed'
  /** The two references differ from each other beyond what the tile rule can set aside (judge). */
  | 'reference disagreement'
  /** One of the launches gave no valid picture (page error, lost device, blank or unstable frame). */
  | 'no picture'
  /** No tolerance to judge by: too few calibration models in the run and none taken from an earlier one. */
  | 'not judged';

/** The two measures a verdict is read from: the mean over covered pixels and the worst tile (metrics.ts). */
export interface Distance {
  mean: number;
  local: number;
}

export const distanceOf = (d: Pick<Difference, 'coveredMad' | 'worstTile'>): Distance => ({ mean: d.coveredMad, local: d.worstTile });

export interface Tolerance {
  mean: number;
  local: number;
  /** The reference-against-reference distances the limits were read from. */
  sample: { model: string; mean: number; local: number }[];
  /** 'this run', or the name of the run whose tolerance was reused. */
  source: string;
}

/** Fewer calibration models than this is no floor: one easy model would set a limit nothing else meets. */
export const MIN_SAMPLE = 5;

/**
 * The noise floor is what the two references show between themselves on the calibration models:
 * both draw those correctly, so that much difference is what two correct renderers have (different
 * BRDF terms, mip generation, MSAA resolve). The limit of each measure is the largest value in that
 * sample, with nothing added: a difference up to there cannot be told from the references' own, and
 * one above it is larger than any the two showed on a model both got right.
 */
export function deriveTolerance(sample: readonly { model: string; mean: number; local: number }[], source = 'this run'): Tolerance | null {
  if (sample.length < MIN_SAMPLE) return null;
  return {
    mean: Math.max(...sample.map((s) => s.mean)),
    local: Math.max(...sample.map((s) => s.local)),
    sample: sample.map((s) => ({ ...s })),
    source,
  };
}

export const within = (d: Distance, t: Tolerance): boolean => d.mean <= t.mean && d.local <= t.local;

/** A group of disputed tiles and how it was judged. */
export interface TileGroup {
  /** Its tiles (metrics.ts numbering, row by row), ascending. */
  tiles: number[];
  /** Top-left pixel of its first tile. */
  first: [number, number];
  /** The references against each other over the group: the smallest over the pairs of their pictures. */
  references: Distance;
  /** Zorza against each reference over the group: the largest over that reference's pictures. */
  zorza: Record<string, Distance>;
  /** The reference the group was judged against; null when it was not judged (no candidate, or every covered tile disputed). */
  taken: string | null;
  /** Its covered pixels as a share of all covered pixels, in the references' comparison (their first pictures). */
  share: number;
}

export interface Judgement {
  overall: Verdict;
  perReference: Record<string, Verdict>;
  /** What stands behind a verdict that is not a measurement, or what a reader must know to take it rightly. */
  note: string;
  /**
   * An `agrees` on a file the packer or the reader warned about. Where a warning says a feature was
   * ignored, the picture did not show the omission beyond the tolerance, which is not the same as
   * the feature working: a wheel that should have turned looks much like one that did not.
   */
  qualified?: boolean;
  /** The groups of disputed tiles, when the rule got as far as looking for them (empty when no tile is disputed). */
  groups?: TileGroup[];
  /** Per reference, what Zorza was judged by: the tiles outside the groups and the groups that reference took. */
  judged?: Record<string, Distance>;
  /** An `agrees` that went through a group (marked GROUP_MARK). */
  throughGroups?: boolean;
}

const d2 = (v: number): string => v.toFixed(2);
const pct = (v: number): string => `${(v * 100).toFixed(1)} %`;

/** The judgement every reference shares when the verdict is not a measurement. */
function sameFor(ids: readonly string[], v: Verdict, note: string): Judgement {
  return { overall: v, perReference: Object.fromEntries(ids.map((id) => [id, v])), note };
}

const leftOutNote = (n: number): string =>
  `within the tolerance; the packer or the reader gave ${n} warning(s) about this file, and whatever they changed or left out does not show in this picture beyond the tolerance`;

export interface WholeInput {
  /** tools/pack.ts wrote a pack. */
  packed: boolean;
  /** Zorza's launch gave a valid picture. */
  zorza: boolean;
  /** Zorza against each reference; null where that reference (or Zorza) has no picture. */
  against: Record<string, Distance | null>;
  /** The references against each other; null unless every reference has a picture. */
  references: Distance | null;
  /** How many warnings the packer and the pack reader gave about the file: things they changed or left out. */
  leftOut?: number;
}

/**
 * The rule before the disputed tiles, on the whole picture: references further apart than the
 * tolerance, on either measure, leave the model unjudged. The suite reports it beside judge's
 * verdict for every model, so that what the tile rule changed is in the report.
 */
export function judgeWhole(input: WholeInput, tolerance: Tolerance | null): Judgement {
  const ids = Object.keys(input.against);
  if (!input.packed) return sameFor(ids, 'not packed', 'the packer rejected the file');
  if (!input.zorza) return sameFor(ids, 'no picture', 'Zorza gave no picture');
  if (!tolerance) return sameFor(ids, 'not judged', `fewer than ${MIN_SAMPLE} calibration models in this run and no tolerance from an earlier one`);
  const pair = (id: string): Verdict => {
    const d = input.against[id];
    return d === null ? 'no picture' : within(d, tolerance) ? 'agrees' : 'differs';
  };
  if (input.references === null) {
    // One reference alone cannot say whose a difference is, so the model is not judged as a whole;
    // the pair that does exist is still reported for what it is.
    const missing = ids.filter((id) => input.against[id] === null);
    return { overall: 'no picture', perReference: Object.fromEntries(ids.map((id) => [id, pair(id)])), note: `${missing.join(' and ')} gave no picture` };
  }
  if (!within(input.references, tolerance)) {
    // The verdict stays with the rule; the numbers say how far Zorza is from references that are this far apart.
    const zorza = ids.map((id) => input.against[id]).filter((d): d is Distance => d !== null);
    return sameFor(ids, 'reference disagreement', apartNote(input.references, zorza));
  }
  const perReference = Object.fromEntries(ids.map((id) => [id, pair(id)]));
  if (!ids.every((id) => perReference[id] === 'agrees')) return { overall: 'differs', perReference, note: '' };
  const leftOut = input.leftOut ?? 0;
  if (leftOut === 0) return { overall: 'agrees', perReference, note: '' };
  return { overall: 'agrees', perReference, qualified: true, note: leftOutNote(leftOut) };
}

const apartNote = (references: Distance, zorza: readonly Distance[]): string =>
  `the references differ from each other by mean ${d2(references.mean)}, local ${d2(references.local)}, more than the tolerance; ` +
  `Zorza differs from them by mean ${zorza.map((d) => d2(d.mean)).join(' and ')}, local ${zorza.map((d) => d2(d.local)).join(' and ')}`;

/** What judge needs of a comparison: the two whole-picture measures and the tiles they came from. */
export type Measured = Pick<Difference, 'coveredMad' | 'worstTile' | 'tiles'>;

/**
 * The tiles on which the references differ by more than the local limit: the local measure's tiles
 * (metrics.ts isLocalTile) whose score exceeds it in every pairing of the references' pictures.
 * One pair when each reference has one picture; with an unsteady reference's several pictures a
 * tile is disputed only when it is disputed in every pairing (ARCHITECTURE owner decision 19).
 */
export function disputedTiles(pairs: readonly Measured[], limit: number): number[] {
  if (pairs.length === 0) return [];
  const t = pairs[0].tiles;
  for (const p of pairs) if (p.tiles.columns !== t.columns || p.tiles.rows !== t.rows) throw new Error('disputedTiles: the pairs are on different tile grids');
  const out: number[] = [];
  for (let i = 0; i < t.columns * t.rows; i++) {
    if (isLocalTile(t, i) && pairs.every((p) => tileScore(p.tiles, i) > limit)) out.push(i);
  }
  return out;
}

/**
 * Tiles that touch, corners included (8-connected), as groups on a grid `columns` tiles wide: each
 * group's tiles ascending, the groups in the order of their first tile. The last tile of a row
 * does not touch the first of the next.
 */
export function tileGroups(tiles: readonly number[], columns: number): number[][] {
  const set = new Set(tiles), seen = new Set<number>();
  const groups: number[][] = [];
  for (const start of [...set].sort((a, b) => a - b)) {
    if (seen.has(start)) continue;
    seen.add(start);
    const group: number[] = [], stack = [start];
    while (stack.length) {
      const i = stack.pop() as number;
      group.push(i);
      const x = i % columns, y = Math.floor(i / columns);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if ((dx === 0 && dy === 0) || nx < 0 || nx >= columns || ny < 0) continue;
        const j = ny * columns + nx;
        if (set.has(j) && !seen.has(j)) { seen.add(j); stack.push(j); }
      }
    }
    groups.push(group.sort((a, b) => a - b));
  }
  return groups;
}

export interface JudgeInput {
  /** tools/pack.ts wrote a pack. */
  packed: boolean;
  /** Zorza's launch gave a valid picture. */
  zorza: boolean;
  /**
   * Zorza against each reference, one comparison per picture of that reference (several for an
   * engine marked unsteady in models.ts); null where that reference has no picture.
   */
  against: Record<string, readonly Measured[] | null>;
  /** The references against each other, one comparison per pair of their pictures; null unless every reference has a picture. */
  references: readonly Measured[] | null;
  /** The extensions of the file's extensionsUsed that can change the picture (models.ts NEUTRAL_EXTENSIONS left out). */
  extensions: readonly string[];
  /** Per reference, the glTF extensions its loader registered, as its adapter reported them; null when it reported none. */
  handles: Record<string, readonly string[] | null>;
  /** How many warnings the packer and the pack reader gave about the file: things they changed or left out. */
  leftOut?: number;
}

/** Zorza's distance to a reference over a set of tiles: the largest over that reference's pictures. */
function farthest(list: readonly Measured[], inRegion: (tile: number) => boolean): Distance {
  let mean = 0, local = 0;
  for (const d of list) {
    const r = regionDistance(d, inRegion);
    mean = Math.max(mean, r.mean);
    local = Math.max(local, r.local);
  }
  return { mean, local };
}

/** The references' distance to each other over a set of tiles: the smallest over the pairs of their pictures. */
function nearest(list: readonly Measured[], inRegion: (tile: number) => boolean): Distance {
  let mean = Infinity, local = Infinity;
  for (const d of list) {
    const r = regionDistance(d, inRegion);
    mean = Math.min(mean, r.mean);
    local = Math.min(local, r.local);
  }
  return { mean, local };
}

/**
 * The verdict of the tile rule (bench/README.md, Where the references disagree), in its order:
 *  1. the references' mean over the whole picture above the mean limit: reference disagreement;
 *  2. disputed tiles (disputedTiles) and their groups (tileGroups), from the references' pictures alone;
 *  3. every covered tile disputed: reference disagreement;
 *  4. outside the disputed tiles Zorza is judged against both references;
 *  5. each group against one reference: of those whose loader handles every extension in
 *     `extensions` (none: reference disagreement), the one Zorza is nearer to over the group's
 *     covered pixels; on a tie in that mean the one Zorza is further from by the local, and on a
 *     tie in both the first in `against`'s order. Its pixels and tiles count in that reference's
 *     mean and local only;
 *  6. per reference, agrees when what it judged is within the tolerance; the model agrees when
 *     every reference does, and an agreement that went through a group is marked.
 * Where a reference has several pictures (unsteady), every choice they leave open is made against
 * Zorza: its distance to that reference is the largest over the pictures, the references' distance
 * to each other the smallest over the pairs (disputedTiles).
 */
export function judge(input: JudgeInput, tolerance: Tolerance | null): Judgement {
  const ids = Object.keys(input.against);
  if (!input.packed) return sameFor(ids, 'not packed', 'the packer rejected the file');
  if (!input.zorza) return sameFor(ids, 'no picture', 'Zorza gave no picture');
  if (!tolerance) return sameFor(ids, 'not judged', `fewer than ${MIN_SAMPLE} calibration models in this run and no tolerance from an earlier one`);
  const all = (): boolean => true;
  const pair = (id: string, d: Distance | null): Verdict => (d === null ? 'no picture' : within(d, tolerance) ? 'agrees' : 'differs');
  const whole: Record<string, Distance | null> = Object.fromEntries(ids.map((id) => {
    const list = input.against[id];
    return [id, list && list.length ? farthest(list, all) : null];
  }));
  if (input.references === null || input.references.length === 0 || ids.some((id) => whole[id] === null)) {
    // One reference alone cannot say whose a difference is, so the model is not judged as a whole;
    // the pair that does exist is still reported for what it is.
    const missing = ids.filter((id) => whole[id] === null);
    return { overall: 'no picture', perReference: Object.fromEntries(ids.map((id) => [id, pair(id, whole[id])])), note: `${missing.join(' and ')} gave no picture` };
  }
  const pairs = input.references;
  const zorzaWhole = ids.map((id) => whole[id] as Distance);

  // 1. The references against each other over the whole picture.
  const apart = nearest(pairs, all);
  if (apart.mean > tolerance.mean) return sameFor(ids, 'reference disagreement', apartNote(apart, zorzaWhole));

  // 2. Disputed tiles and their groups.
  const tiles = pairs[0].tiles;
  const disputed = disputedTiles(pairs, tolerance.local);
  const isDisputed = new Set(disputed);
  const groupTiles = tileGroups(disputed, tiles.columns);
  const totalCovered = regionDistance(pairs[0], all).covered;
  const groups: TileGroup[] = groupTiles.map((g) => {
    const inGroup = new Set(g), inRegion = (i: number): boolean => inGroup.has(i);
    return {
      tiles: g, first: tileCorner(tiles, g[0]),
      references: nearest(pairs, inRegion),
      zorza: Object.fromEntries(ids.map((id) => [id, farthest(input.against[id] as Measured[], inRegion)])),
      taken: null,
      share: totalCovered ? regionDistance(pairs[0], inRegion).covered / totalCovered : 0,
    };
  });

  // 3. Every covered tile disputed: nothing in the picture shows that the engines drew the same scene.
  if (groups.length > 0) {
    const coveredTiles: number[] = [];
    for (let i = 0; i < tiles.columns * tiles.rows; i++) {
      if (isLocalTile(tiles, i) && pairs.some((p) => p.tiles.covered[i] > 0)) coveredTiles.push(i);
    }
    if (coveredTiles.every((i) => isDisputed.has(i))) {
      return {
        ...sameFor(ids, 'reference disagreement',
          `every one of the ${coveredTiles.length} covered tile(s) is disputed (the references differ by more than local ${d2(tolerance.local)} on each), so nothing in the picture shows that the engines drew the same scene; ` +
          `the references differ from each other by mean ${d2(apart.mean)}, local ${d2(apart.local)}`),
        groups,
      };
    }
  }

  // 5 (its gate first). The references that can judge a group: their loader handles every extension of the file that can change the picture.
  const lacks = Object.fromEntries(ids.map((id) => {
    const h = input.handles[id];
    return [id, h === null || h === undefined ? null : input.extensions.filter((e) => !h.includes(e))];
  }));
  const candidates = ids.filter((id) => lacks[id] !== null && (lacks[id] as string[]).length === 0);
  if (groups.length > 0 && candidates.length === 0) {
    const why = ids.map((id) => (lacks[id] === null ? `${id} reported no extension list` : `${id} lacks ${(lacks[id] as string[]).join(', ')}`)).join('; ');
    return {
      ...sameFor(ids, 'reference disagreement',
        `${groups.length} group(s) of disputed tiles (${groups.map((g) => `${g.tiles.length} from (${g.first.join(', ')})`).join('; ')}) and no reference whose loader handles every extension of the file that can change the picture (${input.extensions.join(', ')}): ${why}`),
      groups,
    };
  }
  for (const g of groups) {
    // The nearer by the mean; a tie is broken against Zorza (the larger local), then by the references' order.
    const ranked = [...candidates].sort((a, b) => g.zorza[a].mean - g.zorza[b].mean || g.zorza[b].local - g.zorza[a].local || ids.indexOf(a) - ids.indexOf(b));
    g.taken = ranked[0];
  }

  // 4 and 5. Per reference: the tiles outside the groups and the groups it took.
  const takenBy = new Map<number, string>();
  for (const g of groups) for (const i of g.tiles) takenBy.set(i, g.taken as string);
  const judged: Record<string, Distance> = Object.fromEntries(ids.map((id) => [id,
    farthest(input.against[id] as Measured[], (i) => !isDisputed.has(i) || takenBy.get(i) === id)]));

  // 6. The verdict.
  const perReference = Object.fromEntries(ids.map((id) => [id, pair(id, judged[id])]));
  const agrees = ids.every((id) => perReference[id] === 'agrees');
  const leftOut = input.leftOut ?? 0;
  const parts: string[] = [];
  if (groups.length > 0) {
    parts.push(
      `judged outside ${disputed.length} disputed tile(s) in ${groups.length} group(s), ${pct(groups.reduce((s, g) => s + g.share, 0))} of the covered pixels: ` +
      ids.map((id) => `against ${id} mean ${d2(judged[id].mean)}, local ${d2(judged[id].local)}`).join('; ') + '; ' +
      groups.map((g, k) => `group ${k + 1}: ${g.tiles.length} tile(s) from (${g.first.join(', ')}), taken by ${g.taken} (Zorza's local there ${d2(g.zorza[g.taken as string].local)}, the references' ${d2(g.references.local)})`).join('; '));
  }
  if (agrees && leftOut > 0) parts.push(leftOutNote(leftOut));
  const j: Judgement = { overall: agrees ? 'agrees' : 'differs', perReference, note: parts.join('; '), groups, judged };
  if (agrees && leftOut > 0) j.qualified = true;
  if (agrees && groups.length > 0) j.throughGroups = true;
  return j;
}

export const VERDICTS: readonly Verdict[] = ['agrees', 'differs', 'not packed', 'reference disagreement', 'no picture', 'not judged'];

export interface FeatureSummary {
  feature: string;
  models: number;
  counts: Record<Verdict, number>;
  /** Models by verdict, in list order. */
  names: Record<Verdict, string[]>;
}

/** Appended to the name of a model whose `agrees` is qualified (Judgement.qualified). */
export const QUALIFIED_MARK = '*';
/** Appended to the name of a model whose `agrees` went through a group of disputed tiles (Judgement.throughGroups). */
export const GROUP_MARK = '†';

/** One row per feature, in the order features first appear. */
export function summarise(models: readonly { name: string; feature: string; overall: Verdict; qualified?: boolean; throughGroups?: boolean }[]): FeatureSummary[] {
  const rows = new Map<string, FeatureSummary>();
  for (const m of models) {
    let row = rows.get(m.feature);
    if (!row) {
      row = {
        feature: m.feature, models: 0,
        counts: Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>,
        names: Object.fromEntries(VERDICTS.map((v) => [v, [] as string[]])) as Record<Verdict, string[]>,
      };
      rows.set(m.feature, row);
    }
    row.models++;
    row.counts[m.overall]++;
    row.names[m.overall].push(m.name + (m.qualified ? QUALIFIED_MARK : '') + (m.throughGroups ? GROUP_MARK : ''));
  }
  return [...rows.values()];
}

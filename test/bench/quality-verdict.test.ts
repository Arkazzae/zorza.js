// The quality suite's tolerance and verdicts (bench/quality/verdict.ts): the rule before the
// disputed tiles (judgeWhole) and the tile rule (judge), on pictures whose
// differences are known by construction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_MARK, MIN_SAMPLE, VERDICTS, deriveTolerance, disputedTiles, distanceOf, judge, judgeWhole, summarise, tileGroups, within,
  type Distance, type JudgeInput, type Judgement, type Tolerance, type WholeInput,
} from '../../bench/quality/verdict.ts';
import { TILE, comparePictures, type Picture } from '../../bench/quality/metrics.ts';

const SAMPLE = [
  { model: 'a', mean: 1.0, local: 12 },
  { model: 'b', mean: 6.2, local: 9 },
  { model: 'c', mean: 0.4, local: 18.5 },
  { model: 'd', mean: 2.0, local: 3 },
  { model: 'e', mean: 3.1, local: 7 },
];
const TOL = deriveTolerance(SAMPLE) as Tolerance;
const near: Distance = { mean: 2, local: 10 }, far: Distance = { mean: 2, local: 60 };
const REFS = ['three-webgpu', 'babylon-webgpu'];
const against = (three: Distance | null, babylon: Distance | null): Record<string, Distance | null> => ({ [REFS[0]]: three, [REFS[1]]: babylon });

test('the tolerance is the largest reference difference of the sample, measure by measure, with nothing added', () => {
  assert.equal(TOL.mean, 6.2);
  assert.equal(TOL.local, 18.5);
  assert.equal(TOL.source, 'this run');
  assert.deepEqual(TOL.sample, SAMPLE);
  // The two limits come from different models: neither model alone would pass under the other's values.
  assert.ok(within({ mean: 6.2, local: 18.5 }, TOL), 'a difference equal to both limits is within them');
  assert.ok(!within({ mean: 6.21, local: 1 }, TOL));
  assert.ok(!within({ mean: 0, local: 18.51 }, TOL));
  assert.equal(deriveTolerance(SAMPLE, 'earlier')?.source, 'earlier');
});

test('too few calibration models give no tolerance', () => {
  assert.equal(MIN_SAMPLE, 5);
  assert.equal(deriveTolerance(SAMPLE.slice(0, MIN_SAMPLE - 1)), null);
  assert.equal(deriveTolerance([]), null);
});

test('distanceOf reads the covered mean and the worst tile of a comparison', () => {
  const a = { width: 32, height: 32, rgb: new Uint8Array(32 * 32 * 3).fill(100) };
  const b = { width: 32, height: 32, rgb: new Uint8Array(32 * 32 * 3).fill(104) };
  assert.deepEqual(distanceOf(comparePictures(a, b)), { mean: 4, local: 4 });
});

test('agrees: the references agree with each other and Zorza is within the tolerance of both', () => {
  const j = judgeWhole({ packed: true, zorza: true, against: against(near, near), references: near }, TOL);
  assert.deepEqual(j, { overall: 'agrees', perReference: { 'three-webgpu': 'agrees', 'babylon-webgpu': 'agrees' }, note: '' });
});

test('differs: the references agree with each other and Zorza is outside the tolerance of at least one', () => {
  assert.deepEqual(judgeWhole({ packed: true, zorza: true, against: against(far, far), references: near }, TOL).overall, 'differs');
  const one = judgeWhole({ packed: true, zorza: true, against: against(near, far), references: near }, TOL);
  assert.equal(one.overall, 'differs');
  assert.deepEqual(one.perReference, { 'three-webgpu': 'agrees', 'babylon-webgpu': 'differs' });
});

test('reference disagreement: the model cannot judge, however near Zorza is to one of them', () => {
  const j = judgeWhole({ packed: true, zorza: true, against: against({ mean: 0, local: 0 }, far), references: far }, TOL);
  assert.equal(j.overall, 'reference disagreement');
  assert.deepEqual(j.perReference, { 'three-webgpu': 'reference disagreement', 'babylon-webgpu': 'reference disagreement' });
  // The note carries the numbers: how far apart the references are, and how far Zorza is from each.
  assert.equal(j.note, 'the references differ from each other by mean 2.00, local 60.00, more than the tolerance; Zorza differs from them by mean 0.00 and 2.00, local 0.00 and 60.00');
});

test('an agrees reached past warnings is marked: the picture not showing an omission is not the feature working', () => {
  const plain = judgeWhole({ packed: true, zorza: true, against: against(near, near), references: near, leftOut: 0 }, TOL);
  assert.equal(plain.qualified, undefined);
  const j = judgeWhole({ packed: true, zorza: true, against: against(near, near), references: near, leftOut: 3 }, TOL);
  assert.equal(j.overall, 'agrees');
  assert.equal(j.qualified, true);
  assert.match(j.note, /the packer or the reader gave 3 warning\(s\) about this file/);
  // Warnings change nothing about a model that differs: its verdict already says so.
  const differs = judgeWhole({ packed: true, zorza: true, against: against(far, near), references: near, leftOut: 3 }, TOL);
  assert.deepEqual([differs.overall, differs.qualified, differs.note], ['differs', undefined, '']);
});

test('not packed and no picture are never judged from numbers', () => {
  // Stale or impossible distances must not leak into the verdict.
  const rejected = judgeWhole({ packed: false, zorza: false, against: against(near, near), references: near }, TOL);
  assert.equal(rejected.overall, 'not packed');
  assert.deepEqual(Object.values(rejected.perReference), ['not packed', 'not packed']);
  const blank = judgeWhole({ packed: true, zorza: false, against: against(null, null), references: near }, TOL);
  assert.equal(blank.overall, 'no picture');
  assert.match(blank.note, /Zorza gave no picture/);
});

test('a reference without a picture leaves the model unjudged; the pair that exists is still reported', () => {
  const j = judgeWhole({ packed: true, zorza: true, against: against(near, null), references: null }, TOL);
  assert.equal(j.overall, 'no picture');
  assert.deepEqual(j.perReference, { 'three-webgpu': 'agrees', 'babylon-webgpu': 'no picture' });
  assert.match(j.note, /babylon-webgpu gave no picture/);
  const both = judgeWhole({ packed: true, zorza: true, against: against(null, null), references: null }, TOL);
  assert.match(both.note, /three-webgpu and babylon-webgpu gave no picture/);
});

test('without a tolerance nothing is judged', () => {
  const j = judgeWhole({ packed: true, zorza: true, against: against(near, near), references: near }, null);
  assert.equal(j.overall, 'not judged');
  // The packer's answer does not need a tolerance.
  assert.equal(judgeWhole({ packed: false, zorza: false, against: against(null, null), references: null }, null).overall, 'not packed');
});

test('summarise groups by feature in list order and counts every verdict', () => {
  const rows = summarise([
    { name: 'A', feature: 'skinning', overall: 'agrees' },
    { name: 'B', feature: 'unlit', overall: 'differs' },
    { name: 'C', feature: 'skinning', overall: 'differs' },
    { name: 'D', feature: 'skinning', overall: 'agrees', qualified: true },
    { name: 'E', feature: 'volume', overall: 'reference disagreement' },
  ]);
  assert.deepEqual(rows.map((r) => [r.feature, r.models]), [['skinning', 3], ['unlit', 1], ['volume', 1]]);
  assert.equal(rows[0].counts.agrees, 2);
  assert.equal(rows[0].counts.differs, 1);
  assert.deepEqual(rows[0].names.agrees, ['A', 'D*']);
  assert.deepEqual(rows[2].names['reference disagreement'], ['E']);
  for (const r of rows) assert.equal(VERDICTS.reduce((n, v) => n + r.counts[v], 0), r.models);
});

// ---------------------------------------------------------------------------
// The tile rule (judge). Pictures of 4 × 3 tiles, every tile one colour; grey
// 100 is lit, so every pixel is covered unless a test says otherwise. A tile
// whose one channel differs by 60 scores 20, over the local limit of 18.5.

type RGB = [number, number, number];
const COLS = 4, ROWS = 3;
const G: RGB = [100, 100, 100];
const RED: RGB = [160, 100, 100];

/** A COLS × ROWS tile picture: each tile `fill`, or its colour in `tiles`. */
function tiled(fill: RGB, tiles: Record<number, RGB> = {}): Picture {
  const width = COLS * TILE, height = ROWS * TILE;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgb.set(tiles[Math.floor(y / TILE) * COLS + Math.floor(x / TILE)] ?? fill, (y * width + x) * 3);
  return { width, height, rgb };
}

/** Paints a rectangle into a copy of `p`. */
function paint(p: Picture, x0: number, y0: number, w: number, h: number, c: RGB): Picture {
  const rgb = Uint8Array.from(p.rgb);
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) rgb.set(c, (y * p.width + x) * 3);
  return { ...p, rgb };
}

/** The tile rule's input for Zorza's picture and each reference's picture or pictures; both loaders handle everything unless `extra` says otherwise. */
function input(zorza: Picture, three: Picture | Picture[] | null, babylon: Picture | Picture[] | null, extra: Partial<JudgeInput> = {}): JudgeInput {
  const t = three === null ? null : [three].flat(), b = babylon === null ? null : [babylon].flat();
  return {
    packed: true, zorza: true,
    against: { [REFS[0]]: t && t.map((p) => comparePictures(zorza, p)), [REFS[1]]: b && b.map((p) => comparePictures(zorza, p)) },
    references: t && b ? t.flatMap((p) => b.map((q) => comparePictures(p, q))) : null,
    extensions: [], handles: { [REFS[0]]: [], [REFS[1]]: [] },
    ...extra,
  };
}

/** The same model for the rule before: the first picture of each engine, whole. */
function wholeOf(i: JudgeInput): WholeInput {
  return {
    packed: i.packed, zorza: i.zorza, leftOut: i.leftOut,
    against: Object.fromEntries(REFS.map((id) => [id, i.against[id] ? distanceOf(i.against[id]![0]) : null])),
    references: i.references ? distanceOf(i.references[0]) : null,
  };
}

const tidy = (j: Judgement) => (j.groups ?? []).map((g) => ({ tiles: g.tiles, first: g.first, taken: g.taken }));
const near1 = (got: number, want: number, msg: string): void => assert.ok(Math.abs(got - want) < 1e-9, `${msg}: ${got}, want ${want}`);

/** A deterministic generator (mulberry32), so the random pictures are the same in every run. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `base` with every channel moved by a whole number in [−spread, spread]. */
function jitter(base: Picture, spread: number, next: () => number): Picture {
  const rgb = Uint8Array.from(base.rgb, (v) => Math.max(0, Math.min(255, v + Math.round((next() * 2 - 1) * spread))));
  return { ...base, rgb };
}

/** A frame of lit blobs on a dark background. */
function scene(width: number, height: number, next: () => number): Picture {
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const lit = next() < 0.55;
    for (let k = 0; k < 3; k++) rgb[i * 3 + k] = lit ? 30 + Math.floor(next() * 190) : Math.floor(next() * 8);
  }
  return { width, height, rgb };
}

test('disputedTiles: the local measure\'s tiles on which the references differ by more than the local limit', () => {
  // Tile 5 differs by 60 on red (score 20), tile 6 by 55 (18.33), tile 9 by 56 on blue (18.67).
  const three = tiled(G), babylon = tiled(G, { 5: RED, 6: [155, 100, 100], 9: [100, 100, 156] });
  const pair = comparePictures(three, babylon);
  assert.deepEqual(disputedTiles([pair], 18.5), [5, 9]);
  // A score equal to the limit is not over it.
  assert.deepEqual(disputedTiles([pair], 20), []);
  assert.deepEqual(disputedTiles([], 18.5), []);
  // A sliver of a tile at the frame's edge is never disputed: 70 × 50, the 6-pixel column all white in one picture.
  const grey: Picture = { width: 70, height: 50, rgb: new Uint8Array(70 * 50 * 3).fill(100) };
  const edge = paint(grey, 64, 0, 6, 50, [255, 255, 255]);
  assert.deepEqual(disputedTiles([comparePictures(grey, edge)], 18.5), []);
  assert.deepEqual(disputedTiles([comparePictures(grey, paint(grey, 32, 32, 32, 18, RED))], 18.5), [4], 'a 32 × 18 tile is not a sliver');
  // Several pairings (an unsteady reference): disputed only where every pairing disputes it.
  const other = comparePictures(three, tiled(G, { 5: RED, 9: [100, 100, 130] }));
  assert.deepEqual(disputedTiles([pair, other], 18.5), [5]);
  assert.throws(() => disputedTiles([pair, comparePictures(grey, edge)], 18.5), /different tile grids/);
});

test('tileGroups: tiles that touch, corners included, form one group; a row\'s last tile does not touch the next row\'s first', () => {
  assert.deepEqual(tileGroups([], COLS), []);
  // On a grid 4 wide: 0 (0, 0), 1 (1, 0), 6 (2, 1) and 11 (3, 2) touch in a chain of edges and corners.
  assert.deepEqual(tileGroups([11, 0, 6, 1], COLS), [[0, 1, 6, 11]]);
  assert.deepEqual(tileGroups([0, 5], COLS), [[0, 5]], 'corners touch');
  // 3 is the end of row 0, 4 the start of row 1: neighbours by number, not on the picture.
  assert.deepEqual(tileGroups([3, 4], COLS), [[3], [4]]);
  assert.deepEqual(tileGroups([10, 0, 1, 2, 8], COLS), [[0, 1, 2], [8], [10]], 'groups in the order of their first tile');
  assert.deepEqual(tileGroups([4, 6], COLS), [[4], [6]], 'one tile apart does not touch');
});

test('with no disputed tile the tile rule gives the verdict, note and numbers of the rule before', () => {
  const check = (i: JudgeInput, label: string): Judgement => {
    if (i.references) assert.deepEqual(disputedTiles(i.references, TOL.local), [], `${label}: no tile may be disputed`);
    const now = judge(i, TOL), before = judgeWhole(wholeOf(i), TOL);
    const { groups, judged, ...rest } = now;
    assert.deepEqual(rest, before, label);
    if (groups !== undefined) assert.deepEqual(groups, [], label);
    // The distances it judged by are the comparisons' own, to the last bit.
    if (judged) for (const id of REFS) {
      assert.equal(judged[id].mean, i.against[id]![0].coveredMad, `${label}: ${id} mean`);
      assert.equal(judged[id].local, i.against[id]![0].worstTile, `${label}: ${id} local`);
    }
    return now;
  };
  const seen = new Set<string>();
  for (let seed = 1; seed <= 24; seed++) {
    const next = random(seed);
    // 1280 × 960 scaled down, and a frame whose edge tiles are slivers.
    const [w, h] = seed % 3 === 0 ? [70, 50] : [160, 120];
    const base = scene(w, h, next);
    // References within 8 of the scene on every channel are within 16 of each other: no tile can score over 18.5.
    const three = jitter(base, 8, next), babylon = jitter(base, 8, next);
    const zorza = jitter(base, [1, 6, 15, 40, 120][seed % 5], next);
    seen.add(check(input(zorza, three, babylon, { leftOut: seed % 4 === 0 ? 2 : 0 }), `seed ${seed}`).overall);
    // References that differ by 10 on every lit channel: a mean over the limit and no tile over the local one.
    const brighter = { ...base, rgb: Uint8Array.from(base.rgb, (v) => (v >= 30 ? v + 10 : v)) };
    seen.add(check(input(zorza, base, brighter), `seed ${seed}, references apart`).overall);
  }
  assert.deepEqual([...seen].sort(), ['agrees', 'differs', 'reference disagreement'], 'the random models reach every judged verdict');
  // The verdicts that are not measurements, unchanged.
  const p = tiled(G);
  assert.equal(check({ ...input(p, p, p), packed: false }, 'not packed').overall, 'not packed');
  assert.equal(check({ ...input(p, p, p), zorza: false }, 'no Zorza picture').overall, 'no picture');
  const one = check(input(p, p, null), 'one reference missing');
  assert.deepEqual([one.overall, one.perReference[REFS[0]], one.perReference[REFS[1]], one.note], ['no picture', 'agrees', 'no picture', 'babylon-webgpu gave no picture']);
  const i = input(p, p, p);
  assert.deepEqual(judge(i, null), judgeWhole(wholeOf(i), null), 'no tolerance');
  // Without disputed tiles the extension lists decide nothing.
  assert.equal(judge(input(p, p, p, { extensions: ['KHR_x'], handles: { [REFS[0]]: null, [REFS[1]]: [] } }), TOL).overall, 'agrees');
});

test('a group is judged against the reference Zorza is nearer to over it, the rest against both', () => {
  const three = tiled(G), babylon = tiled(G, { 5: RED });
  // The rule before cannot judge the model: the references are local 20 apart.
  assert.equal(judgeWhole(wholeOf(input(three, three, babylon)), TOL).overall, 'reference disagreement');
  // Zorza draws three.js's picture: the group goes to three.js, and nothing differs where Zorza is judged.
  const a = judge(input(three, three, babylon), TOL);
  assert.equal(a.overall, 'agrees');
  assert.deepEqual(tidy(a), [{ tiles: [5], first: [32, 32], taken: REFS[0] }]);
  assert.deepEqual(a.groups![0].zorza, { [REFS[0]]: { mean: 0, local: 0 }, [REFS[1]]: { mean: 20, local: 20 } });
  assert.deepEqual(a.groups![0].references, { mean: 20, local: 20 });
  near1(a.groups![0].share, 1 / 12, 'share of the covered pixels');
  assert.deepEqual(a.judged, { [REFS[0]]: { mean: 0, local: 0 }, [REFS[1]]: { mean: 0, local: 0 } });
  // Zorza draws Babylon.js's: the group goes to Babylon.js.
  const b = judge(input(babylon, three, babylon), TOL);
  assert.deepEqual([b.overall, tidy(b)[0].taken], ['agrees', REFS[1]]);
  // Zorza 60 off on blue: 20 from three.js, 40 from Babylon.js. The group goes to three.js, and its local there decides against three.js only.
  const c = judge(input(tiled(G, { 5: [100, 100, 160] }), three, babylon), TOL);
  assert.equal(tidy(c)[0].taken, REFS[0]);
  assert.deepEqual(c.perReference, { [REFS[0]]: 'differs', [REFS[1]]: 'agrees' });
  assert.equal(c.overall, 'differs');
  assert.equal(c.throughGroups, undefined);
  near1(c.judged![REFS[0]].mean, 20 / 12, 'three.js judges every tile');
  assert.deepEqual(c.judged![REFS[1]], { mean: 0, local: 0 }, 'Babylon.js judges every tile but the group');
});

test('a tie in the mean is broken against Zorza, by the larger local, then by the references\' order', () => {
  // Tiles 5 and 6 differ by 60 on blue between the references: one group of two.
  const three = tiled(G), babylon = tiled(G, { 5: [100, 100, 160], 6: [100, 100, 160] });
  // Zorza half way on both tiles: 10 from each reference on each tile, so the same mean and local. The first reference takes it.
  const even = judge(input(tiled(G, { 5: [100, 100, 130], 6: [100, 100, 130] }), three, babylon), TOL);
  assert.deepEqual(even.groups![0].zorza[REFS[0]], even.groups![0].zorza[REFS[1]]);
  assert.equal(tidy(even)[0].taken, REFS[0]);
  // Scores 20 and 20 from three.js, 10 and 30 from Babylon.js: means equal to the last bit, Babylon.js's local larger. Babylon.js takes it, though three.js comes first.
  const z = tiled(G, { 5: [115, 100, 145], 6: [145, 100, 115] });
  const j = judge(input(z, three, babylon), TOL);
  assert.equal(j.groups![0].zorza[REFS[0]].mean, j.groups![0].zorza[REFS[1]].mean);
  assert.deepEqual([j.groups![0].zorza[REFS[0]].local, j.groups![0].zorza[REFS[1]].local], [20, 30]);
  assert.equal(tidy(j)[0].taken, REFS[1]);
  assert.equal(j.judged![REFS[1]].local, 30);
});

test('a group is never judged against a reference whose loader lacks an extension the file uses, however near Zorza is to it', () => {
  const three = tiled(G), babylon = tiled(G, { 5: RED });
  const handles = { [REFS[0]]: ['KHR_materials_transmission'], [REFS[1]]: ['KHR_animation_pointer', 'KHR_materials_transmission'] };
  // Zorza draws three.js's picture, but three.js's loader lacks KHR_animation_pointer: Babylon.js takes the group, 20 away.
  const j = judge(input(three, three, babylon, { extensions: ['KHR_animation_pointer', 'KHR_materials_transmission'], handles }), TOL);
  assert.deepEqual(j.groups![0].zorza[REFS[0]], { mean: 0, local: 0 });
  assert.equal(tidy(j)[0].taken, REFS[1]);
  assert.deepEqual([j.overall, j.perReference[REFS[0]], j.perReference[REFS[1]]], ['differs', 'agrees', 'differs']);
  // A file without that extension: both can judge, and the nearer one does.
  const k = judge(input(three, three, babylon, { extensions: ['KHR_materials_transmission'], handles }), TOL);
  assert.deepEqual([k.overall, tidy(k)[0].taken], ['agrees', REFS[0]]);
});

test('the gates: the references\' mean, every covered tile disputed, a group no reference can judge', () => {
  // 1. The mean: the references 30 apart on red everywhere (10) and 60 on tile 5 (20); a disputed tile does not save the model.
  const three = tiled(G), apart = tiled([130, 100, 100], { 5: RED });
  const m = judge(input(three, three, apart), TOL);
  assert.equal(m.overall, 'reference disagreement');
  assert.deepEqual(Object.values(m.perReference), ['reference disagreement', 'reference disagreement']);
  assert.equal(m.note, 'the references differ from each other by mean 10.83, local 20.00, more than the tolerance; Zorza differs from them by mean 0.00 and 10.83, local 0.00 and 20.00');
  assert.equal(m.groups, undefined);

  // 3. A black frame with one lit row of pixels in tiles 5 and 6, the same in both references, and the rest of those
  // tiles black in three.js and dark blue (150, luminance 10.8, unlit) in Babylon.js: the covered pixels agree
  // (mean 0), but both covered tiles score 48.4.
  const black = tiled([0, 0, 0]);
  const rows = (p: Picture, ...tiles: number[]): Picture => tiles.reduce((q, t) => paint(q, (t % COLS) * TILE, Math.floor(t / COLS) * TILE, TILE, 1, G), p);
  const t3 = rows(black, 5, 6), b3 = rows(paint(black, 32, 32, 64, 32, [0, 0, 150]), 5, 6);
  const every = judge(input(t3, t3, b3), TOL);
  assert.equal(every.overall, 'reference disagreement');
  assert.match(every.note, /^every one of the 2 covered tile\(s\) is disputed \(the references differ by more than local 18\.50 on each\), so nothing in the picture shows that the engines drew the same scene; the references differ from each other by mean 0\.00, local 48\.44$/);
  assert.deepEqual(tidy(every), [{ tiles: [5, 6], first: [32, 32], taken: null }]);
  // One more covered tile on which they agree, and the model is judged. Zorza draws three.js's picture, but over the
  // group's covered pixels it is 0 from both references (they agree there), so the tie goes against Zorza: to
  // Babylon.js, whose local there is 48.44.
  const t4 = rows(t3, 7), b4 = rows(b3, 7);
  const judged = judge(input(t4, t4, b4), TOL);
  assert.deepEqual([judged.overall, judged.throughGroups, tidy(judged)[0].taken], ['differs', undefined, REFS[1]]);

  // 5. A group and no reference whose loader handles every extension of the file that can change the picture.
  const babylon = tiled(G, { 5: RED });
  const none = judge(input(three, three, babylon, { extensions: ['KHR_b'], handles: { [REFS[0]]: ['KHR_a'], [REFS[1]]: null } }), TOL);
  assert.equal(none.overall, 'reference disagreement');
  assert.equal(none.note, '1 group(s) of disputed tiles (1 from (32, 32)) and no reference whose loader handles every extension of the file that can change the picture (KHR_b): three-webgpu lacks KHR_b; babylon-webgpu reported no extension list');
  assert.deepEqual(tidy(none), [{ tiles: [5], first: [32, 32], taken: null }]);
});

test('an agreement through a group is marked, and its note names each group, the reference taken and Zorza\'s local there', () => {
  // Tile 4 (0, 1) and tiles 10, 11 (2–3, 2) do not touch: two groups.
  const three = tiled(G), babylon = tiled(G, { 4: RED, 10: RED, 11: RED });
  const z = tiled(G, { 10: RED, 11: [150, 100, 100] });
  const j = judge(input(z, three, babylon), TOL);
  assert.deepEqual([j.overall, j.throughGroups, j.qualified], ['agrees', true, undefined]);
  assert.deepEqual(tidy(j), [{ tiles: [4], first: [0, 32], taken: REFS[0] }, { tiles: [10, 11], first: [64, 64], taken: REFS[1] }]);
  // Babylon.js judges the 11 tiles outside group 1: 10 on red over one of them.
  assert.equal(j.note,
    'judged outside 3 disputed tile(s) in 2 group(s), 25.0 % of the covered pixels: against three-webgpu mean 0.00, local 0.00; against babylon-webgpu mean 0.30, local 3.33; ' +
    'group 1: 1 tile(s) from (0, 32), taken by three-webgpu (Zorza\'s local there 0.00, the references\' 20.00); ' +
    'group 2: 2 tile(s) from (64, 64), taken by babylon-webgpu (Zorza\'s local there 3.33, the references\' 20.00)');
  // With warnings from the packer the agreement carries both marks and both notes.
  const w = judge(input(z, three, babylon, { leftOut: 2 }), TOL);
  assert.deepEqual([w.overall, w.throughGroups, w.qualified], ['agrees', true, true]);
  assert.ok(w.note.startsWith(j.note + '; within the tolerance; the packer or the reader gave 2 warning(s)'), w.note);
  // A model that differs is not marked, but its note still gives the groups.
  const d = judge(input(tiled([110, 110, 110], { 4: G, 10: RED, 11: RED }), three, babylon), TOL);
  assert.deepEqual([d.overall, d.throughGroups], ['differs', undefined]);
  assert.match(d.note, /^judged outside 3 disputed tile\(s\) in 2 group\(s\)/);
  assert.equal(GROUP_MARK, '†');
  const rows = summarise([
    { name: 'A', feature: 'transmission', overall: 'agrees', throughGroups: true },
    { name: 'B', feature: 'transmission', overall: 'agrees', qualified: true, throughGroups: true },
    { name: 'C', feature: 'transmission', overall: 'differs' },
  ]);
  assert.deepEqual(rows[0].names.agrees, ['A†', 'B*†']);
});

test('an unsteady reference: a tile disputed in one pairing only is judged against both references', () => {
  const three = tiled(G), b1 = tiled(G, { 5: RED }), b2 = tiled(G, { 5: [115, 100, 100] });
  // Zorza draws b1's tile 5. With b1 alone, the tile is disputed and Zorza agrees through it.
  assert.deepEqual([judge(input(b1, three, b1), TOL).overall, judge(input(b1, three, b1), TOL).throughGroups], ['agrees', true]);
  // With both of Babylon.js's pictures, three.js and b2 agree on tile 5 (15 apart), so no tile is disputed: three.js judges it.
  const j = judge(input(b1, three, [b1, b2]), TOL);
  assert.deepEqual(j.groups, []);
  assert.deepEqual([j.overall, j.perReference[REFS[0]], j.perReference[REFS[1]]], ['differs', 'differs', 'agrees']);
  // Against Babylon.js, the farther of its two pictures: 0 from b1, 15 from b2.
  assert.equal(j.judged![REFS[1]].local, 15);
});

test('an unsteady reference: Zorza\'s distance to it is the largest over its pictures', () => {
  const three = tiled(G), b1 = tiled(G), b2 = tiled(G, { 5: [145, 100, 100] });
  const z = tiled(G, { 5: [85, 100, 100] });
  // 15 from b1 on red (5), 60 from b2 (20).
  assert.equal(judge(input(z, three, b1), TOL).overall, 'agrees');
  assert.equal(judge(input(z, three, b2), TOL).overall, 'differs');
  const j = judge(input(z, three, [b1, b2]), TOL);
  assert.deepEqual([j.overall, j.perReference[REFS[1]]], ['differs', 'differs']);
  assert.equal(j.judged![REFS[1]].local, 20);
  near1(j.judged![REFS[1]].mean, 20 / 12, 'the farther picture\'s mean');
  // The order of the pictures does not matter.
  assert.deepEqual(judge(input(z, three, [b2, b1]), TOL), j);
});

test('an unsteady reference: the references\' mean is the smallest over the pairs, so a changing picture cannot set the model aside', () => {
  // b1 is 10 from three.js on every channel (mean 10, over the limit); b2 is three.js's picture.
  const three = tiled(G), b1 = tiled([110, 110, 110]), b2 = tiled(G);
  assert.equal(judge(input(three, three, b1), TOL).overall, 'reference disagreement');
  // With both pictures the references are 0 apart in one pairing: the model is judged, and Zorza against Babylon.js is the farther picture's mean 10.
  const j = judge(input(three, three, [b1, b2]), TOL);
  assert.deepEqual([j.overall, j.perReference[REFS[0]], j.perReference[REFS[1]]], ['differs', 'agrees', 'differs']);
  assert.deepEqual(j.judged![REFS[1]], { mean: 10, local: 10 });
});

test('an unsteady reference: a tile is covered when it is covered in any pairing, so every covered tile must be disputed in all', () => {
  // The scene of the "every covered tile disputed" gate: tiles 5 and 6 hold one lit row, the same in every picture, and
  // Babylon.js's unlit pixels there are dark blue, so both tiles are disputed in every pairing. b2 also lights a row of tile 7.
  const black = tiled([0, 0, 0]);
  const row = (p: Picture, t: number): Picture => paint(p, (t % COLS) * TILE, Math.floor(t / COLS) * TILE, TILE, 1, G);
  const three = row(row(black, 5), 6);
  const b1 = row(row(paint(black, 32, 32, 64, 32, [0, 0, 150]), 5), 6), b2 = row(b1, 7);
  assert.equal(judge(input(three, three, b1), TOL).overall, 'reference disagreement');
  // Tile 7 is covered in the pairing with b2 only, and disputed in none: not every covered tile is disputed, so the model is judged.
  const j = judge(input(three, three, [b1, b2]), TOL);
  assert.notEqual(j.overall, 'reference disagreement');
  assert.deepEqual(tidy(j).map((g) => g.tiles), [[5, 6]]);
});

test('an unsteady reference, at random: no tile is disputed and no gate sets the model aside unless every pairing does', () => {
  const seen = new Set<string>();
  for (let seed = 1; seed <= 60; seed++) {
    const next = random(seed * 7919);
    const colour = (): RGB => [40 + Math.floor(next() * 200), 40 + Math.floor(next() * 200), 40 + Math.floor(next() * 200)];
    // Every tile moves a little and two of them a lot: tiles disputed in some pairings or in all, some models set aside.
    const hot = [Math.floor(next() * COLS * ROWS), Math.floor(next() * COLS * ROWS)];
    const vary = (p: Record<number, RGB>, spread: number): Record<number, RGB> => Object.fromEntries(Object.entries(p).map(([k, c]) => {
      const s = hot.includes(Number(k)) ? spread * 6 : spread;
      return [k, c.map((v) => Math.max(0, Math.min(255, v + Math.round((next() * 2 - 1) * s)))) as RGB];
    }));
    const base: Record<number, RGB> = Object.fromEntries(Array.from({ length: COLS * ROWS }, (_, i) => [i, colour()]));
    const spread = [2, 4, 7][seed % 3];
    const three = tiled(G, vary(base, spread));
    const pictures = [0, 1, 2].map(() => tiled(G, vary(base, spread)));
    const zorza = tiled(G, vary(base, spread));
    const all = judge(input(zorza, three, pictures), TOL);
    const singles = pictures.map((b) => judge(input(zorza, three, b), TOL));
    const pairs = pictures.map((b) => comparePictures(three, b));
    const disputed = disputedTiles(pairs, TOL.local);
    seen.add(`${all.overall}${disputed.length ? ' with groups' : ''}`);
    if (pairs.some((p) => disputedTiles([p], TOL.local).length > disputed.length)) seen.add('a tile disputed in some pairings only');
    for (const [k, p] of pairs.entries()) {
      const one = disputedTiles([p], TOL.local);
      assert.ok(disputed.every((i) => one.includes(i)), `seed ${seed}: a tile disputed with all pictures but not with picture ${k + 1}`);
    }
    // A model set aside with all its pictures is set aside with each of them alone.
    if (all.overall === 'reference disagreement') for (const s of singles) assert.equal(s.overall, 'reference disagreement', `seed ${seed}`);
    // Zorza's whole-picture distance to Babylon.js never falls below any one picture's.
    if (all.judged && disputed.length === 0) {
      for (const b of pictures) {
        const d = comparePictures(zorza, b);
        assert.ok(all.judged[REFS[1]].mean >= d.coveredMad && all.judged[REFS[1]].local >= d.worstTile, `seed ${seed}`);
      }
    }
  }
  for (const kind of ['agrees', 'differs', 'differs with groups', 'reference disagreement', 'a tile disputed in some pairings only']) assert.ok(seen.has(kind), `the random models never gave: ${kind} (${[...seen].join(', ')})`);
});

test('an unsteady reference: where a tile disputed in one pairing only joins two groups, the halves can go to different references', () => {
  // The limit of the rule as decided (ARCHITECTURE owner decisions 18 and 19), kept here so that the README's
  // claim stays honest. Tiles 4, 5 and 6 are a row; b1 differs from three.js on all three, b2 on 4 and 6 only.
  const three = tiled(G), b1 = tiled(G, { 4: RED, 5: RED, 6: RED }), b2 = tiled(G, { 4: RED, 6: RED });
  // Zorza is three.js on tile 4, Babylon.js on tile 6 and half way (10 from each) on tile 5.
  const z = tiled(G, { 5: [130, 100, 100], 6: RED });
  // With b1 alone, 4–6 is one group; the means tie, three.js takes it and tile 6 (20 from three.js) fails.
  const one = judge(input(z, three, b1), TOL);
  assert.deepEqual([one.overall, tidy(one)], ['differs', [{ tiles: [4, 5, 6], first: [0, 32], taken: REFS[0] }]]);
  // With both pictures tile 5 is not disputed: tiles 4 and 6 are groups of their own and each goes to the reference Zorza matches.
  const both = judge(input(z, three, [b1, b2]), TOL);
  assert.deepEqual([both.overall, both.throughGroups, tidy(both)], ['agrees', true, [{ tiles: [4], first: [0, 32], taken: REFS[0] }, { tiles: [6], first: [64, 32], taken: REFS[1] }]]);
  // Which is what b2 alone gives: the combined verdict is one of its pictures' verdicts, not the strictest of them.
  assert.equal(judge(input(z, three, b2), TOL).overall, 'agrees');
});

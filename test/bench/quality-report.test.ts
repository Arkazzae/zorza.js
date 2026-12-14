// The quality suite's report (bench/quality/report.ts), the reading of the
// packer's output (suite.ts parsePackOutput) and the model list's own rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONDITIONS, NOT_EQUALISED, formatReport, groupWarnings, pairKey, pictureIds, tableCell, type Comparison, type ModelResult, type QualityResult,
} from '../../bench/quality/report.ts';
import { MIN_SAMPLE, deriveTolerance, summarise, type Judgement, type Verdict } from '../../bench/quality/verdict.ts';
import { ASSETS_COMMIT, MODELS, NEUTRAL_EXTENSIONS, UNSTEADY_LAUNCHES, pictureExtensions } from '../../bench/quality/models.ts';
import { QUALITY_ENGINES, comparePrevious, parsePackOutput, pictureHash } from '../../bench/quality/suite.ts';

const comparison = (mean: number, local: number, image: string): Comparison => ({
  mad: mean / 4, rmse: mean, psnr: 40.25, covered: 0.25, coveredMad: mean, beyond: [0.5, 0.125, 0], worstTile: local, worstTileAt: [64, 96], max: 77, image,
});

function model(name: string, overall: Verdict, extra: Partial<ModelResult> = {}): ModelResult {
  const shots = `bench/.shots/run-quality/${name}`;
  return {
    name, feature: 'skinning', reason: 'a reason', calibration: false, licences: [{ spdx: 'CC-BY-4.0', owner: 'Someone', what: 'the model' }],
    pack: { ok: true, warnings: [], bytes: 2048 },
    scene: { camera: { eye: [0, 0, 5], target: [0, 0, 0], fovY: 0.5, near: 1, far: 9 }, lights: [], animation: null },
    engines: Object.fromEntries(QUALITY_ENGINES.map((e) => [e, { ok: true, shot: `${shots}/${e}.png`, meanLuma: 31.25, litFraction: 0.4, warnings: [], notes: [], attempts: 1 }])),
    comparisons: {
      [pairKey('zorza', 'three-webgpu')]: comparison(1.5, 4, `${shots}/diff-zorza-three-webgpu.png`),
      [pairKey('zorza', 'babylon-webgpu')]: comparison(2.5, 5, `${shots}/diff-zorza-babylon-webgpu.png`),
      [pairKey('three-webgpu', 'babylon-webgpu')]: comparison(2, 6, `${shots}/diff-three-webgpu-babylon-webgpu.png`),
    },
    verdict: { overall, perReference: { 'three-webgpu': overall, 'babylon-webgpu': overall }, note: '' },
    ...extra,
  };
}

function result(models: ModelResult[], withTolerance = true): QualityResult {
  return {
    meta: {
      date: '2026-01-02T03-04-05', name: 'run',
      machine: { cpu: 'Test CPU', cores: 8, memory: 16 * 1024 ** 3, platform: 'linux', node: 'v24.0.0', gpu: { vendor: 'nvidia', architecture: 'x', description: 'Test GPU', fallback: false } },
      chrome: 'Chrome/158.0.0.0', chromeFlags: ['--flag'], engineHash: 'abc123', versions: { three: '0.187.0', '@babylonjs/core': '9.38.0' },
      assets: { repo: 'https://example.org/assets', commit: 'deadbeef' }, size: { width: 1280, height: 960 }, engines: QUALITY_ENGINES, reportDir: 'bench/results',
    },
    tolerance: withTolerance ? deriveTolerance([1, 2, 3, 4, 5].map((k) => ({ model: `Cal${k}`, mean: k, local: 20 - k }))) : null,
    models,
    summary: summarise(models.map((m) => ({ name: m.name, feature: m.feature, overall: m.verdict.overall }))),
  };
}

test('groupWarnings folds warnings that differ only in the thing they name', () => {
  const groups = groupWarnings([
    "Model.glb: materials[0] ('Glass') ignores KHR_materials_transmission",
    "Model.glb: materials[3] ('Other glass') ignores KHR_materials_transmission",
    "Model.glb: materials[3] ('Other glass') ignores KHR_materials_volume",
    "material 'Glass': KHR_texture_transform is ignored by the renderer",
    "material 'Paint': KHR_texture_transform is ignored by the renderer",
    'Model.glb: ignores extension KHR_xmp',
  ]);
  assert.deepEqual(groups, [
    { text: 'materials[N] ignores KHR_materials_transmission', count: 2 },
    { text: 'materials[N] ignores KHR_materials_volume', count: 1 },
    { text: "material '…': KHR_texture_transform is ignored by the renderer", count: 2 },
    { text: 'ignores extension KHR_xmp', count: 1 },
  ]);
  assert.deepEqual(groupWarnings([]), []);
});

test('parsePackOutput separates the packer\'s warnings from its verdict', () => {
  const ok = parsePackOutput(0, 'wrote out.bin: 10 bytes (10 B), 1 model(s)\n', 'warning: a.glb: ignores extension KHR_xmp\nwarning: second\n');
  assert.deepEqual(ok, { ok: true, warnings: ['a.glb: ignores extension KHR_xmp', 'second'] });
  const rejected = parsePackOutput(1, '', 'warning: a.glb: ignores extension KHR_x\nerror: a.glb: requires extension KHR_y, which the packer does not support\n');
  assert.deepEqual(rejected, { ok: false, error: 'a.glb: requires extension KHR_y, which the packer does not support', warnings: ['a.glb: ignores extension KHR_x'] });
  // A crash prints no "error:" line: the last lines of what it did print stand in.
  const crashed = parsePackOutput(null, '', 'TypeError: x is not a function\n    at pack (pack.ts:1:1)\n');
  assert.equal(crashed.ok, false);
  assert.match(crashed.error ?? '', /TypeError: x is not a function/);
  assert.equal(parsePackOutput(3, '', '').error, 'exit status 3');
});

test('the report has a row per model with its metrics, verdict and relative links to every picture', () => {
  const text = formatReport(result([
    model('Walker', 'agrees'),
    model('Mover', 'differs', { feature: 'node animation', pack: { ok: true, bytes: 100, warnings: ["Mover.glb: animations[0] ('a') animates 2 channels of non-joint nodes; ignored"] } }),
  ]));
  assert.match(text, /^# Quality reference results 2026-01-02T03-04-05/);
  assert.match(text, /Test CPU \(8 cores, 16384\.0 MiB\)/);
  assert.match(text, /GPU adapter: Test GPU\. Browser: Chrome\/158\.0\.0\.0 with --flag\./);
  assert.match(text, /Engine tree hash abc123 \(src\/ \+ shaders\/ \+ tools\/pack\.ts \+ tools\/pack\/; the packer is src\/pack\/\)\. Versions: three 0\.187\.0, @babylonjs\/core 9\.38\.0\./);
  assert.match(text, /https:\/\/example\.org\/assets at commit deadbeef/);
  assert.match(text, /2 models: 1 agrees, 1 differs\./);
  const row = text.split('\n').find((l) => l.startsWith('| Walker |')) as string;
  // model | feature | packer | 3 pairs × (mean, local, >32, PSNR) | two per-reference verdicts | verdict | pictures | differences
  assert.equal(row.split(' | ').length, 3 + 12 + 2 + 3);
  assert.match(row, /\| skinning \| packed \(2\.0 KiB\) \| 1\.50 \| 4\.00 \| 12\.5 % \| 40\.3 \| 2\.50 \| 5\.00 \| 12\.5 % \| 40\.3 \| 2\.00 \| 6\.00 \| 12\.5 % \| 40\.3 \| agrees \| agrees \| \*\*agrees\*\* \|/);
  // The report lies in bench/results: two levels up reaches the repository root the paths start from.
  assert.match(row, /\[zorza\]\(\.\.\/\.\.\/bench\/\.shots\/run-quality\/Walker\/zorza\.png\) \[three\]\(.*three-webgpu\.png\) \[babylon\]\(.*babylon-webgpu\.png\)/);
  assert.match(row, /\[zorza−three\]\(\.\.\/\.\.\/bench\/\.shots\/run-quality\/Walker\/diff-zorza-three-webgpu\.png\) \[zorza−babylon\]\(.*\) \[three−babylon\]\(.*diff-three-webgpu-babylon-webgpu\.png\)/);
  const mover = text.split('\n').find((l) => l.startsWith('| Mover |')) as string;
  assert.match(mover, /packed \(100 B\)<br>animations\[N\] animates 2 channels of non-joint nodes; ignored \|/);
  assert.match(mover, /\*\*differs\*\*/);
  // The tolerance, where it came from and which models set it.
  assert.match(text, /mean is at most \*\*5\.00\*\* and its local at most \*\*19\.00\*\*/);
  assert.match(text, /\| Cal5 \| 5\.00 \(limit\) \| 15\.00 \|/);
  assert.match(text, /\| Cal1 \| 1\.00 \| 19\.00 \(limit\) \|/);
  // By feature, with only the verdicts that occur.
  assert.match(text, /\| feature \| models \| agrees \| differs \|\n\|---\|---:\|---\|---\|\n\| skinning \| 1 \| 1: Walker \| – \|\n\| node animation \| 1 \| – \| 1: Mover \|/);
  for (const c of [...CONDITIONS, ...NOT_EQUALISED]) assert.ok(text.includes(`- ${c}`), `missing: ${c.slice(0, 40)}`);
  assert.match(text, /- Walker: CC-BY-4\.0 \(Someone, the model\)/);
});

test('a rejected model shows the packer\'s error and no numbers; a missing picture shows why', () => {
  const rejected = model('Refused', 'not packed', {
    pack: { ok: false, error: 'Refused.glb: requires extension KHR_x, which the packer does not support', warnings: ['Refused.glb: ignores extension KHR_y'] },
    comparisons: { [pairKey('three-webgpu', 'babylon-webgpu')]: comparison(2, 6, 'bench/.shots/run-quality/Refused/diff-three-webgpu-babylon-webgpu.png') },
    verdict: { overall: 'not packed', perReference: { 'three-webgpu': 'not packed', 'babylon-webgpu': 'not packed' }, note: 'the packer rejected the file' },
  });
  rejected.engines.zorza = { ok: false, failure: 'no-pack', error: 'the packer rejected the file', warnings: [], notes: [], attempts: 0 };
  const blank = model('Blank', 'no picture', { verdict: { overall: 'no picture', perReference: { 'three-webgpu': 'agrees', 'babylon-webgpu': 'no picture' }, note: 'babylon-webgpu gave no picture' } });
  blank.engines['babylon-webgpu'] = { ok: false, failure: 'page-error', error: 'page error after loading: boom', warnings: [], notes: [], attempts: 2 };
  delete blank.comparisons[pairKey('zorza', 'babylon-webgpu')];
  delete blank.comparisons[pairKey('three-webgpu', 'babylon-webgpu')];
  const text = formatReport(result([rejected, blank]));
  const row = text.split('\n').find((l) => l.startsWith('| Refused |')) as string;
  assert.match(row, /rejected: Refused\.glb: requires extension KHR_x, which the packer does not support<br>ignores extension KHR_y \| – \| – \| – \| – \| – \| – \| – \| – \| 2\.00 \| 6\.00 \|/);
  assert.match(row, /\*\*not packed\*\*: the packer rejected the file \| zorza: none \[three\]/);
  assert.match(row, /zorza−three: none zorza−babylon: none \[three−babylon\]/);
  const blankRow = text.split('\n').find((l) => l.startsWith('| Blank |')) as string;
  assert.match(blankRow, /\| agrees \| no picture \| \*\*no picture\*\*: babylon-webgpu gave no picture \|/);
  assert.match(text, /- babylon-webgpu: no picture \(page-error\): page error after loading: boom/);
  assert.match(text, /2 models: 1 not packed, 1 no picture\./);
});

test('a qualified agrees is marked in its row and in the summary, with the footnote that explains the mark', () => {
  const note = 'within the tolerance; the packer or the reader gave 1 warning(s) about this file';
  const m = model('Truck', 'agrees', { verdict: { overall: 'agrees', perReference: { 'three-webgpu': 'agrees', 'babylon-webgpu': 'agrees' }, note, qualified: true } });
  const r = result([m, model('Walker', 'agrees')]);
  r.summary = summarise(r.models.map((x) => ({ name: x.name, feature: x.feature, overall: x.verdict.overall, qualified: x.verdict.qualified })));
  const text = formatReport(r);
  assert.match(text.split('\n').find((l) => l.startsWith('| Truck |')) as string, /\| \*\*agrees\*\*\*: within the tolerance; the packer/);
  assert.match(text, /\| skinning \| 2 \| 2: Truck\*, Walker \|/);
  assert.match(text, /\n\* within the tolerance, with warnings from the packer or the reader about the file/);
  // No mark, no footnote.
  assert.doesNotMatch(formatReport(result([model('Walker', 'agrees')])), /no evidence that the feature works/);
});

/** A row's cells as Markdown reads them: a pipe ends a cell unless an odd number of backslashes stands right before it. */
function splitRow(row: string): string[] {
  const cells: string[] = [];
  let start = 0;
  let slashes = 0;
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '|' && slashes % 2 === 0) {
      cells.push(row.slice(start, i));
      start = i + 1;
    }
    slashes = row[i] === '\\' ? slashes + 1 : 0;
  }
  cells.push(row.slice(start));
  return cells;
}

/** What a cell shows once its backslash escapes of ASCII punctuation are read. */
const shown = (s: string): string => s.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1');

test('a table cell holds backslashes, pipes and line breaks without breaking its row', () => {
  // Written out: a\|b | c, line feed, d, CR LF, e, CR, f\
  const awkward = 'a\\|b | c\nd\r\ne\rf\\';
  const cases: [string, string][] = [
    ['a\\|b', 'a\\|b'],
    ['ends in \\', 'ends in \\'],
    ['|', '|'],
    ['one\ntwo', 'one two'],
    ['one\rtwo', 'one two'],
    ['one\r\ntwo', 'one two'],
    [awkward, 'a\\|b | c d e f\\'],
  ];
  // The backslash is escaped first, then the pipe: a\|b becomes a, three backslashes, a pipe, b.
  assert.equal(tableCell('a\\|b'), 'a\\\\\\|b');
  for (const [input, text] of cases) {
    // No padding: a trailing backslash stands right against the closing pipe.
    const cells = splitRow(`|${tableCell(input)}|`);
    assert.equal(cells.length, 3, JSON.stringify(input));
    assert.equal(shown(cells[1]), text, JSON.stringify(input));
  }
  // In the report: the verdict note is a cell of the results table.
  const odd = model('Odd', 'differs', { verdict: { overall: 'differs', perReference: { 'three-webgpu': 'differs', 'babylon-webgpu': 'differs' }, note: awkward } });
  const lines = formatReport(result([model('Walker', 'agrees'), odd])).split('\n');
  const plain = splitRow(lines.find((l) => l.startsWith('| Walker |')) as string);
  const row = splitRow(lines.find((l) => l.startsWith('| Odd |')) as string);
  assert.equal(row.length, plain.length);
  assert.ok(row.some((c) => shown(c).trim() === `**differs**: ${cases[cases.length - 1][1]}`), row.join('|'));
});

test('without a tolerance the report says nothing was judged, and why', () => {
  const text = formatReport(result([model('Walker', 'not judged')], false));
  assert.match(text, new RegExp(`No tolerance: the run has fewer than ${MIN_SAMPLE} calibration models`));
  assert.match(text, /--tolerance-from/);
});

test('a fog case\'s section names the file it draws, its copies and its fog', () => {
  const m = model('CardFog', 'differs', { model: 'Card' });
  m.scene!.copies = [[0, 0, 0], [0, 0, -12.5], [0, 0, -25]];
  m.scene!.fog = { color: [0.25, 0.3, 0.38], density: 0.027, exempt: ['MatCutoff75'] };
  const text = formatReport(result([m]));
  assert.match(text, /Draws Card's file\./);
  assert.match(text, /3 copies at depth, each moved by \(0\.00, 0\.00, 0\.00\), \(0\.00, 0\.00, -12\.50\), \(0\.00, 0\.00, -25\.00\)\./);
  assert.match(text, /Fog: exp2 fog, density 0\.027 per unit, linear colour \(0\.250, 0\.300, 0\.380\), without fog: MatCutoff75\./);
  assert.ok(NOT_EQUALISED.some((s) => /Fog distance/.test(s)), 'the distance each engine fogs by is listed as not equalised');
  assert.doesNotMatch(formatReport(result([model('Plain', 'agrees')])), /Draws |copies at depth|Fog: /);
});

test('a per-axis scale case\'s section names each copy\'s scale and offset', () => {
  const m = model('CardStretch', 'agrees', { model: 'Card' });
  m.scene!.copies = [[-1.5, 1, 0.25], [1.5, -1, -0.25]];
  m.scene!.copyScales = [[1.5, 0.7, 1], [-1.2, -0.8, -1.5]];
  const text = formatReport(result([m]));
  assert.match(text, /2 copies side by side, each scaled per axis about the file's origin, then moved: scale \(1\.50, 0\.70, 1\.00\) by \(-1\.50, 1\.00, 0\.25\); scale \(-1\.20, -0\.80, -1\.50\) by \(1\.50, -1\.00, -0\.25\)\./);
  assert.doesNotMatch(text, /copies at depth/);
});

test('an animated model\'s section names the clip and the moment', () => {
  const m = model('Walker', 'agrees');
  m.scene!.animation = { indices: [0], names: ['Walk'], duration: 2, time: 0.7 };
  assert.match(formatReport(result([m])), /Animation 'Walk' at 0\.700 s of 2\.000 s\./);
});

test('the model list keeps its own rules', () => {
  assert.match(ASSETS_COMMIT, /^[0-9a-f]{40}$/);
  const gltfCases = MODELS.filter(m => !m.lighting);
  assert.ok(gltfCases.length >= 25 && gltfCases.length <= 46, `${gltfCases.length} glTF cases`);
  assert.equal(new Set(MODELS.map((m) => m.name)).size, MODELS.length, 'names are unique');
  for (const m of MODELS) {
    // A name is a folder, a file and part of a URL and of shell words in bench/fetch-models.sh.
    assert.match(m.name, /^[A-Za-z0-9]+$/, m.name);
    assert.ok(m.reason.length > 20, `${m.name} says why it is in the set`);
    if (m.model) {
      const own = MODELS.find(x => x.name === m.model);
      assert.ok(own && !own.model, `${m.name}: draws ${m.model}, which must be a listed model of its own`);
    }
    // The noise floor is read from still pictures only: an animation adds each engine's sampler to the difference.
    if (m.calibration) assert.ok(m.animation === undefined && m.time === undefined, `${m.name} is a calibration model with an animation`);
    // A GLB assembled from a .gltf is the one other container fetch-models.sh knows.
    assert.ok(m.container === undefined || m.container === 'gltf', `${m.name}: container ${m.container}`);
    // Only a reference's picture can be unsteady (Zorza's changes with the engine), and a calibration model's never:
    // the noise floor is read from one picture per engine.
    for (const u of m.unsteady ?? []) {
      assert.ok(QUALITY_ENGINES.slice(1).includes(u.engine), `${m.name}: unsteady engine ${u.engine}`);
      assert.ok(u.seen.length > 20, `${m.name}: says what was seen`);
      assert.ok(!m.calibration, `${m.name} is a calibration model marked unsteady`);
    }
  }
  assert.equal(UNSTEADY_LAUNCHES, 3);
  // The extensions that cannot change the picture, and nothing else: every other one makes a reference loader that lacks it unable to judge a group.
  assert.deepEqual([...NEUTRAL_EXTENSIONS].sort(), ['KHR_lights_punctual', 'KHR_materials_variants', 'KHR_xmp', 'KHR_xmp_json_ld']);
  assert.deepEqual(pictureExtensions(['KHR_materials_transmission', 'KHR_xmp', 'KHR_lights_punctual', 'KHR_animation_pointer']), ['KHR_materials_transmission', 'KHR_animation_pointer']);
  assert.deepEqual(pictureExtensions(undefined), []);
  assert.ok(MODELS.filter((m) => m.calibration).length >= MIN_SAMPLE, 'enough calibration models for a tolerance');
  const features = new Set(MODELS.map((m) => m.feature));
  for (const f of ['metallic-roughness', 'normal maps', 'texture coordinates and samplers', 'alpha modes', 'emissive strength', 'unlit', 'texture transform',
    'vertex colours', 'clearcoat', 'transmission', 'volume', 'ior', 'scale and orientation', 'node animation', 'skinning', 'morph targets', 'multiple UV sets', 'instancing', 'fog', 'ambient and IBL']) {
    assert.ok(features.has(f as never), `no model for ${f}`);
  }
});

/** A judgement of the tile rule with one group of two tiles, taken by three.js. */
function throughGroup(overall: Verdict): Judgement {
  return {
    overall, perReference: { 'three-webgpu': overall, 'babylon-webgpu': 'agrees' }, note: 'judged outside 2 disputed tile(s) in 1 group(s)',
    groups: [{ tiles: [41, 42], first: [32, 32], references: { mean: 21.5, local: 24.25 }, zorza: { 'three-webgpu': { mean: 2, local: 3.5 }, 'babylon-webgpu': { mean: 20, local: 22 } }, taken: 'three-webgpu', share: 0.025 }],
    judged: { 'three-webgpu': { mean: 1, local: 3.5 }, 'babylon-webgpu': { mean: 1.5, local: 4 } },
    ...(overall === 'agrees' ? { throughGroups: true } : {}),
  };
}

test('an agreement through a group is marked †, with its footnote; the groups, the reference that judged each and the rule before are reported', () => {
  const glass = model('Glass', 'agrees', { feature: 'transmission', verdict: throughGroup('agrees'), before: { overall: 'reference disagreement', perReference: {}, note: '' } });
  const plain = model('Walker', 'agrees', { before: { overall: 'agrees', perReference: {}, note: '' } });
  const r = result([glass, plain]);
  r.summary = summarise(r.models.map((x) => ({ name: x.name, feature: x.feature, overall: x.verdict.overall, qualified: x.verdict.qualified, throughGroups: x.verdict.throughGroups })));
  const text = formatReport(r);
  const lines = text.split('\n');
  // The results table keeps its columns; the mark follows the verdict.
  const row = lines.find((l) => l.startsWith('| Glass |')) as string;
  assert.equal(row.split(' | ').length, 3 + 12 + 2 + 3);
  assert.match(row, /\| \*\*agrees\*\*†: judged outside 2 disputed tile\(s\) in 1 group\(s\) \|/);
  assert.match(text, /\| transmission \| 1 \| 1: Glass† \|/);
  assert.match(text, /\n† within the tolerance through one or more groups of disputed tiles, on each of which Zorza was judged against one reference only\. It counts for a feature only when the change lists each group/);
  // The section on disputed tiles: one row per model with groups, and the verdicts the rule changed.
  assert.match(text, /## Disputed tiles\n\n\| model \| disputed tiles \| groups \| share of the covered pixels \| judged against \| rule before → after \|\n\|---\|---:\|---:\|---:\|---\|---\|\n\| Glass \| 2 \| 1 \| 2\.5 % \| three ×1 \| reference disagreement → agrees† \|\n/);
  assert.match(text, /The tile rule changed 1 verdict\(s\) from the rule before it, .*: Glass \(reference disagreement → agrees†\)\./);
  // The model's own section: its heading, the group table and the line before → after.
  assert.match(text, /### Glass: agrees†\n/);
  assert.match(text, /\| group \| tiles \| first tile \| references: mean \| local \| Zorza against three: mean \| local \| Zorza against babylon: mean \| local \| judged against \|\n\|---:\|---:\|---\|---:\|---:\|---:\|---:\|---:\|---:\|---\|\n\| 1 \| 2 \| 32, 32 \| 21\.50 \| 24\.25 \| 2\.00 \| 3\.50 \| 20\.00 \| 22\.00 \| three \|\n/);
  assert.match(text, /Rule before → after: reference disagreement → agrees†\./);
  assert.match(text, /Rule before → after: agrees → agrees\./);
  // Without a mark there is no footnote, and a run with no group says so.
  const none = formatReport(result([plain]));
  assert.doesNotMatch(none, /† within the tolerance/);
  assert.match(none, /No tile is disputed in this run\.\n\nThe tile rule changed no verdict from the rule before it/);
  // A model that differs through a group is not marked, and the group still shows.
  const differs = formatReport(result([model('Glass', 'differs', { verdict: throughGroup('differs'), before: { overall: 'reference disagreement', perReference: {}, note: '' } })]));
  assert.match(differs, /\| Glass \| 2 \| 1 \| 2\.5 % \| three ×1 \| reference disagreement → differs \|/);
  assert.doesNotMatch(differs, /differs†/);
});

test('an unsteady engine\'s further pictures, their hashes and every pair of pictures are in the model\'s section', () => {
  assert.deepEqual(pictureIds('babylon-webgpu', 3), ['babylon-webgpu', 'babylon-webgpu#2', 'babylon-webgpu#3']);
  assert.deepEqual(pictureIds('zorza', 0), []);
  const m = model('Ior', 'differs', { unsteady: [{ engine: 'babylon-webgpu', seen: 'two pictures in two runs' }] });
  const shots = 'bench/.shots/run-quality/Ior';
  m.engines['babylon-webgpu'] = {
    ...m.engines['babylon-webgpu'], hash: 'a'.repeat(64),
    more: [{ shot: `${shots}/babylon-webgpu-2.png`, hash: 'b'.repeat(64), meanLuma: 14.12, litFraction: 0.3, attempts: 1 }, { shot: `${shots}/babylon-webgpu-3.png`, hash: 'a'.repeat(64), meanLuma: 14.16, litFraction: 0.3, attempts: 2 }],
  };
  m.comparisons[pairKey('zorza', 'babylon-webgpu#2')] = comparison(3.5, 7, `${shots}/diff-zorza-babylon-webgpu-2.png`);
  m.comparisons[pairKey('three-webgpu', 'babylon-webgpu#2')] = comparison(2.5, 21, `${shots}/diff-three-webgpu-babylon-webgpu-2.png`);
  const text = formatReport(result([m]));
  assert.match(text, /Unsteady in babylon-webgpu \(two pictures in two runs\): launched 3 time\(s\) in this run\./);
  assert.match(text, /- babylon-webgpu: picture \[.*babylon-webgpu\.png\]\(.*\), hash aaaaaaaaaaaa, mean luminance 31\.3/);
  assert.match(text, /  - launch 2: picture \[.*babylon-webgpu-2\.png\]\(\.\.\/\.\.\/bench\/\.shots\/run-quality\/Ior\/babylon-webgpu-2\.png\), hash bbbbbbbbbbbb, mean luminance 14\.1, 30\.0 % lit\n  - launch 3: .*hash aaaaaaaaaaaa, .*after 1 failed launch\(es\)/);
  // The first pictures' pairs first, then the further ones.
  const pairsShown = text.split('\n').filter((l) => l.startsWith('| ') && / vs /.test(l.split(' | ')[0])).map((l) => l.split(' | ')[0].slice(2));
  assert.deepEqual(pairsShown, ['zorza vs three', 'zorza vs babylon', 'three vs babylon', 'zorza vs babylon#2', 'three vs babylon#2']);
});

test('the reference pictures that changed since --previous are listed, or why they were not compared', () => {
  const now = result([model('A', 'agrees'), model('B', 'agrees'), model('C', 'agrees')]);
  const then = result([model('A', 'agrees'), model('B', 'agrees')]);
  now.meta.versions['@babylonjs/loaders'] = then.meta.versions['@babylonjs/loaders'] = '9.38.0';
  then.meta.name = 'old';
  for (const r of [now, then]) for (const m of r.models) for (const e of QUALITY_ENGINES) m.engines[e].hash = `${m.name}-${e}`;
  now.models[1].engines['babylon-webgpu'].hash = 'B-new';
  now.models[1].engines['babylon-webgpu'].more = [{ shot: 'x.png', hash: 'B-babylon-webgpu', meanLuma: 1, litFraction: 1, attempts: 1 }];
  // Zorza's pictures are never compared, however they changed.
  now.models[0].engines.zorza.hash = 'changed';
  const recorded = async (m: ModelResult, e: string): Promise<string[]> => [m.engines[e].hash as string];
  return (async () => {
    const p = await comparePrevious(now, then, recorded);
    assert.deepEqual([p.run, p.comparable, p.compared, p.differences, p.also], ['old', true, 4, [], []]);
    assert.deepEqual(p.changed, [{ model: 'B', engine: 'babylon-webgpu', before: ['B-babylon-webgpu'], after: ['B-babylon-webgpu', 'B-new'] }]);
    now.previous = p;
    const text = formatReport(now);
    assert.match(text, /## Reference pictures against run old\n\n1 of the 4 reference picture\(s\) drawn in both runs differ from run old \(2026-01-02T03-04-05\)\. Pictures are compared by the SHA-256 of their RGB bytes; Zorza's change with the engine and are not compared\. .*launches the engine 3 times for it\.\n\n\| model \| engine \| before \| now \|\n\|---\|---\|---\|---\|\n\| B \| babylon-webgpu \| B-babylon-we \| B-babylon-we B-new \|/);
    // Another browser is said, not refused; another loader version, commit or size is refused.
    then.meta.chrome = 'Chrome/157';
    assert.deepEqual((await comparePrevious(now, then, recorded)).also, ['browser Chrome/157, not Chrome/158.0.0.0']);
    then.meta.versions.three = '0.186.0';
    then.meta.size = { width: 640, height: 480 };
    const refused = await comparePrevious(now, then, recorded);
    assert.deepEqual([refused.comparable, refused.compared, refused.changed], [false, 0, []]);
    assert.deepEqual(refused.differences, ['three 0.186.0, not 0.187.0', 'size 640x480, not 1280x960']);
    now.previous = refused;
    assert.match(formatReport(now), /Not compared: run old \(2026-01-02T03-04-05\) differs in three 0\.186\.0, not 0\.187\.0; size 640x480, not 1280x960, so its reference pictures need not repeat\./);
  })();
});

test('a picture\'s hash is of its RGB bytes', () => {
  const a = { width: 2, height: 1, rgb: Uint8Array.from([1, 2, 3, 4, 5, 6]) };
  assert.equal(pictureHash(a), '7192385c3c0605de55bb9476ce1d90748190ecb32a8eed7f5207b30cf6a1fe89');
  assert.equal(pictureHash({ ...a, rgb: Uint8Array.from(a.rgb) }), pictureHash(a));
  assert.notEqual(pictureHash({ ...a, rgb: Uint8Array.from([1, 2, 3, 4, 5, 7]) }), pictureHash(a));
});

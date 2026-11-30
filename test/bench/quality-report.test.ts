// The quality suite's report (bench/quality/report.ts), the reading of the
// packer's output (suite.ts parsePackOutput) and the model list's own rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONDITIONS, NOT_EQUALISED, formatReport, groupWarnings, pairKey, tableCell, type Comparison, type ModelResult, type QualityResult } from '../../bench/quality/report.ts';
import { MIN_SAMPLE, deriveTolerance, summarise, type Verdict } from '../../bench/quality/verdict.ts';
import { ASSETS_COMMIT, MODELS } from '../../bench/quality/models.ts';
import { QUALITY_ENGINES, parsePackOutput } from '../../bench/quality/suite.ts';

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
  assert.match(text, /Engine tree hash abc123 \(src\/ \+ shaders\/ \+ tools\/pack\/\)\. Versions: three 0\.187\.0, @babylonjs\/core 9\.38\.0\./);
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

test('an animated model\'s section names the clip and the moment', () => {
  const m = model('Walker', 'agrees');
  m.scene!.animation = { indices: [0], names: ['Walk'], duration: 2, time: 0.7 };
  assert.match(formatReport(result([m])), /Animation 'Walk' at 0\.700 s of 2\.000 s\./);
});

test('the model list keeps its own rules', () => {
  assert.match(ASSETS_COMMIT, /^[0-9a-f]{40}$/);
  assert.ok(MODELS.length >= 25 && MODELS.length <= 45, `${MODELS.length} models`);
  assert.equal(new Set(MODELS.map((m) => m.name)).size, MODELS.length, 'names are unique');
  for (const m of MODELS) {
    // A name is a folder, a file and part of a URL and of shell words in bench/fetch-models.sh.
    assert.match(m.name, /^[A-Za-z0-9]+$/, m.name);
    assert.ok(m.reason.length > 20, `${m.name} says why it is in the set`);
    // The noise floor is read from still pictures only: an animation adds each engine's sampler to the difference.
    if (m.calibration) assert.ok(m.animation === undefined && m.time === undefined, `${m.name} is a calibration model with an animation`);
    // A GLB assembled from a .gltf is the one other container fetch-models.sh knows.
    assert.ok(m.container === undefined || m.container === 'gltf', `${m.name}: container ${m.container}`);
  }
  assert.ok(MODELS.filter((m) => m.calibration).length >= MIN_SAMPLE, 'enough calibration models for a tolerance');
  const features = new Set(MODELS.map((m) => m.feature));
  for (const f of ['metallic-roughness', 'normal maps', 'texture coordinates and samplers', 'alpha modes', 'emissive strength', 'unlit', 'texture transform',
    'vertex colours', 'clearcoat', 'transmission', 'volume', 'ior', 'scale and orientation', 'node animation', 'skinning', 'morph targets', 'multiple UV sets', 'instancing']) {
    assert.ok(features.has(f as never), `no model for ${f}`);
  }
});

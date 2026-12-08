import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeLookFrame, judgeRenderFrame, SPREAD_LABEL, verdictLabel } from '../../bench/quality/look-parity.ts';
import type { Picture } from '../../bench/quality/metrics.ts';

const picture = (value: number): Picture => ({ width: 96, height: 96, rgb: new Uint8Array(96 * 96 * 3).fill(value) });

test('look parity assesses Zorza only when both references agree', () => {
  const reference = picture(128);
  assert.equal(judgeRenderFrame(picture(132), reference, picture(129)).verdict, 'agrees');
  assert.equal(judgeRenderFrame(picture(150), reference, picture(129)).verdict, 'differs');
  assert.equal(judgeRenderFrame(picture(128), reference, picture(0)).verdict, 'no picture');
  assert.equal(judgeRenderFrame(null, reference, picture(129)).verdict, 'no picture');
});

test('a disputed reference tile cannot qualify the render parity gate', () => {
  const three = picture(128), babylon = picture(128);
  for (let y = 0; y < 32; y++) babylon.rgb.fill(154, y * 96 * 3, (y * 96 + 32) * 3);
  const result = judgeRenderFrame(three, three, babylon);
  assert.equal(result.verdict, 'reference disagreement');
  assert.ok(result.distances.references!.mean < 6.17);
  assert.ok(result.distances.references!.local > 18.46);
});

/** A 96 × 96 picture of one value, with the 32 × 32 tiles named by [column, row] set to others. */
function tiled(value: number, tiles: readonly (readonly [column: number, row: number, value: number])[] = []): Picture {
  const p = picture(value);
  for (const [column, row, v] of tiles) {
    for (let y = row * 32; y < row * 32 + 32; y++) p.rgb.fill(v, (y * 96 + column * 32) * 3, (y * 96 + column * 32 + 32) * 3);
  }
  return p;
}

test('references that agree leave the look verdict as the ordinary judge gives it', () => {
  const three = picture(128), babylon = picture(129);
  for (const zorza of [picture(132), picture(150), null]) {
    const look = judgeLookFrame(zorza, three, babylon);
    assert.deepEqual(look, judgeRenderFrame(zorza, three, babylon));
    assert.equal(look.spread, undefined);
    assert.equal(verdictLabel(look), look.verdict);
  }
  assert.equal(judgeLookFrame(picture(128), three, picture(0)).verdict, 'no picture', 'a missing reference still leaves the frame unjudged');
});

test('references apart on the mean judge Zorza by their own difference there, and the pass is labelled', () => {
  // 8 apart everywhere: above the mean limit of 6.17, below the local limit of 18.46.
  const three = picture(128), babylon = picture(136);
  assert.equal(judgeRenderFrame(picture(132), three, babylon).verdict, 'reference disagreement', 'the controls\' judge is unchanged');

  const between = judgeLookFrame(picture(132), three, babylon);
  assert.equal(between.verdict, 'agrees');
  assert.deepEqual(between.spread, ['mean']);
  assert.equal(verdictLabel(between), `agrees, ${SPREAD_LABEL} (mean)`);
  assert.notEqual(verdictLabel(between), 'agrees', 'never printed as a plain pass');
  // The note carries all three differences.
  assert.match(between.note, /three\.js and Babylon\.js differ by mean 8\.00, local 8\.00/);
  assert.match(between.note, /the candidate differs from three\.js by mean 4\.00, local 4\.00 and from Babylon\.js by mean 4\.00, local 4\.00/);
  assert.deepEqual(between.distances, { three: { mean: 4, local: 4 }, babylon: { mean: 4, local: 4 }, references: { mean: 8, local: 8 } });

  // On a reference exactly: as far from the other as the references are from each other, which is the bound.
  assert.equal(judgeLookFrame(picture(136), three, babylon).verdict, 'agrees');

  // Outside one reference: 10 from three.js where the references are 8 apart, though 2 from Babylon.js.
  const beyond = judgeLookFrame(picture(138), three, babylon);
  assert.equal(beyond.verdict, 'differs');
  assert.deepEqual(beyond.spread, ['mean']);
  assert.equal(verdictLabel(beyond), "differs, judged by the references' spread (mean)");
  assert.match(beyond.note, /the mean against three\.js is 10\.00, above the references' 8\.00/);
  assert.match(beyond.note, /three\.js and Babylon\.js differ by mean 8\.00.*from three\.js by mean 10\.00.*from Babylon\.js by mean 2\.00/);
  assert.equal(judgeLookFrame(picture(120), three, babylon).verdict, 'differs', '16 from Babylon.js');

  // The local measure keeps its fixed limit, which the references meet: one tile 24 from three.js fails, the mean aside.
  const patch = judgeLookFrame(tiled(128, [[1, 1, 152]]), three, babylon);
  assert.equal(patch.verdict, 'differs');
  assert.match(patch.note, /the tile at \(32, 32\) against three\.js is 24\.00, above the limit 18\.46, where the references agree/);

  assert.equal(judgeLookFrame(null, three, babylon).verdict, 'no picture');
  assert.equal(judgeLookFrame(picture(0), three, babylon).verdict, 'no picture');
});

test('a tile the references dispute is judged by their difference on it, and the other tiles by the fixed limit', () => {
  // One tile 26 apart: above the local limit, and the mean (26 / 9) below its own.
  const three = picture(128), babylon = tiled(128, [[0, 0, 154]]);
  assert.equal(judgeRenderFrame(three, three, babylon).verdict, 'reference disagreement');

  const same = judgeLookFrame(three, three, babylon);
  assert.equal(same.verdict, 'agrees');
  assert.deepEqual(same.spread, ['local']);
  assert.equal(verdictLabel(same), `agrees, ${SPREAD_LABEL} (local)`);
  assert.equal(judgeLookFrame(tiled(128, [[0, 0, 141]]), three, babylon).verdict, 'agrees', 'between the two on the disputed tile');

  const past = judgeLookFrame(tiled(128, [[0, 0, 160]]), three, babylon);
  assert.equal(past.verdict, 'differs');
  assert.match(past.note, /the tile at \(0, 0\) against three\.js is 32\.00, above the references' 26\.00 there/);

  // 20 off on a tile where the references agree: below their 26 on the disputed tile, and still a miss.
  const elsewhere = judgeLookFrame(tiled(128, [[2, 2, 148]]), three, babylon);
  assert.equal(elsewhere.verdict, 'differs');
  assert.deepEqual(elsewhere.spread, ['local']);
  assert.ok(elsewhere.distances.three!.local < elsewhere.distances.references!.local);
  assert.match(elsewhere.note, /the tile at \(64, 64\) against three\.js is 20\.00, above the limit 18\.46, where the references agree/);
});

test('multi-engine look parity shares reference captures for each scene and effect control', async t => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runRenderParity } = await import('../../bench/quality/render-suite.ts');
  const dir = await mkdtemp(join(tmpdir(), 'zorza-look-parity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launches: string[] = [];
  const result = await runRenderParity({
    name: 'looks', root: dir, benchDir: dir, scenes: ['anchors', 'shadows', 'post'], width: 96, height: 96, retries: 0,
    candidates: ['zorza', 'three-webgl'], candidateHashes: { zorza: 'a', 'three-webgl': 'b' }, versions: {},
    helpers: {
      startServer: async () => ({ port: 1, close: async () => {} }),
      launchChrome: async () => ({ version: 'test' }), closeChrome: async () => {},
      pageUrl: (engine, scene) => `${engine}/${scene}`, waitReady: async () => {}, checkHealth: async () => ({}),
      openPage: async (_browser, url) => {
        launches.push(url);
        const [engine] = url.split('/');
        return {
          evaluate: async <T>() => undefined as T,
          send: async () => ({ data: Buffer.from([engine === 'three-webgl' ? 200 : 128]).toString('base64') }),
        };
      },
      decodePng: bytes => picture(bytes[0]),
    },
  });
  assert.deepEqual(result, { passed: false, cells: 18 });
  const variants = ['anchors', 'shadows', 'shadows:shadows=0', 'post', 'post:bloom=0&dof=0', 'post:bloom=0&dof=1', 'post:bloom=1&dof=0'];
  assert.deepEqual(launches.sort(), ['babylon-webgpu', 'three-webgl', 'three-webgpu', 'zorza']
    .flatMap(engine => variants.map(variant => `${engine}/${variant}`)).sort());
  const report = async (engine: string) => JSON.parse(await readFile(join(dir, '.runs/looks/look-parity', `report-${engine}.json`), 'utf8'));
  const first = await report('zorza'), second = await report('three-webgl');
  assert.equal(first.cells[0].verdict, 'agrees'); assert.equal(second.cells[0].verdict, 'differs');
  assert.equal(first.engineHash, 'a'); assert.equal(second.engineHash, 'b');
  assert.equal(first.cells[0].images['three-webgpu'], second.cells[0].images['three-webgpu']);
  assert.equal(first.cells[3].controlImages['three-webgpu'], second.cells[3].controlImages['three-webgpu']);
  assert.ok(first.cells[3].controlImages.zorza.includes('shadows_shadows_0/'));
  assert.deepEqual(Object.keys(first.cells[6].controls), ['off', 'bloom', 'dof']);
  assert.equal(first.cells[6].controls.dof['babylon-webgpu'], second.cells[6].controls.dof['babylon-webgpu']);
  assert.ok(second.cells[6].controls.dof['three-webgl'].includes('post_bloom_0_dof_1/'));
});

test('the look-parity report labels a frame that passed within the references\' spread and prints its three differences', async t => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runRenderParity } = await import('../../bench/quality/render-suite.ts');
  const dir = await mkdtemp(join(tmpdir(), 'zorza-look-spread-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The references 8 apart everywhere; Zorza between them, three.js WebGL 10 past Babylon.js.
  const values: Record<string, number> = { zorza: 132, 'three-webgl': 146, 'three-webgpu': 128, 'babylon-webgpu': 136 };
  const result = await runRenderParity({
    name: 'spread', root: dir, benchDir: dir, scenes: ['static10k'], width: 96, height: 96, retries: 0,
    candidates: ['zorza', 'three-webgl'], candidateHashes: { zorza: 'a', 'three-webgl': 'b' }, versions: {},
    helpers: {
      startServer: async () => ({ port: 1, close: async () => {} }),
      launchChrome: async () => ({ version: 'test' }), closeChrome: async () => {},
      pageUrl: (engine, scene) => `${engine}/${scene}`, waitReady: async () => {}, checkHealth: async () => ({}),
      openPage: async (_browser, url) => ({
        evaluate: async <T>() => undefined as T,
        send: async () => ({ data: Buffer.from([values[url.split('/')[0]]]).toString('base64') }),
      }),
      decodePng: bytes => picture(bytes[0]),
    },
  });
  assert.deepEqual(result, { passed: false, cells: 6 }, 'the candidate outside the spread fails the run');
  const base = join(dir, '.runs/spread/look-parity');
  const within = JSON.parse(await readFile(join(base, 'report-zorza.json'), 'utf8'));
  assert.equal(within.passed, true);
  assert.equal(within.withinSpread, 3);
  for (const cell of within.cells) {
    assert.equal(cell.verdict, 'agrees');
    assert.deepEqual(cell.spread, ['mean']);
    assert.deepEqual(cell.distances, { three: { mean: 4, local: 4 }, babylon: { mean: 4, local: 4 }, references: { mean: 8, local: 8 } });
  }
  const text = await readFile(join(base, 'report-zorza.md'), 'utf8');
  assert.match(text, /\| static10k \| 60 \| 4\.00 \/ 4\.00 \| 4\.00 \/ 4\.00 \| 8\.00 \/ 8\.00 \| agrees, within the references' spread \(mean\) \|/);
  assert.doesNotMatch(text, /\| agrees \|/);
  assert.match(text, /- static10k frame 60: within the references' spread \(mean\): three\.js and Babylon\.js differ by mean 8\.00/);

  const outside = JSON.parse(await readFile(join(base, 'report-three-webgl.json'), 'utf8'));
  assert.equal(outside.passed, false);
  assert.equal(outside.withinSpread, 0);
  assert.equal(outside.cells[0].verdict, 'differs');
  assert.deepEqual(outside.cells[0].spread, ['mean']);
  assert.match(await readFile(join(base, 'report-three-webgl.md'), 'utf8'), /\| differs, judged by the references' spread \(mean\) \|/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeRenderFrame } from '../../bench/quality/look-parity.ts';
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

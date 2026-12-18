// The per-axis half of attachments (scene/attachments-stretch.ts) loads with a scene
// that has a stretch store, in the round of the scene methods (engine-scene.ts), so a scene with per-axis scale waits
// for no import round more than before, and a scene without it downloads neither. Each page runs in a fresh Node
// process on a fake WebGPU device and on a fake WebGL 2 context (test/tools/first-frame-run.ts records its rounds).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Rounds = readonly (readonly string[])[];

const RUN = fileURLToPath(new URL('../tools/first-frame-run.ts', import.meta.url));
const data = mkdtempSync(join(tmpdir(), 'zorza-stretch-loading-'));
after(() => rmSync(data, { recursive: true, force: true }));

const HALVES = ['src/scene/attachments-stretch.ts'];

/** A page that builds a scene of a quad with `statics` and `options`, attaches a child, and draws one frame. */
function page(name: string, statics: string, options: string, material = "{ name: 'paint' }"): string {
  const file = join(data, `${name}.mjs`);
  writeFileSync(file, `import { buildMesh, createEngine } from 'zorzajs';
async function main() {
  const canvas = document.querySelector('canvas');
  const engine = await createEngine(canvas);
  const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
  const ground = buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] });
  const scene = await engine.createScene({ meshes: [${name === 'mesh' ? '{ ...quad, stretch: true }' : 'quad'}, ground], materials: [${material}], statics: ${statics} }, ${options});
  const parent = scene.add(0), child = scene.add(0);
  child.position.x = 1;
  child.parent = parent;
  engine.frame(scene, engine.createCamera(), performance.now());
}
export const done = main();
`);
  return file;
}

function rounds(file: string, backend: string): Promise<Rounds> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUN, file, backend, data], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
    child.on('error', reject);
    child.on('close', (status) => {
      const last = stdout.trim().split('\n').at(-1) ?? '';
      if (status !== 0 || !last.startsWith('{')) reject(new Error(`${file} on ${backend} exited ${status}:\n${stderr || stdout}`));
      else resolve((JSON.parse(last) as { rounds: Rounds }).rounds);
    });
  });
}

const roundOf = (r: Rounds, module: string): number => r.findIndex((round) => round.includes(module));

/** Each page, and the backends whose scene gets a stretch store (render/stretch-plan.ts): those load the half. */
const PAGES: Record<string, { file: string; stretched: readonly string[] }> = {
  plain: { file: page('plain', '[{ mesh: 1 }]', '{}'), stretched: [] },
  'MeshDesc.stretch': { file: page('mesh', '[{ mesh: 1 }]', '{}'), stretched: ['webgpu', 'webgl2'] },
  'SceneOptions.stretch': { file: page('option', '[{ mesh: 1 }]', '{ stretch: true }'), stretched: ['webgpu', 'webgl2'] },
  // A floor with scale [10, 1, 10]: on WebGPU its statics draw from the static world, and the dynamic set has no store.
  'a static with a per-axis scale': { file: page('axes', '[{ mesh: 1, scale: [10, 1, 10] }]', '{}'), stretched: ['webgl2'] },
  'a static with a negative scale': { file: page('mirror', '[{ mesh: 1, scale: -1 }]', '{}'), stretched: ['webgl2'] },
  'an editable scene with a static with a per-axis scale': { file: page('editable', '[{ mesh: 1, scale: [10, 1, 10] }]', '{ editable: true }'), stretched: ['webgl2'] },
  // A static that reads render targets spawns into the dynamic set on WebGPU too, with its per-axis scale.
  'a glass static with a per-axis scale': {
    file: page('glass', '[{ mesh: 1, scale: [10, 1, 10] }]', '{}', "{ name: 'glass', glass: { transmissionFactor: 1 } }"), stretched: ['webgpu', 'webgl2'],
  },
};

for (const backend of ['webgpu', 'webgl2']) {
  test(`${backend}: the per-axis half loads with the scene methods for a scene that gets a stretch store, and never without`, async () => {
    const results = await Promise.all(Object.entries(PAGES).map(async ([name, { file, stretched }]) => [name, stretched, await rounds(file, backend)] as const));
    for (const [name, stretched, r] of results) {
      const scene = roundOf(r, 'src/engine-scene.ts');
      assert.ok(scene >= 0, `${name}: the page loads the scene methods (${JSON.stringify(r)})`);
      for (const half of HALVES) {
        if (!stretched.includes(backend)) assert.equal(roundOf(r, half), -1, `${name} loads ${half}: ${JSON.stringify(r)}`);
        else assert.equal(roundOf(r, half), scene, `${name}: ${half} in the round of engine-scene.ts: ${JSON.stringify(r)}`);
      }
    }
  });
}

test('a per-axis half that fails to load rejects createScene with the error of the import, and the scene leaves nothing behind', async () => {
  const probe = fileURLToPath(new URL('./stretch-load-fail-probe.ts', import.meta.url));
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [probe], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
    child.on('error', reject);
    child.on('close', (status) => (status === 0 ? resolve(stdout.trim().split('\n').at(-1) ?? '') : reject(new Error(stderr || stdout))));
  });
  const { message, before, after } = JSON.parse(out) as { message: string; before: number; after: number };
  assert.equal(message, 'the per-axis half did not load');
  assert.equal(after, before, 'the GPU objects of the scene that failed were released');
});

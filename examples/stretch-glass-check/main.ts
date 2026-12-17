// A glass or volume-faded static placed with a mirrored or per-axis scale: the game's own instances of its mesh take
// such a scale only once SceneOptions.stretch lists the mesh, with the same refusal on both backends, and every scene
// draws without GPU errors.
import { createEngine, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const pane = buildMesh({ name: 'pane', material: 1, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
  indices: [0, 1, 2, 0, 2, 3] });
const wall = buildMesh({ name: 'wall', material: 0, positions: [-4, -3, 0, 4, -3, 0, 4, 3, 0, -4, 3, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
  indices: [0, 1, 2, 0, 2, 3] });
const volume = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0] as [number, number, number], halfSize: [1, 1, 1] as [number, number, number],
  medium: { scattering: [0, 0, 0] as [number, number, number], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
};
const READERS = [
  ['glass', { baseColorFactor: [1, 1, 1, 1] as [number, number, number, number], glass: { transmissionFactor: 1, thicknessFactor: 0.05 } }, {}],
  ['volume-faded', { unlit: true, alphaMode: 'blend' as const, baseColorFactor: [0, 0, 0.8, 0.6] as [number, number, number, number], volumeFade: true },
    { volumes: [volume] }],
] as const;
const REFUSAL = /^setScale: .* on an instance of mesh 0 \(pane\): unequal or negative components need the mesh listed in SceneOptions\.stretch$/;

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const refusals: string[] = [];
  const canvas = document.createElement('canvas');
  canvas.width = 96; canvas.height = 64;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  try {
    const camera = engine.createCamera({ near: 0.05, fovY: Math.PI / 3 });
    lookAt(camera, 0, 0, 6, 0, 0, 0);
    for (const [reader, material, options] of READERS) {
      for (const scale of [-1, [1, 2, 1]] as const) {
        for (const listed of [false, true]) {
          const what = `${reader} static at scale ${JSON.stringify(scale)}${listed ? ', mesh listed' : ''}`;
          const scene = await engine.createScene({
            textures: [],
            materials: [{ unlit: true, baseColorFactor: [0.1, 0.3, 0.2, 1] }, material],
            meshes: [pane, wall],
            statics: [{ mesh: 0, position: [-1.5, 0, 1], scale }, { mesh: 1, position: [0, 0, -1] }],
          }, { ...options, ...(listed ? { stretch: ['pane'] } : {}) });
          const plain = scene.spawn(0, { position: [1.5, 0, 1] });
          const tries: [string, () => void][] = [
            ['spawn mirrored', () => scene.spawn(0, { position: [1.5, 1, 1], scale: -1 })],
            ['spawn per-axis', () => scene.spawn(0, { position: [1.5, -1, 1], scale: [1, 2, 1] })],
            ['setScale', () => scene.setScale(plain, 1, 2, 1)],
          ];
          for (const [call, run] of tries) {
            let error: unknown = null;
            try { run(); } catch (e) { error = e; }
            const message = error instanceof Error ? error.message : '';
            if (!listed && error instanceof Error) refusals.push(`${error.name}: ${message}`);
            check(`${what}: ${call} ${listed ? 'accepted' : 'refused'}`,
              listed ? error === null : error instanceof Error && error.name === 'EngineError' && REFUSAL.test(message), { message });
          }
          let errors = 0;
          const draw = () => { engine.frame(scene, camera, harness.frame * 17); harness.frame++; errors += engine.stats.gpuErrors + engine.stats.lateCompiles; };
          draw(); draw();
          // GPU errors arrive asynchronously: wait, draw again and count them before judging.
          for (let i = 0; i < 2; i++) { await new Promise(r => setTimeout(r, 100)); draw(); }
          check(`${what}: drawn without GPU errors`, errors === 0, { errors });
          scene.destroy();
        }
      }
    }
  } finally { engine.destroy(); canvas.remove(); }
  harness.stats.refusals = [...new Set(refusals.map(r => r.replace(/\(.*?\) on/, '(…) on')))];
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));

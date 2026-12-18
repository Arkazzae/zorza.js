// A glass or volume-faded static placed with a mirrored or per-axis scale: the game's own instances of its mesh take
// such a scale only once the mesh has stretch: true, with the same refusal on both backends, and every scene
// draws without GPU errors.
import { createEngine, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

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
  ['glass', { color: [1, 1, 1] as [number, number, number], glass: { transmission: 1, thickness: 0.05 } }, {}],
  ['volume-faded', { unlit: true, alphaMode: 'blend' as const, color: [0, 0, 0.8] as [number, number, number], alpha: 0.6, volumeFade: true },
    { volumes: [volume] }],
] as const;
const REFUSAL = /^setScale: .* on an instance of mesh 0 \(pane\): unequal or negative components need stretch: true on the mesh$/;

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
            materials: [{ unlit: true, color: [0.1, 0.3, 0.2] }, material],
            meshes: [{ ...pane, stretch: listed }, wall],
            statics: [{ mesh: 0, position: [-1.5, 0, 1], scale }, { mesh: 1, position: [0, 0, -1] }],
          }, options);
          const plain = scene.add(0, { position: [1.5, 0, 1] });
          const tries: [string, () => void][] = [
            ['spawn mirrored', () => scene.add(0, { position: [1.5, 1, 1], scale: -1 })],
            ['spawn per-axis', () => scene.add(0, { position: [1.5, -1, 1], scale: [1, 2, 1] })],
            ['setScale', () => plain.scale.set(1, 2, 1)],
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

    // The primary UV moves between black and white. The secondary stream always samples white.
    // Compare each glass channel against both controls on the same renderer and canvas.
    const coords = new Float32Array(pane.vertexCount * 2);
    for (let i = 0; i < coords.length; i += 2) { coords[i] = 0.75; coords[i + 1] = 0.5; }
    const image = { width: 2, height: 1, data: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]) };
    for (const slot of ['transmission', 'thickness'] as const) {
      const values: number[] = [];
      for (const secondary of [false, true]) {
        const glass = slot === 'transmission' ? { transmission: 1, transmissionTexture: 0 }
          : { transmission: 1, thickness: 1, thicknessTexture: 0, attenuationDistance: 1, attenuationColor: '#160000' };
        const scene = await engine.createScene({
          textures: [{ usage: 'transmission', colorSpace: 'linear', image }],
          materials: [{ unlit: true, color: [1, 1, 1] }, { roughness: 0, glass, secondaryUv: secondary ? [slot] : [] }],
          meshes: [{ ...pane, secondaryUv: new Uint8Array(coords.buffer) }, wall],
          statics: [{ mesh: 1, position: [0, 0, -1] }],
        });
        const panel = scene.add(0, { position: [0, 0, 1] });
        panel.uvScale.set(0, 0);
        for (const u of [0.25, 0.75]) {
          panel.uvOffset.set(u, 0.5);
          engine.frame(scene, camera, harness.frame++ * 17);
          const pixels = readCanvas(canvas);
          values.push(pixels[((canvas.height >> 1) * canvas.width + (canvas.width >> 1)) * 4]);
        }
        scene.destroy();
      }
      const [left, right, first, second] = values;
      check(`glass ${slot} uses its own UV stream`,
        Math.abs(left - right) > 40 && Math.abs(first - right) <= 2 && Math.abs(second - right) <= 2,
        { left, right, first, second });
    }
  } finally { engine.destroy(); canvas.remove(); }
  harness.stats.refusals = [...new Set(refusals.map(r => r.replace(/\(.*?\) on/, '(…) on')))];
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));

import { buildMesh, createEngine, lookAt } from '../../src/engine.ts';
import { fail, harness } from '../lifecycle/harness.ts';
import { albedo, elevation, ridge, terrainContent } from './ridge.ts';

async function main() {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const engine = await createEngine(document.querySelector('canvas')!, { backend, tier: 'medium' });
  const mesh = buildMesh(ridge(elevation()));
  const scene = await engine.createScene(terrainContent([mesh], albedo(), true, true));
  scene.spawn(0);
  scene.clearColor.set([0.24, 0.36, 0.48]);
  const camera = engine.createCamera({ fovY: 0.71, near: 0.1 });
  function render(now: number) {
    const p = Math.sin(now / 5800);
    lookAt(camera, 3.4 * p, 2.9 + p, 10.1 + 1.7 * p, 0, 1.9, -3);
    engine.frame(scene, camera, now);
    harness.ready = true;
    harness.frame++;
    harness.stats = { backend, triangles: engine.stats.triangles, draws: engine.stats.drawCalls };
    requestAnimationFrame(render);
  }
  requestAnimationFrame(render);
}
main().catch(e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));

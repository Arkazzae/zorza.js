// A white ridge seen almost edge-on. Height changes the silhouette. No material hooks or normal maps.
import { buildMesh, plane, tessellate } from '../../src/asset/geometry.ts';
import { createEngine } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

async function main(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const canvas = document.createElement('canvas');
  const w = canvas.width = 320, h = canvas.height = 192;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const camera = engine.createCamera();
    camera.projection = 'orthographic';
    camera.height = 3; camera.near = 0.1; camera.far = 15;
    lookAt(camera, 0, -4, 1, 0, 0, 0);
    const ridge = { name: 'ridge', ...plane(3, 2) };
    let time = 0;
    async function draw(levels: number, scale: number) {
      const start = performance.now();
      const mesh = buildMesh(tessellate(ridge, {
        levels, displacement: { width: 5, height: 1, data: Uint8Array.of(0, 0, 255, 0, 0), scale, reference: 0 },
      }));
      const buildMs = performance.now() - start;
      const scene = await engine.createScene({
        meshes: [mesh], materials: [{ name: 'chalk', unlit: true }], statics: [{ mesh: 0, position: [0, 0, 0] }],
      });
      scene.clearColor.fill(0);
      engine.frame(scene, camera, time += 16);
      engine.frame(scene, camera, time += 16);
      const pixels = readCanvas(canvas);
      const { bufferBytes, triangles, gpuErrors, lateCompiles } = engine.stats;
      check(`level ${levels} lift ${scale}`, gpuErrors === 0 && lateCompiles === 0 && triangles === 2 * 4 ** levels,
        { bufferBytes, triangles, buildMs, gpuErrors, lateCompiles });
      scene.destroy();
      return pixels;
    }
    const coarse = await draw(0, 0.8), flat = await draw(4, 0), raised = await draw(4, 0.8);
    const control = diffImages(coarse, flat, w);
    check('subdivision alone preserves coverage', control.pixels === 0, control);
    const change = diffImages(coarse, raised, w);
    let centre = 0, outside = 0;
    for (let y = 0; y < h; y++) {
      const pixel = (y * w + w / 2) * 4;
      if (raised[pixel] > 128 && coarse[pixel] < 128) centre++;
      if (raised[pixel + 80 * 4] !== coarse[pixel + 80 * 4]) outside++;
    }
    check('ridge profile changes locally', centre >= 24 && outside === 0 && change.pixels > 1000, { centre, outside, ...change });
  } finally { engine.destroy(); }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch((e: unknown) => fail(e instanceof Error ? e.message + '\n' + e.stack : String(e)));

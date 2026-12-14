// A white ridge seen almost edge-on. Height changes the silhouette. No material hooks or normal maps.
import { buildMesh, createTessellationController, plane, tessellate } from '../../src/asset/geometry.ts';
import { createEngine } from '../../src/engine.ts';
import { lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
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

    // Exercise publication of a complete replacement on both real backends. Scene creation here
    // isolates every upload and resource lifetime. Production scenes can prepare their own resource.
    const nearReference = await draw(5, 0.8);
    camera.height = 12;
    const farReference = await draw(5, 0.8);
    let builds = 0, released = 0, payload = 0, buildMs = 0, start = 0;
    const controller = createTessellationController(ridge, {
      levels: 5, maxTriangles: 2048, hysteresis: 0.08,
      displacement: { width: 5, height: 1, data: Uint8Array.of(0, 0, 255, 0, 0), scale: 0.8, reference: 0 },
      async prepare(input) {
        const mesh = buildMesh(input);
        buildMs = performance.now() - start;
        payload = mesh.vertices.byteLength + mesh.indices.byteLength;
        builds++;
        const scene = await engine.createScene({
          meshes: [mesh], materials: [{ name: 'chalk', unlit: true }], statics: [{ mesh: 0, position: [0, 0, 0] }],
        });
        scene.clearColor.fill(0);
        return scene;
      },
      release(scene) { scene.destroy(); released++; },
    });
    let far = 0, near = 0;
    const samples = [];
    function top(pixels: Uint8ClampedArray, x: number) {
      for (let y = 0; y < h; y++) if (pixels[(y * w + x) * 4] > 128) return y;
      return h;
    }
    try {
      for (const height of [3, 3.01, 6, 12, 6, 3, 12, 3]) {
        camera.height = height;
        updateCamera(camera, w, h);
        payload = buildMs = 0;
        start = performance.now();
        const changed = await controller.update({ clipFromLocal: camera.viewProj, width: w, height: h, maxEdgePixels: 7 });
        const submitted = performance.now();
        engine.frame(controller.current!, camera, time += 16);
        const frameMs = performance.now() - submitted;
        const { triangles, gpuErrors, lateCompiles, bufferBytes } = engine.stats;
        samples.push({ height, triangles, changed, buildMs, prepareMs: submitted - start, frameMs, payload, bufferBytes });
        check(`adaptive step ${samples.length}`, triangles === controller.triangles && !gpuErrors && !lateCompiles,
          { triangles, gpuErrors, lateCompiles });
        if (height === 3.01) check('near threshold jitter reuses the resource', !changed && !payload, { builds, payload });
        if (height !== 3 && height !== 12) continue;
        const reference = height === 3 ? nearReference : farReference;
        const pixels = readCanvas(canvas);
        let maxDelta = 0;
        for (let x = w / 2 - 16; x < w / 2 + 16; x++) {
          maxDelta = Math.max(maxDelta, Math.abs(top(reference, x) - top(pixels, x)));
        }
        check(`adaptive profile ${samples.length}`, maxDelta <= 3 && top(pixels, w / 2) < h, { height, triangles, maxDelta });
        if (height === 3) near = triangles;
        else far = triangles;
      }
    } finally { controller.destroy(); }
    harness.stats.adaptive = samples;
    // The camera path is fixed and subdivision runs on the CPU, so both counts are exact on either backend.
    check('orbit and teleport retire every replacement', near === 1152 && far === 72 && released === builds,
      { near, far, builds, released });
  } finally { engine.destroy(); }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch((e: unknown) => fail(e instanceof Error ? e.message + '\n' + e.stack : String(e)));

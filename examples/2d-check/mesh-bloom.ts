// WebGL 2 SDR uses a separate emission attachment. Compare against a stock
// sprite with identical coverage, both on canvas and through target readback.
import { createEngine2D, createMesh } from '../../src/2d/index.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

async function run(): Promise<void> {
  const canvas = document.querySelector('canvas')!, width = 64, height = 64;
  const forceSdr = !new URLSearchParams(location.search).has('hdr');
  const engine = await createEngine2D(canvas, {
    backend: 'webgl2', renderTargets: true, bloom: { forceSdr, strength: 0 }, onError: fail,
  });
  const gl = canvas.getContext('webgl2')!;
  engine.resize(width, height, 1);
  const camera = engine.createCamera({ x: 32, y: 32 });
  const texture = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const mesh = createMesh({
    positions: new Float32Array([16, 16, 48, 16, 48, 48, 16, 48]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    colors: new Float32Array(16), layer: 1,
  });
  const scene = engine.createScene({ shapes: [mesh], emission: true });
  scene.addSprite({ texture, x: 24, y: 24, scale: 16, emission: 4 });
  const cover = scene.addSprite({ texture, x: 16, y: 16, scale: 32, layer: 1, tint: 0 });
  await scene.ready;
  Object.assign(harness.stats, { backend: engine.backend, mode: engine.bloomMode, checks });
  check('requested bloom mode', engine.bloomMode === (forceSdr ? 'sdr' : 'hdr'), { mode: engine.bloomMode });
  async function draw(useMesh: boolean) {
    cover.visible = !useMesh;
    mesh.indexCount = useMesh ? 6 : 0;
    engine.render(scene, camera);
    const screen = readCanvas(canvas);
    const target = await engine.capture(scene, camera, { width, height });
    return [screen, target];
  }
  const center = 4 * (32 * width + 32), outside = 4 * (32 * width + 40);
  for (const [step, strength] of [1, 0, 1].entries()) {
    engine.setBloom(strength);
    for (const alpha of [0, 1, 0.5]) {
      cover.alpha = alpha;
      for (let i = 3; i < mesh.colors.length; i += 4) mesh.colors[i] = alpha;
      mesh.changed('colors');
      const reference = await draw(false), actual = await draw(true);
      for (const [i, pixels] of actual.entries()) {
        const exact = pixels.every((v, k) => v === reference[i][k]);
        const red = pixels[center], halo = pixels[outside];
        const control = alpha === 0 ? red === 255 && (strength ? halo > 0 : halo === 0) : alpha !== 1 || (red === 0 && halo === 0);
        check(`${step} ${i ? 'target' : 'canvas'} alpha ${alpha}`, exact && control, { exact, red, halo, strength });
      }
    }
  }
  const error = gl.getError();
  check('WebGL validation', error === gl.NO_ERROR, { error });
  finishChecks();
  function frame() {
    engine.render(scene, camera);
    harness.frame++;
    requestAnimationFrame(frame);
  }
  frame();
}

run().catch(error => fail(String(error)));

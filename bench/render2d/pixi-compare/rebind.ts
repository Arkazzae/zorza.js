// Functional WebGL check. Build as page.js with this directory's index.html and run tools/shot.ts in plain mode.
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { createEngine2D } from '../../../src/2d/index.ts';
import { height, sprites, spriteHeight, spriteWidth, texturePixels, width } from './fixture.ts';

async function main(): Promise<void> {
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine2D(canvas, { backend: 'webgl2', text: true, onError: fail });
  const gl = canvas.getContext('webgl2')!;
  const units = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
  Object.assign(harness.stats, { backend: engine.backend, units, checks });
  engine.resize(width, height);
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const textures = Array.from({ length: 33 }, (_, i) =>
    engine.createTexture({ width: 2, height: 2, data: texturePixels(i % 17) }));
  function make(n: number, batchTextures: boolean) {
    const items = sprites(n);
    const scene = engine.createScene({ batchTextures, picking: true, spriteCapacity: items.length, lineCapacity: 0 });
    const drawn = items.map(({ x, y, texture }) =>
      scene.addSprite({ texture: textures[texture], x, y, width: spriteWidth, height: spriteHeight }));
    return { scene, items, drawn };
  }
  const other = make(33, true);
  await other.scene.ready;
  for (const n of [16, 17]) {
    const a = make(n, true), b = make(n, false);
    await Promise.all([a.scene.ready, b.scene.ready]);
    let previous: Uint8ClampedArray | undefined;
    for (const phase of ['initial', 'reuse', 'move', 'other batch', 'replace', 'write']) {
      if (phase === 'move') for (const row of [a, b]) {
        for (let i = 0; i < row.items.length; i++) {
          row.drawn[i].x = row.items[i].x + 1;
          row.drawn[i].y = row.items[i].y;
        }
      }
      if (phase === 'other batch') engine.render(other.scene, camera);
      if (phase === 'replace') for (const row of [a, b]) {
        for (let i = 5; i < row.items.length; i += n) row.drawn[i].texture = textures[18];
      }
      if (phase === 'write') engine.writeTexture(textures[18], texturePixels(n - 1));
      // Discard all prior texture bindings. Leave unit zero active as it was after the previous submission.
      for (let i = units - 1; i >= 0; i--) {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      engine.render(a.scene, camera);
      const actual = readCanvas(canvas);
      engine.render(b.scene, camera);
      const reference = readCanvas(canvas);
      const exact = actual.every((value, i) => value === reference[i]);
      const changed = !previous || actual.some((value, i) => value !== previous![i]);
      check(n + ' ' + phase, exact && changed === (phase !== 'reuse' && phase !== 'other batch'), { exact, changed });
      previous = actual;
    }
    a.scene.destroy();
    b.scene.destroy();
  }
  const error = gl.getError();
  check('WebGL state', error === gl.NO_ERROR && !engine.stats.gpuErrors && !engine.stats.lateCompiles &&
    !engine.stats.fallbackAdapter && gl.getParameter(gl.ACTIVE_TEXTURE) === gl.TEXTURE0, { error, units });
  engine.destroy();
  finishChecks();
  function frame() { harness.frame++; requestAnimationFrame(frame); }
  frame();
}

main().catch(error => fail(String(error?.stack ?? error)));

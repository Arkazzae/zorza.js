import { createEngine2D } from '../../src/2d/index.ts';
import { check, harness, readCanvas } from '../lifecycle/harness.ts';

/** Force the presentation shader on a second canvas. Compare every byte, including alpha, before and after
 * browser composition. A capture renders to an independent sRGB attachment with the opposite row order. */
async function sample(fallback: boolean) {
  const canvas = document.createElement('canvas');
  if (fallback) canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false });
  const engine = await createEngine2D(canvas, { backend: 'webgl2', renderTargets: true });
  const gl = canvas.getContext('webgl2')! as WebGL2RenderingContext & { drawingBufferFormat?: GLenum };
  const direct = gl.drawingBufferFormat === gl.SRGB8_ALPHA8;
  const frames: Uint8Array[] = [];
  try {
    const camera = engine.createCamera({ x: 128, y: 8 });
    const scene = engine.createScene({ clearColor: [0.125, 0.25, 0.5], blendModes: ['add', 'multiply'] });
    const pixels = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) pixels.set([i, 255 - i, i ^ 85, 255], i * 4);
    const ramp = engine.createTexture({ width: 256, height: 1, data: pixels });
    for (let i = 0; i < 256; i++) pixels[4 * i + 3] = i;
    const coverage = engine.createTexture({ width: 256, height: 1, data: pixels });
    scene.addSprite({ texture: ramp, y: 0, height: 2 });
    for (const [i, blend] of (['alpha', 'alpha', 'add', 'multiply'] as const).entries()) {
      const group = scene.addGroup();
      // Keep boundaries off pixel centres on both Y axes, including at a fractional pixel ratio.
      group.y = 2 + i * 2;
      const textures = i === 1 ? [coverage, ramp] : [ramp, coverage];
      for (const texture of textures) {
        group.addSprite({ texture, height: 2, blend, alpha: texture === ramp ? 0.375 : 0.75, flipX: texture === ramp });
      }
    }
    await scene.ready;
    for (const dpr of [1, 1.5, 2, 1]) {
      engine.resize(256, 16, dpr);
      const { width, height } = canvas;
      // At DPR 1.5 every third pixel centre is exactly between nearest texels. Flipping Y for
      // capture changes interpolation rounding on software drivers. Move off the ties for the
      // cross-orientation comparison and check both unshifted images below in like orientations.
      const probe = dpr === 1.5 ? engine.createCamera({ x: 128.125, y: 8 }) : camera;
      const captured = await engine.capture(scene, probe, { width, height });
      engine.render(scene, probe);
      const { passCount, targetBytes, gpuErrors, lateCompiles } = engine.stats;
      const raw = new Uint8Array(captured.length);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      const image = readCanvas(canvas), stride = width * 4;
      const at = captured.findIndex((value, j) => value !== image[j] ||
        value !== raw[(height - 1 - Math.floor(j / stride)) * stride + j % stride] || (j % 4 === 3 && value !== 255));
      check('sRGB canvas, GL and capture agree', at < 0 && !gpuErrors && !lateCompiles && !gl.getError() &&
        passCount === (direct ? 1 : 2) && targetBytes === passCount * captured.length,
      { direct, dpr, at, passCount, targetBytes, gpuErrors, lateCompiles });
      frames.push(new Uint8Array(image));
      // Here the lower edge does hit a pixel centre. Compare like orientations across the two paths.
      if (dpr === 1.5) {
        const unshifted = await engine.capture(scene, camera, { width, height });
        frames.push(unshifted);
        engine.render(scene, camera);
        const original = readCanvas(canvas);
        frames.push(new Uint8Array(original));
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
        const mismatch = original.findIndex((value, j) => {
          const y = Math.floor(j / stride);
          const tie = y < 10 * dpr && Math.floor(j % stride / 4) % 3 === 1;
          return value !== raw[(height - 1 - y) * stride + j % stride] ||
            (j % 4 === 3 ? value !== 255 || unshifted[j] !== 255 : !tie && value !== unshifted[j]);
        });
        check('sRGB original matches GL and unambiguous capture bytes',
          unshifted.length === original.length && mismatch < 0 && !gl.getError(), { direct, mismatch });
        scene.addSprite({ texture: coverage, y: 12, height: 3, alpha: 0.75 });
        engine.render(scene, camera);
        frames.push(new Uint8Array(readCanvas(canvas)));
      }
    }
    return { direct, frames };
  } finally {
    engine.destroy();
    check('sRGB canvas released', gl.drawingBufferFormat !== gl.SRGB8_ALPHA8 && !engine.stats.targetBytes && !gl.getError(), { direct });
  }
}

export async function checkSrgb(): Promise<void> {
  const requireDirect = new URLSearchParams(location.search).get('requireDirect') === '1';
  const candidate = await sample(false), reference = await sample(true);
  harness.stats.srgbDirect = candidate.direct;
  const differences = candidate.frames.map((frame, i) => frame.findIndex((b, j) => b !== reference.frames[i][j]));
  check('sRGB canvas matches alpha-disabled presentation',
    (!requireDirect || candidate.direct) && !reference.direct && differences.every(x => x < 0),
    { direct: candidate.direct, differences: differences.join(',') });
}

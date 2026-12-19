// Standalone functional probe. Installs the observers only for the draws it inspects, never for a timing window.
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { pixi, zorza } from './adapters.ts';
import { observeShift } from './shift.ts';
import { height, opaquePixelsMatch, width } from './fixture.ts';

async function verify(textures: number) {
  const canvas = document.createElement('canvas'), other = document.createElement('canvas'), errors: string[] = [];
  const adapter = await zorza(canvas, 'webgl2', textures, errors);
  const reference = await pixi(other, 'webgl2', textures);
  try {
    const gl = canvas.getContext('webgl2')!;
    if (gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) < 32 || Reflect.get(gl, 'drawingBufferFormat') !== gl.SRGB8_ALPHA8) {
      throw new Error('Expected the direct sRGB path with 32 texture units');
    }
    const expected = [0, 1].map(phase => { reference.draw(phase); return readCanvas(other); });
    const moved = diffImages(expected[0], expected[1], width).pixels;
    if (moved !== 9936 || !opaquePixelsMatch(expected[0], expected[1])) throw new Error('Invalid reference images');
    const sheet = document.querySelector('canvas')!;
    sheet.width = width * 2;
    sheet.height = height;
    const context = sheet.getContext('2d')!;
    let previous: Uint8ClampedArray | undefined;
    function observe(phase: number) {
      const { record, image } = observeShift(canvas, adapter, phase, expected, previous);
      previous = image;
      context.putImageData(new ImageData(new Uint8ClampedArray(image), width, height), width * phase, 0);
      return record;
    }
    type Frame = ReturnType<typeof observe>;
    const valid = (row: Frame) => row.rgba && row.draws === 1 && row.instances === 270 && row.textureBytes === 0 &&
      row.currentX === row.phase && row.currentY === 0;
    const motion = (row: Frame) => valid(row) && row.changed === moved && row.uniformMatches &&
      row.writes === 1 && row.uniformBytes === 8 && row.bufferBytes === 0;
    const first = observe(0);
    check(textures + ' resident upload', valid(first) && first.bufferBytes === 270 * 60, first);
    for (const phase of [1, 0, 1, 0]) {
      const row = observe(phase);
      check(textures + ' moving phase ' + phase, motion(row), row);
      const frozen = observe(phase);
      check(textures + ' reject fixed phase ' + phase, valid(frozen) && frozen.bufferBytes === 0 && !frozen.writes &&
        !frozen.changed && !motion(frozen), frozen);
      if (motion({ ...row, changed: 0 }) || motion({ ...row, uniformMatches: false }) ||
        motion({ ...row, writes: 0 }) || motion({ ...row, currentX: 1 - phase }) ||
        motion({ ...row, draws: 0 }) || motion({ ...row, rgba: false }) || motion({ ...row, bufferBytes: 4 })) {
        throw new Error('A false motion receipt was accepted');
      }
    }
    check(textures + ' context', gl.getError() === gl.NO_ERROR && !gl.isContextLost() && !errors.length, { errors: errors.join(', ') });
  } finally { adapter.close(); reference.close(); }
}

async function main() {
  harness.stats.checks = checks;
  await verify(16);
  await verify(17);
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}
main().catch(error => fail(String(error?.stack ?? error)));

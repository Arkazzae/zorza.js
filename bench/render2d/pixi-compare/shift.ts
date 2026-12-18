import { diffImages, readCanvas } from '../../../examples/lifecycle/harness.ts';
import type { Adapter } from './adapters.ts';
import { glCount } from './counters.ts';
import { opaquePixelsMatch, width } from './fixture.ts';

// Outside timing windows only. Read the uniform on the active program at the actual instanced draw.
export function observeShift(canvas: HTMLCanvasElement, adapter: Adapter, phase: number,
  expected: Uint8ClampedArray[], previous?: Uint8ClampedArray) {
  const gl = canvas.getContext('webgl2')!;
  const uniform = gl.uniform2f, draw = gl.drawArraysInstanced;
  let writes = 0, instances = 0, currentX = NaN, currentY = NaN, x = NaN, y = NaN;
  const priorUniform = Object.getOwnPropertyDescriptor(gl, 'uniform2f');
  const priorDraw = Object.getOwnPropertyDescriptor(gl, 'drawArraysInstanced');
  gl.uniform2f = function (location, dx, dy) {
    uniform.call(gl, location, dx, dy);
    writes++;
    x = dx; y = dy;
  };
  gl.drawArraysInstanced = function (mode, first, count, n) {
    if (mode !== gl.TRIANGLES || first !== 0 || count !== 6) throw new Error('Unexpected primitive');
    instances += n;
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    const location = gl.getUniformLocation(program, 'shift');
    if (location === null) throw new Error('The active program has no shift');
    [currentX, currentY] = gl.getUniform(program, location);
    draw.call(gl, mode, first, count, n);
  };
  try {
    const work = glCount(gl, () => adapter.draw(phase));
    const image = readCanvas(canvas), diff = diffImages(image, expected[phase], width);
    const changed = previous ? diffImages(image, previous, width).pixels : 0;
    const opaque = opaquePixelsMatch(image, expected[phase]), rgba = opaque && diff.pixels === 0;
    return { image, record: { ...work, phase, instances, changed, rgba, currentX, currentY, writes,
      pixels: diff.pixels, maxDiff: diff.maxDiff, opaque, writtenX: writes ? x : '', writtenY: writes ? y : '',
      uniformBytes: writes * 8, uniformMatches: writes === 1 && x === currentX && y === currentY } };
  } finally {
    if (priorUniform) Object.defineProperty(gl, 'uniform2f', priorUniform);
    else Reflect.deleteProperty(gl, 'uniform2f');
    if (priorDraw) Object.defineProperty(gl, 'drawArraysInstanced', priorDraw);
    else Reflect.deleteProperty(gl, 'drawArraysInstanced');
  }
}

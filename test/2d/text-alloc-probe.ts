// Run by text-scene.test.ts in a process of its own: once their glyphs are cached, changing 200 labels a frame (new
// strings from a prebuilt set, formatted numbers, code arrays, poses and tints) and preparing the scene, which lays
// them out and gathers their glyph quads, allocate nothing; nor does an unchanged frame. The renderer's own draw is
// covered by the browser pages; scene.prepare is the CPU work text adds to a frame.

import { createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import type { TextScene2D } from '../../src/2d/text-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { fakeRasterizer } from './text-fixtures.ts';

const { gl } = createFakeGl();
const { canvas } = new FakeCanvas(gl, 448, 252);
const engine = await createEngine2D(canvas, { backend: 'webgl2', text: true });
engine.resize(448, 252, 1.25);
const font = engine.createFont({ family: 'sans-serif', rasterizer: fakeRasterizer() });
const scene = engine.createScene({ spriteCapacity: 0, lineCapacity: 0, textCapacity: 200, glyphCapacity: 200 * 14 }) as TextScene2D;
const prepared = scene as unknown as DrawScene;
const words = ['score', 'timer', 'enemy', 'level', 'bonus', 'combo', 'shield', 'health'];
const strings = Array.from({ length: 64 }, (_, i) => `${words[i & 7]} ${String(i * 37 % 1000).padStart(3, '0')}!`);
// A caller passing a computed double to a non-inlined function boxes it at the call site.
// Keep the two fractional arguments boxed outside the measured frames.
function numbers(value: (index: number) => number): number[] {
  const values: unknown[] = [null];
  for (let i = 0; i < 2048; i++) values.push(value(i));
  values.shift();
  return values as number[];
}
const scores = numbers(i => (i * 0.37) % 1000), colors = numbers(i => (i & 255) / 255);
const codes = new Uint16Array(12);
const labels = new Uint32Array(200);
for (let i = 0; i < labels.length; i++) {
  labels[i] = scene.addText({ font, text: strings[i & 63], x: (i % 10) * 44, y: Math.floor(i / 10) * 12, size: 10, capacity: 13 });
}
// The scene at zoom 1 and the engine's ratio: world bounds of a 448 × 252 view.
const frame = (n: number): void => {
  for (let i = 0; i < labels.length; i++) {
    const k = (n + i) & 3;
    if (k === 0) scene.setText(labels[i], strings[(n * 7 + i) & 63]);
    else if (k === 1) scene.setTextNumber(labels[i], scores[(n + i * 7) & 2047], 2);
    else if (k === 2) {
      for (let j = 0; j < codes.length; j++) codes[j] = 0x30 + ((n + i + j) % 10);
      scene.setTextCodes(labels[i], codes, 4 + (n & 7));
    } else {
      scene.setTextPose(labels[i], (i % 10) * 44 + (n & 3), Math.floor(i / 10) * 12);
      scene.setTint(labels[i], 1, colors[n & 255], 0.5, 1);
    }
  }
  prepared.prepare(0, 0, 448, 252, 1, 1.25);
};
// Warm every glyph and kerning pair the frames meet.
for (let n = 0; n < 2000; n++) frame(n);
await checkExactHeap('200 changing labels laid out and gathered', frames => {
  for (let n = 0; n < frames; n++) frame(n);
}, 2000, null);
await checkExactHeap('an unchanged text scene', frames => {
  for (let n = 0; n < frames; n++) prepared.prepare(0, 0, 448, 252, 1, 1.25);
});
if (prepared.visible < 1000) throw new Error(`degenerate workload: ${prepared.visible} glyphs`);
engine.destroy();

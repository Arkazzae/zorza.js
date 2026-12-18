// Run by text-scene.test.ts through checkAllocationProbe, under each inlining flag set: once their glyphs are cached,
// changing 200 labels a frame (new strings from a prebuilt set, formatted numbers, code arrays, poses and tints; a
// quarter of them wrapped at maxWidth) and preparing the scene, which lays them out and gathers their glyph quads,
// allocate nothing; nor does an unchanged frame. Before measuring, labels of a bitmap font and of the dynamic font,
// with and without maxWidth, go through the same layout code, so that it has seen every shape a game feeds it. The renderer's own draw is
// covered by the browser pages; scene.prepare is the CPU work text adds to a frame.

import { createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import type { Text2D, TextScene2D } from '../../src/2d/text-types.ts';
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
// Tints are prebuilt too: a tint array made inside a frame would be an allocation.
const tints = colors.slice(0, 256).map(g => [1, g, 0.5] as const);
const codes = new Uint16Array(12);
// A bitmap font of printable ASCII, 8 texels a glyph, on one page.
const ascii = Array.from({ length: 95 }, (_, i) => ({ id: 32 + i, x: i * 8, y: 0, width: 8, height: 8, xadvance: 8, xoffset: 0, yoffset: 0 }));
const bitmap = engine.createFont({
  kind: 'bitmap', size: 8, lineHeight: 8, base: 7, pages: [engine.createTexture({ width: 760, height: 8 })], chars: ascii,
});
function labelsOf(target: TextScene2D, kind: typeof font): Text2D[] {
  const made: Text2D[] = [];
  for (let i = 0; i < 200; i++) {
    made[i] = target.addText({
      font: kind, text: strings[i & 63], x: (i % 10) * 44, y: Math.floor(i / 10) * 12, size: 10, capacity: 13,
      ...(i % 4 === 3 && { maxWidth: 30 }),
    });
  }
  return made;
}
const labels = labelsOf(scene, font);
// The scene at zoom 1 and the engine's ratio: world bounds of a 448 × 252 view.
const frameOf = (target: DrawScene, labels: Text2D[]) => (n: number): void => {
  for (let i = 0; i < labels.length; i++) {
    const k = (n + i) & 3;
    const label = labels[i];
    if (k === 0) label.text = strings[(n * 7 + i) & 63];
    else if (k === 1) label.setNumber(scores[(n + i * 7) & 2047], 2);
    else if (k === 2) {
      for (let j = 0; j < codes.length; j++) codes[j] = 0x30 + ((n + i + j) % 10);
      label.setCodes(codes, 4 + (n & 7));
    } else {
      label.x = (i % 10) * 44 + (n & 3);
      label.y = Math.floor(i / 10) * 12;
      label.tint = tints[n & 255];
      label.alpha = 1;
    }
  }
  target.prepare(0, 0, 448, 252, 1, 1.25);
};
const frame = frameOf(prepared, labels);
// Other shapes first: a bitmap font's labels in a scene of their own.
const other = engine.createScene({ spriteCapacity: 0, lineCapacity: 0, textCapacity: 200, glyphCapacity: 200 * 14 }) as TextScene2D;
const otherFrame = frameOf(other as unknown as DrawScene, labelsOf(other, bitmap));
// Warm every glyph and kerning pair the frames meet, alternating the two fonts.
for (let n = 0; n < 2000; n++) {
  otherFrame(n);
  frame(n);
}
await checkExactHeap('200 changing labels laid out and gathered', frames => {
  for (let n = 0; n < frames; n++) frame(n);
}, 2000, null);
await checkExactHeap('an unchanged text scene', frames => {
  for (let n = 0; n < frames; n++) prepared.prepare(0, 0, 448, 252, 1, 1.25);
});
if (prepared.visible < 1000) throw new Error(`degenerate workload: ${prepared.visible} glyphs`);
engine.destroy();

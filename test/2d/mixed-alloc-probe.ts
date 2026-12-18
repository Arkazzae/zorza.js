// Run by scene.test.ts through checkAllocationProbe, under each inlining flag set: a frame that writes x, y, rotation,
// tint and alpha on sprites of every kind a scene holds (plain, a region of an atlas, colour-mapped, drawn through a
// hook), moves lines and text labels, and prepares the scene as engine.render does, allocates nothing on the WebGL 2
// engine. The values are heap numbers made before the measured frames, as a caller's own are (see
// pose-sync-alloc-probe.ts), and the tints are prebuilt. The draw itself is measured in Chrome, by the 2D items page of
// bench/allocations (`?items=1`): the fake context records every call, and its methods, unlike the browser's, are
// JavaScript functions that take numbers boxed.

import { createColorMap } from '../../src/2d/color-map-object.ts';
import { createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import type { Line2D, Sprite2D, Tint2D } from '../../src/2d/sprite-objects.ts';
import type { Text2D, TextScene2D } from '../../src/2d/text-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { fakeRasterizer } from './text-fixtures.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const { gl } = createFakeGl();
const { canvas } = new FakeCanvas(gl, 640, 360);
const spriteHooks = [{
  name: 'water',
  params: { phase: 'f32' },
  wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return vec4f(vec3f(fract(i.uv.x + i.params.phase)), 1.0); }',
}] as const;
const engine = await createEngine2D(canvas, { backend: 'webgl2', spriteHooks, text: true });
const font = engine.createFont({ family: 'sans-serif', rasterizer: fakeRasterizer() });
const scene = engine.createScene({
  spriteCapacity: 32, lineCapacity: 8, textCapacity: 8, glyphCapacity: 8 * 8, colorMaps: ['r8'],
}) as TextScene2D;
const atlas = engine.createTexture({ width: 64, height: 64 });
const bytes = engine.createTexture({ width: 4, height: 4, format: 'r8', data: new Uint8Array(16) });
const palette = engine.createTexture({ width: 4, height: 1 });
const map = createColorMap({ mode: 'index', palette });
const per = 8;
const sprites: Sprite2D[] = [];
for (let i = 0; i < per; i++) {
  sprites.push(scene.addSprite({ texture: atlas, width: 8, height: 8 }));
  sprites.push(scene.addSprite({ texture: atlas, region: { x: 16, y: 16, width: 16, height: 16 }, anchor: 0.5 }));
  sprites.push(scene.addSprite({ texture: bytes, colorMap: map, width: 8, height: 8 }));
  sprites.push(scene.addSprite({ texture: palette, hook: { name: 'water', params: { phase: i / per } }, width: 8, height: 8 }));
}
const lines: Line2D[] = [], labels: Text2D[] = [];
for (let i = 0; i < per; i++) {
  lines.push(scene.addLine({ x0: 0, y0: i, x1: 40, y1: i, width: 2 }));
  labels.push(scene.addText({ font, text: 'score 0', x: 0, y: i * 10, size: 10, capacity: 8 }));
}
await scene.ready;
const xs = generic(Array.from({ length: 16 }, (_, i) => i * 9.37 + 4.5));
const ys = generic(Array.from({ length: 16 }, (_, i) => i * 5.11 + 2.25));
const angles = generic(Array.from({ length: 16 }, (_, i) => i * 0.11 - 3.1));
const alphas = generic(Array.from({ length: 16 }, (_, i) => 0.25 + i / 32));
const tints: Tint2D[] = Array.from({ length: 16 }, (_, i) => (i & 1 ? 0x204080 + i : [i / 16, 0.5, 1 - i / 16] as const));

let n = 0;
const frame = (frames: number): void => {
  for (const end = n + frames; n < end; n++) {
    for (let i = 0; i < sprites.length; i++) {
      const s = sprites[i], k = (n + i) & 15;
      s.x = xs[k]; s.y = ys[(k + 7) & 15]; s.rotation = angles[k]; s.tint = tints[(k + 3) & 15]; s.alpha = alphas[k];
    }
    for (let i = 0; i < per; i++) {
      const k = (n + i) & 15;
      const line = lines[i];
      line.set(xs[k], ys[k], xs[(k + 1) & 15], ys[(k + 9) & 15]);
      line.tint = tints[k]; line.alpha = alphas[(k + 5) & 15];
      const label = labels[i];
      label.x = xs[(k + 2) & 15]; label.y = ys[k]; label.rotation = angles[(k + 4) & 15];
      label.tint = tints[(k + 6) & 15]; label.alpha = alphas[k];
    }
    draw.prepare(0, 0, 640, 360, 1, 1);
  }
};
const draw = scene as unknown as DrawScene;
frame(16);
await checkExactHeap('x, y, rotation, tint and alpha on sprites, lines and labels of every kind, then prepare', frame, 16, null);
if (draw.visible < 6 * per) throw new Error(`degenerate workload: ${draw.visible} quads`);
engine.destroy();

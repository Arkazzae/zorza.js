// Keep the stock control on the unchanged v0.6.0 public renderer surface so this
// same fixture can be built with either tree. Geometry and sprite sizes match the
// stock portions of the volume and bloom fixtures.
import { createColorMap, createEngine2D } from '../../src/2d/index.ts';
import type { Line2D, Sprite2D, Text2D, TextScene2D, Tint2D } from '../../src/2d/index.ts';
import { createEngine } from '../../src/engine.ts';
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { fail, harness } from '../../examples/lifecycle/harness.ts';

const args = new URLSearchParams(location.search);
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const canvas = document.querySelector('canvas')!;

async function start2D() {
  const engine = await createEngine2D(canvas, { backend, timestamps: false, onError: fail });
  engine.resize(224, 112, 1);
  const scene = engine.createScene({ spriteCapacity: 8, lineCapacity: 0, clearColor: [0, 0, 0] });
  const camera = engine.createCamera({ x: 112, y: 56 });
  const white = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const bytes = Uint8Array.of(250, 122, 34, 255);
  const paletteColour = engine.createTexture({ width: 1, height: 1, data: bytes });
  scene.addSprite({ texture: white, x: 20, y: 8, width: 18, height: 20, tint: [0.8, 0.8, 0.8] });
  for (let i = 0; i < 6; i++) {
    scene.addSprite({ texture: white, x: 48 + i * 22, y: 40, width: 12, height: 14, tint: [0.5, 0.18, 0.05] });
  }
  scene.addSprite({ texture: paletteColour, x: 168, y: 77, width: 18, height: 20 });
  harness.stats.backend = engine.backend;
  return () => { engine.writeTexture(paletteColour, bytes); engine.render(scene, camera); };
}

// `?items=1`: the 2D items a game moves every frame, through engine.render. Eight each of plain, atlas-region,
// colour-mapped and hooked sprites, lines and text labels get x, y, rotation, tint and alpha (lines: both ends) each
// frame from prebuilt heap numbers and tints, with a period of 16 frames. test/2d/mixed-alloc-probe.ts measures the same
// writes and scene.prepare in Node; this page measures the draw that follows them in Chrome.
async function startItems2D() {
  const engine = await createEngine2D(canvas, {
    backend, timestamps: false, onError: fail, text: true,
    spriteHooks: [{
      name: 'water', params: { phase: 'f32' },
      wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return vec4f(vec3f(fract(i.uv.x + i.params.phase)), 1.0); }',
    }],
  });
  engine.resize(224, 112, 1);
  const scene = engine.createScene({
    spriteCapacity: 32, lineCapacity: 8, textCapacity: 8, glyphCapacity: 64, colorMaps: ['r8'], clearColor: [0, 0, 0],
  }) as TextScene2D;
  const camera = engine.createCamera({ x: 112, y: 56 });
  const font = engine.createFont({ family: 'sans-serif' });
  const atlas = engine.createTexture({ width: 4, height: 4, data: new Uint8Array(64).fill(255) });
  const bytes = engine.createTexture({ width: 4, height: 4, format: 'r8', data: new Uint8Array(16).fill(3) });
  const palette = engine.createTexture({ width: 4, height: 1, data: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255) });
  const map = createColorMap({ mode: 'index', palette });
  const per = 8, sprites: Sprite2D[] = [], lines: Line2D[] = [], labels: Text2D[] = [];
  for (let i = 0; i < per; i++) {
    sprites.push(scene.addSprite({ texture: atlas, width: 8, height: 8 }));
    sprites.push(scene.addSprite({ texture: atlas, region: { x: 1, y: 1, width: 2, height: 2 }, width: 8, height: 8, anchor: 0.5 }));
    sprites.push(scene.addSprite({ texture: bytes, colorMap: map, width: 8, height: 8 }));
    sprites.push(scene.addSprite({ texture: palette, hook: { name: 'water', params: { phase: i / per } }, width: 8, height: 8 }));
    lines.push(scene.addLine({ x0: 0, y0: i, x1: 40, y1: i, width: 2 }));
    labels.push(scene.addText({ font, text: 'score 0', x: 0, y: i * 10, size: 10, capacity: 8 }));
  }
  await scene.ready;
  const values = (f: (i: number) => number): number[] => {
    const list: unknown[] = [null];
    for (let i = 0; i < 16; i++) list.push(f(i));
    list.shift();
    return list as number[];
  };
  const xs = values(i => i * 13.37 + 4.5), ys = values(i => i * 6.11 + 2.25), angles = values(i => i * 0.11 - 3.1);
  const alphas = values(i => 0.25 + i / 32);
  const tints: Tint2D[] = Array.from({ length: 16 }, (_, i) => (i & 1 ? 0x204080 + i : [i / 16, 0.5, 1 - i / 16] as const));
  harness.stats.backend = engine.backend;
  return () => {
    const n = harness.frame;
    for (let i = 0; i < sprites.length; i++) {
      const s = sprites[i], k = (n + i) & 15;
      s.x = xs[k]; s.y = ys[(k + 7) & 15]; s.rotation = angles[k]; s.tint = tints[(k + 3) & 15]; s.alpha = alphas[k];
    }
    for (let i = 0; i < per; i++) {
      const k = (n + i) & 15, line = lines[i], label = labels[i];
      line.set(xs[k], ys[k], xs[(k + 1) & 15], ys[(k + 9) & 15]);
      line.tint = tints[k]; line.alpha = alphas[(k + 5) & 15];
      label.x = xs[(k + 2) & 15]; label.y = ys[k]; label.rotation = angles[(k + 4) & 15];
      label.tint = tints[(k + 6) & 15]; label.alpha = alphas[k];
    }
    engine.render(scene, camera);
  };
}

async function start3D() {
  canvas.width = 256;
  canvas.height = 192;
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60, timestamps: false, onError: fail });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = false;
  const boxGeometry = box(0.35, 1.5, 0.25);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'pillar', positions: boxGeometry.positions, indices: boxGeometry.indices, normals: boxGeometry.normals })],
    materials: [{ name: 'green', unlit: true, baseColorFactor: [0, 0.5, 0, 1] }],
    statics: [{ mesh: 0, position: [0.55, 0, 1.5] }],
  }, { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } });
  scene.clearColor.fill(0);
  scene.envIntensity = 0;
  const camera = engine.createCamera({ position: [0, 0, 6], target: [0, 0, 0], height: 5, near: 0.1, far: 20 });
  harness.stats.backend = engine.backend;
  return () => { engine.frame(scene, camera, harness.frame * 16); };
}

void (async () => {
  const render = await (args.has('3d') ? start3D() : args.has('items') ? startItems2D() : start2D());
  harness.ready = true;
  function paint() {
    render();
    harness.frame++;
    requestAnimationFrame(paint);
  }
  requestAnimationFrame(paint);
})().catch(error => fail(error instanceof Error ? error.message : String(error)));

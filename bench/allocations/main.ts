// Keep the stock control on the unchanged v0.6.0 public renderer surface so this
// same fixture can be built with either tree. Geometry and sprite sizes match the
// stock portions of the volume and bloom fixtures.
import { createEngine2D } from '../../src/2d/index.ts';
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
  scene.addSprite({ texture: white, x: 20, y: 8, width: 18, height: 20, tint: [0.8, 0.8, 0.8, 1] });
  for (let i = 0; i < 6; i++) {
    scene.addSprite({ texture: white, x: 48 + i * 22, y: 40, width: 12, height: 14, tint: [0.5, 0.18, 0.05, 1] });
  }
  scene.addSprite({ texture: paletteColour, x: 168, y: 77, width: 18, height: 20 });
  harness.stats.backend = engine.backend;
  return () => { engine.writeTexture(paletteColour, bytes); engine.render(scene, camera); };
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
  const render = await (args.has('3d') ? start3D() : start2D());
  harness.ready = true;
  function paint() {
    render();
    harness.frame++;
    requestAnimationFrame(paint);
  }
  requestAnimationFrame(paint);
})().catch(error => fail(error instanceof Error ? error.message : String(error)));

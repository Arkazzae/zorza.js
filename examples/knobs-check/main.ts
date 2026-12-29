// GPU check of EngineOptions.knobs: tier 'low' has no shadow maps, and with one 512 cascade asked for it draws the
// sun's shadow. A box above a floor, seen from straight above, lit from one side; the same frame on a plain 'low'
// engine and on one with the knobs. The floor beside the box, where its shadow falls, must be dark with the knobs and
// lit without them; the floor on the other side must be lit in both. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/knobs-check/index.html --frames 3 [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type EngineOptions, type SceneContent } from '../../src/engine.ts';
import { check, finishChecks, harness, meanLuma, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const SIZE = 480, HEIGHT = 10, FOV = 1;

function content(): SceneContent {
  const floor = box(8, 0.2, 8), block = box(1.5, 1.5, 1.5);
  return {
    meshes: [
      buildMesh({ name: 'floor', positions: floor.positions, normals: floor.normals, uvs: floor.uvs, indices: floor.indices, material: 0 }),
      buildMesh({ name: 'block', positions: block.positions, normals: block.normals, uvs: block.uvs, indices: block.indices, material: 1 }),
    ],
    materials: [{ name: 'grey', color: [0.6, 0.6, 0.6], roughness: 0.9 }, { name: 'brick', color: [0.55, 0.25, 0.18], roughness: 0.9 }],
    textures: [],
    statics: [{ mesh: 0, position: [0, -0.1, 0] }, { mesh: 1, position: [0, 1.5, 0] }],
    // Down and towards -x at 45 degrees: the block's shadow lies on the floor around x = -1.5.
    lights: [{ kind: 'directional', direction: [-1, -1, 0], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { distance: 20 } }],
  } as unknown as SceneContent;
}

async function shoot(options: EngineOptions) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  canvas.style.width = canvas.style.height = `${SIZE}px`;
  document.body.append(canvas);
  const said: string[] = [];
  const engine = await createEngine(canvas, { backend: BACKEND, fixedDt: 1 / 60, onError: m => { said.push(m); }, ...options });
  if (engine.backend !== BACKEND) throw new Error(`knobs-check: the engine started ${engine.backend}, not ${BACKEND}`);
  engine.post.dither = 0;
  const scene = await engine.createScene(content(), { ambient: { sky: [0.3, 0.3, 0.3], ground: [0.3, 0.3, 0.3], intensity: 1 } });
  const camera = engine.createCamera({ fovY: FOV, position: [0, HEIGHT, 0.01], target: [0, 0, 0] });
  for (let i = 0; i < 3; i++) engine.frame(scene, camera, i * 16);
  const pixels = readCanvas(canvas);
  // Floor points, in pixels: the picture's height covers 2 · HEIGHT · tan(FOV / 2) metres of the floor.
  const at = (x: number): number => {
    const px = SIZE / 2 + x * SIZE / (2 * HEIGHT * Math.tan(FOV / 2));
    return meanLuma(pixels, SIZE, px - 8, SIZE / 2 - 8, px + 8, SIZE / 2 + 8);
  };
  const out = {
    shadowed: at(-1.5), lit: at(1.5), views: engine.stats.shadowViews, late: engine.stats.lateCompiles,
    errors: engine.stats.gpuErrors + said.length, mapSize: engine.knobs.shadowMapSize, cascades: engine.knobs.shadowCascades,
  };
  return out;
}

async function main(): Promise<void> {
  // The one with the shadow first: its canvas is the one a screenshot shows.
  const set = await shoot({ tier: 'low', knobs: { shadowMapSize: 512, shadowCascades: 1 } });
  const plain = await shoot({ tier: 'low' });
  check('plain low draws no shadow', plain.views === 0 && plain.lit > 60 && Math.abs(plain.shadowed - plain.lit) < 6, plain);
  check('low with one cascade draws it', set.views === 1 && set.shadowed < 0.7 * set.lit && Math.abs(set.lit - plain.lit) < 6, set);
  check('merged record', set.mapSize === 512 && set.cascades === 1 && plain.mapSize === 0, { mapSize: set.mapSize, cascades: set.cascades });
  check('no errors, no late compiles', plain.errors + set.errors === 0 && plain.late + set.late === 0, { errors: plain.errors + set.errors, late: plain.late + set.late });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });

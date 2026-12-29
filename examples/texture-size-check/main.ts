// GPU check of TextureOptions.resize: false. A 2048 texel picture of one-texel stripes, drawn a texel to a pixel: with
// the size kept the stripes stand, and past the texture size of 1024 it is shrunk, which mixes each pair of stripes into
// one grey. Left half of the canvas: resize false. Right half: the default. ?backend=webgl2 runs it on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/texture-size-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { MeshDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import { check, finishChecks, frames, harness, readCanvas } from '../lifecycle/harness.ts';

const HALF = 256, SIDE = 2048;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** A square of HALF pixels showing the picture's top left HALF texels of SIDE. */
function square(name: string, material: number, x: number): { mesh: MeshDesc; position: [number, number, number] } {
  const t = HALF / SIDE;
  return {
    mesh: buildMesh({
      name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3],
      uvs: [0, t, t, t, t, 0, 0, 0], material,
    }),
    position: [x, 0, 0],
  };
}

function stripes(name: string, resize: boolean): TextureDesc {
  const data = new Uint8Array(SIDE * SIDE * 4).fill(255);
  for (let i = 0; i < SIDE * SIDE; i += 2) data.fill(0, i * 4, i * 4 + 3);
  return { name, usage: 'color', image: { width: SIDE, height: SIDE, data }, resize };
}

/** Lowest and highest red of the columns of one half, in a row across its middle. */
function range(pixels: Uint8ClampedArray, x0: number): { min: number; max: number } {
  let min = 255, max = 0;
  for (let x = x0 + 16; x < x0 + HALF - 16; x++) {
    const v = pixels[(HALF / 2 * HALF * 2 + x) * 4];
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { min, max };
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = HALF * 2; canvas.height = HALF;
  document.body.append(canvas);
  const engine = await createEngine(canvas, {
    tier: 'medium', knobs: { textureMaxSize: 1024 }, maxDpr: 1, fixedDt: 1 / 60, backend: BACKEND,
  } as Parameters<typeof createEngine>[1]);
  const camera = engine.createCamera();
  camera.projection = 'orthographic';
  camera.height = 2;
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const kept = square('kept', 0, -1), shrunk = square('shrunk', 1, 1);
  const before = engine.stats.textureBytes;
  const scene = await engine.createScene({
    textures: [stripes('kept', false), stripes('shrunk', true)],
    meshes: [kept.mesh, shrunk.mesh],
    materials: [{ name: 'kept', unlit: true, colorTexture: 0 }, { name: 'shrunk', unlit: true, colorTexture: 1 }],
    statics: [{ mesh: 0, position: kept.position }, { mesh: 1, position: shrunk.position }],
    lights: [],
  } as unknown as SceneContent, { mergeStatics: false });
  engine.frame(scene, camera, 0);
  engine.frame(scene, camera, 16);
  const pixels = readCanvas(canvas);
  const left = range(pixels, 0), right = range(pixels, HALF);
  check('the picture kept at its size holds its one-texel stripes', left.max - left.min > 120, left);
  check('the picture shrunk to 1024 has lost them', right.max - right.min < 24 && right.max > 40, right);
  // 2048 and 1024 texels a side, each with its mips, 4 bytes a texel.
  const bytes = engine.stats.textureBytes - before;
  check('the kept picture takes its full size', bytes > 2048 * 2048 * 4 * 1.3 && bytes < 2048 * 2048 * 4 * 1.8, { bytes });
  harness.stats.backend = BACKEND;
  finishChecks();
  let now = 32;
  void frames(() => { engine.frame(scene, camera, now += 16); harness.frame++; return true; });
}

void main().catch(error => { harness.error = String(error); console.error(error); });

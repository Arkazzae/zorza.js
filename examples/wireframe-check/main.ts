// GPU check of zorzajs/wireframe: the lines of a quad's edges and diagonal lie where its corners project, and nothing is
// drawn inside its two triangles. ?backend=webgl2 runs on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/wireframe-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { wireframeLines } from '../../src/render/wireframe.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

const quad = buildMesh({
  name: 'quad', positions: [-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
});

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'medium', fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.dither = 0;
  engine.post.bloom = 0;
  engine.post.taa = false;
  engine.post.vignette = 0;
  // A scene with nothing but the lines: the quad itself is not placed.
  const scene = await engine.createScene({ textures: [], meshes: [quad], materials: [{ name: 'm' }], statics: [], lights: [] } as unknown as SceneContent, { lines: true });
  const set = scene.createLines({ ...wireframeLines(quad), color: [1, 1, 1, 1], size: 3 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 4, 0, 0, 0);
  const lit = (x: number, y: number): boolean => readCanvas(canvas)[(Math.round(y) * W + Math.round(x)) * 4] > 100;
  const frame = async (): Promise<void> => {
    engine.frame(scene, camera, performance.now());
    await new Promise(resolve => setTimeout(resolve, 100));
    engine.frame(scene, camera, performance.now());
  };
  await frame();
  // A corner of the quad projects to the middle of the picture plus 1 / (4 tan(fovY / 2)) of its height.
  const half = H / 2 / (4 * Math.tan(camera.fovY / 2));
  const at = (x: number, y: number): [number, number] => [W / 2 + x * half, H / 2 - y * half];
  const edges = { top: at(0, 1), bottom: at(0, -1), left: at(-1, 0), right: at(1, 0), diagonal: at(0, 0), end: at(0.5, -0.5) };
  const drawn = Object.fromEntries(Object.entries(edges).map(([k, p]) => [k, lit(...p)]));
  check('each edge and the shared diagonal are drawn', Object.values(drawn).every(Boolean), drawn);
  const faces = { upper: at(0.4, 0.4), lower: at(-0.4, -0.4), outside: at(1.4, 0) };
  const empty = Object.fromEntries(Object.entries(faces).map(([k, p]) => [k, lit(...p)]));
  check('nothing is drawn between them', Object.values(empty).every(v => !v), empty);
  // Column-major: a shift of two units to the right.
  set.setWorld([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.5, 0, 0, 1]);
  await frame();
  const moved = [lit(...at(-0.5, 0)), lit(...at(1.5, 0)), lit(...at(-1, 0))];
  check('the set follows its matrix', moved[0] && moved[1] && !moved[2], { moved: String(moved) });
  check('no late compiles or GPU errors', engine.stats.lateCompiles === 0 && engine.stats.gpuErrors === 0, { late: engine.stats.lateCompiles, errors: engine.stats.gpuErrors });
  finishChecks();
  // tools/shot.ts waits for frames to pass.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});

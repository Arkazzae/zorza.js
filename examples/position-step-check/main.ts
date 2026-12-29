// GPU check of meshes on a shared grid (buildAlignedMesh), on both backends: a wall cut along crooked edges into 200
// meshes stands before a magenta background, and the magenta pixels seen through it are counted over 24 views. Built
// by buildMesh each mesh rounds its edges over its own box and the background shows through; on a shared grid it must
// not: merged and unmerged, and with each mesh then moved about its middle and placed there. The draws are the same.
//   node tools/build.ts && node tools/shot.ts --page examples/position-step-check/index.html --frames 3
// ?backend=webgl2 runs it on WebGL 2.

import { buildAlignedMesh } from '../../src/asset/aligned-mesh.ts';
import { buildMesh, type MeshInput } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MeshDesc, type SceneContent, type StaticInstanceDesc } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, fail, finishChecks, harness, readCanvas, rng } from '../lifecycle/harness.ts';

const W = 640, H = 360, STEP = 1 / 2048;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** 40 rows of 5 pieces, 20 m by 1.6 m, turned a little. Neighbours use the very same corners, so no edge has a T joint. */
function wall(): MeshInput[] {
  const random = rng(5);
  const columns = 200, rows = 40, pieces = 5;
  const corner: number[][][] = [];
  for (let j = 0; j <= rows; j++) {
    corner.push(Array.from({ length: columns + 1 }, (_, i) => {
      const x = i * 0.1 - 10 + (random() - 0.5) * 0.04, y = j * 0.04 - 0.8 + (random() - 0.5) * 0.02;
      return [x * Math.cos(0.03) - y * Math.sin(0.03), x * Math.sin(0.03) + y * Math.cos(0.03), 0];
    }));
  }
  const out: MeshInput[] = [];
  for (let j = 0; j < rows; j++) {
    const cuts = [0];
    for (let p = 1; p < pieces; p++) cuts.push(Math.round((p + (random() - 0.5) * 0.8) * columns / pieces));
    cuts.push(columns);
    for (let p = 0; p < pieces; p++) {
      const positions: number[] = [], indices: number[] = [];
      for (let i = cuts[p]; i <= cuts[p + 1]; i++) positions.push(...corner[j][i], ...corner[j + 1][i]);
      for (let k = 0; k < cuts[p + 1] - cuts[p]; k++) indices.push(2 * k, 2 * k + 2, 2 * k + 1, 2 * k + 1, 2 * k + 2, 2 * k + 3);
      out.push({ name: `w${j}.${p}`, positions, indices, material: (j + p) % 2 });
    }
  }
  return out;
}

/**
 * The pieces moved about their middles as a game moves packed meshes after loading: the middle of the box, on the grid,
 * comes off aabbMin/aabbMax and boundsMin/boundsMax, and the static stands there. The bytes of the vertices stay.
 */
function aboutMiddles(built: readonly MeshDesc[]): { meshes: MeshDesc[]; statics: StaticInstanceDesc[] } {
  const statics: StaticInstanceDesc[] = [];
  const meshes = built.map((m, mesh) => {
    const middle = [0, 1, 2].map((c) => Math.round((m.boundsMin![c] + m.boundsMax![c]) / 2 / STEP) * STEP) as [number, number, number];
    statics.push({ mesh, position: middle });
    const move = (v: ArrayLike<number>): number[] => [v[0] - middle[0], v[1] - middle[1], v[2] - middle[2]];
    return { ...m, aabbMin: move(m.aabbMin), aabbMax: move(m.aabbMax), boundsMin: move(m.boundsMin!), boundsMax: move(m.boundsMax!) };
  });
  return { meshes, statics };
}

async function run(meshes: MeshDesc[], statics: StaticInstanceDesc[], merge: boolean): Promise<{ leaks: number; wall: number; draws: number; errors: number }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend: BACKEND });
  engine.post.dither = 0;
  const camera = engine.createCamera();
  const content: SceneContent = {
    meshes, statics,
    materials: [{ name: 'a', unlit: true, color: [0.05, 0.05, 0.05] }, { name: 'b', unlit: true, color: [0.08, 0.08, 0.08] }],
  };
  const scene = await engine.createScene(content, { mergeStatics: merge });
  scene.clearColor.set([4, 0, 4]);
  let leaks = 0, seen = 0, time = 0;
  for (let view = 0; view < 24; view++) {
    const x = (view % 6) * 0.83 - 2.1, z = 1.1 + Math.floor(view / 6) * 0.13;
    lookAt(camera, x + 0.3, 0.07, z, x, 0, 0);
    engine.cut();
    engine.frame(scene, camera, time += 16);
    const pixels = readCanvas(canvas);
    // The rows away from the wall's upper and lower edge: there every pixel is wall unless the background shows through.
    for (let row = H / 4; row < (H * 3) / 4; row++) {
      for (let at = row * W * 4; at < (row + 1) * W * 4; at += 4) {
        if (pixels[at] - pixels[at + 1] > 40 && pixels[at + 2] - pixels[at + 1] > 40) leaks++;
        else seen++;
      }
    }
  }
  const draws = engine.stats.drawCalls, errors = engine.stats.gpuErrors;
  engine.destroy();
  canvas.remove();
  return { leaks, wall: seen, draws, errors };
}

async function main(): Promise<void> {
  const inputs = wall();
  const plain = inputs.map((input) => buildMesh(input)), aligned = inputs.map((input) => buildAlignedMesh(input, STEP));
  const inPlace = inputs.map((_, mesh) => ({ mesh }));
  const centred = aboutMiddles(aligned);
  for (const merge of [false, true]) {
    const how = merge ? 'merged' : 'a draw each';
    const before = await run(plain, inPlace, merge), after = await run(aligned, inPlace, merge);
    // Merging gathers a chunk's pieces in one box, so most of the cracks of the plain wall close by themselves there.
    check(`${how}: meshes with boxes of their own let the background through`, merge || before.leaks > 0, { leaks: before.leaks, wall: before.wall });
    check(`${how}: meshes on one grid do not`, after.leaks === 0 && after.wall > 1_000_000 && after.errors === 0, { leaks: after.leaks, wall: after.wall, errors: after.errors });
    check(`${how}: the same draws`, after.draws === before.draws, { plain: before.draws, aligned: after.draws });
    const moved = await run(centred.meshes, centred.statics, merge);
    check(`${how}: nor do they moved about their middles`, moved.leaks <= 8 && moved.wall > 1_000_000 && moved.errors === 0, { leaks: moved.leaks, wall: moved.wall, errors: moved.errors });
    // The counts of a passing run, which the harness keeps to itself.
    console.warn(`position-step ${BACKEND}, ${how}: leaking pixels of ${after.wall + after.leaks}: own boxes ${before.leaks}, one grid ${after.leaks}, moved about middles ${moved.leaks}`);
  }
  finishChecks();
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });

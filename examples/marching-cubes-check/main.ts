// GPU check of zorzajs/marching-cubes: chunk meshes drawn over a green background with back faces culled and judged
// by readback, and a ground that is dug while the scene runs. The cases:
//   dig      a ground of 48 chunks (three layers, the top one air) placed with merge: false, seen from above. Holes are
//            dug at chunk faces, edges and corners and each touched chunk goes in with replaceMesh: no background
//            pixel inside the ground before or after, no late compile. A ball filled into an empty chunk appears.
//   churn    200 random digs and fills: GPU buffer bytes stop growing, nothing compiles late; the times are recorded.
//   times    one chunk of 16 and of 32 cells edited and replaced, its CPU time recorded.
//   sphere   a rough ball across eight chunks, seen from seven sides, at the origin and 12 km away: no background
//            pixel inside it. Control: one chunk moved by 3 cm opens a crack that the same count sees.
// Run with  node tools/build.ts && node tools/shot.ts --page examples/marching-cubes-check/index.html --frames 3
// (--url-params backend=webgl2 for WebGL 2).

import {
  chunkMeshInput, createFieldChunk, editFieldChunks, type FieldChunk,
} from '../../src/asset/marching-cubes.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, checks, cpuContext, fail, finishChecks, harness, readCanvas, rng } from '../lifecycle/harness.ts';

const SIZE = 512, STEP = 0.25, CAPACITY = { maxTriangles: 12000 };
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

const chalk = { name: 'chalk', color: [0.8, 0.8, 0.8] as [number, number, number], roughness: 1 };
const median = (a: number[]): number => +[...a].sort((x, y) => x - y)[a.length >> 1].toFixed(2);

async function main(): Promise<void> {
  harness.stats.backend = BACKEND;
  harness.stats.checks = checks;
  const canvas = document.createElement('canvas');
  canvas.id = 'live';
  canvas.width = canvas.height = SIZE;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend: BACKEND });
  engine.post.dither = 0;
  const camera = engine.createCamera();
  camera.projection = 'orthographic';
  camera.near = 0.1;
  camera.far = 80;
  let time = 0;

  /** Draws from `direction` (unit) at `target`, `height` metres of view, and counts background in a disc or square. */
  function look(scene: Scene, target: readonly number[], direction: readonly number[], height: number) {
    camera.height = height;
    camera.up.set(Math.abs(direction[1]) > 0.9 ? [0, 0, -1] : [0, 1, 0]);
    lookAt(camera, target[0] + direction[0] * 30, target[1] + direction[1] * 30, target[2] + direction[2] * 30, target[0], target[1], target[2]);
    scene.clearColor.set([0, 0.6, 0]);
    engine.frame(scene, camera, time += 16);
    engine.frame(scene, camera, time += 16);
    const pixels = readCanvas(canvas);
    const background = (i: number): boolean => pixels[i * 4 + 1] > pixels[i * 4] + 30 && pixels[i * 4 + 1] > pixels[i * 4 + 2] + 30;
    const scale = SIZE / height;
    return {
      pixels,
      /** Background pixels among those whose offset from the view's middle, in metres, passes. */
      holes(region: (x: number, y: number) => boolean): { holes: number; of: number } {
        let holes = 0, of = 0;
        for (let i = 0; i < SIZE * SIZE; i++) {
          if (!region((i % SIZE + 0.5 - SIZE / 2) / scale, (SIZE / 2 - Math.floor(i / SIZE) - 0.5) / scale)) continue;
          of++;
          if (background(i)) holes++;
        }
        return { holes, of };
      },
    };
  }

  const gallery = document.createElement('canvas');
  gallery.width = 4 * 256;
  gallery.height = 2 * 272;
  document.body.append(gallery);
  // A plain 2D canvas can come out empty in screenshots under Vulkan in gamescope (docs/development/gpu-testing.md).
  const sheet = gallery.getContext('2d', { willReadFrequently: true })!;
  sheet.font = '11px system-ui, sans-serif';
  let shown = 0;
  function keep(pixels: Uint8ClampedArray, label: string): void {
    const full = new OffscreenCanvas(SIZE, SIZE);
    cpuContext(full).putImageData(new ImageData(new Uint8ClampedArray(pixels), SIZE, SIZE), 0, 0);
    const column = shown % 4 * 256, row = Math.floor(shown++ / 4) * 272;
    sheet.drawImage(full, column, row, 256, 256);
    sheet.fillStyle = '#ddd';
    sheet.fillText(label, column + 4, row + 268);
  }

  /** A scene of the chunks as static meshes of their own, added by an edit so that replaceMesh can change them. */
  async function place(chunks: readonly FieldChunk[], shift: (chunk: FieldChunk) => [number, number, number] = () => [0, 0, 0]) {
    const scene = await engine.createScene({
      meshes: [], materials: [chalk], lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], intensity: 2 }],
    }, { editable: true });
    const edit = scene.edit();
    const first = edit.addMeshes(chunks.map((c) => buildMesh(chunkMeshInput(c, CAPACITY))));
    edit.addStatics(chunks.map((c, i) => ({ mesh: first + i, position: shift(c), merge: false })));
    await commit(scene, edit);
    return { scene, first };
  }

  /** Commits while frames keep drawing, as a game does. */
  async function commit(scene: Scene, edit: ReturnType<Scene['edit']>): Promise<number> {
    let done = false, error: unknown = null, slice = 0;
    edit.commit().then((report) => { done = true; slice = report.longestSliceMs; }, (e: unknown) => { error = e; done = true; });
    while (!done) {
      await new Promise(requestAnimationFrame);
      engine.frame(scene, camera, time += 16);
    }
    if (error !== null) throw error;
    return slice;
  }

  // ---------------------------------------------------------------- dig
  const height = (x: number, z: number): number => 4 + 0.5 * Math.sin(x * 0.9) * Math.cos(z * 0.7);
  const ground = (x: number, y: number, z: number): number => height(x, z) - y;
  const chunks: FieldChunk[] = [];
  for (let x = -2; x < 2; x++) for (let y = 0; y < 3; y++) for (let z = -2; z < 2; z++) {
    chunks.push(createFieldChunk({ at: [x, y, z], cells: 16, step: STEP, value: ground }));
  }
  const terrain = await place(chunks);
  const index = new Map(chunks.map((c, i) => [c, terrain.first + i]));
  const times = { field: [] as number[], mesh: [] as number[], commit: [] as number[], slice: [] as number[], chunks: [] as number[] };

  /** Digs (or fills) a ball and puts the touched chunks in the scene. */
  async function carve(centre: readonly number[], r: number, fill = false): Promise<number> {
    const a = performance.now();
    const touched = editFieldChunks(chunks, { min: [centre[0] - r - STEP, centre[1] - r - STEP, centre[2] - r - STEP], max: [centre[0] + r + STEP, centre[1] + r + STEP, centre[2] + r + STEP] },
      (x, y, z, old) => {
        const d = r - Math.hypot(x - centre[0], y - centre[1], z - centre[2]);
        return fill ? Math.max(old, d) : Math.min(old, -d);
      });
    const b = performance.now();
    if (touched.length === 0) return 0;
    const edit = terrain.scene.edit();
    for (const chunk of touched) edit.replaceMesh(index.get(chunk)!, buildMesh(chunkMeshInput(chunk, CAPACITY)));
    const c = performance.now();
    times.slice.push(await commit(terrain.scene, edit));
    times.field.push(b - a);
    times.mesh.push((c - b) / touched.length);
    times.commit.push(performance.now() - c);
    times.chunks.push(touched.length);
    return touched.length;
  }

  const UP = [0, 1, 0], inGround = (x: number, y: number): boolean => Math.abs(x) < 6.8 && Math.abs(y) < 6.8;
  const before = look(terrain.scene, [0, 4, 0], UP, 14);
  keep(before.pixels, 'ground');
  const flat = before.holes(inGround);
  check('dig: the ground has no holes', flat.holes === 0, flat);

  // At a corner of four columns on the layer seam, on a face, in one chunk, and across a diagonal edge.
  const counts = [];
  for (const [centre, r] of [[[0, 4, 0], 1.6], [[4, 4, 1.7], 1.2], [[-2, 4, -2], 1], [[-4, 3.8, 4], 1.4], [[4, 4.2, -4.1], 1.3]] as const) {
    counts.push(await carve(centre, r));
  }
  check('dig: an edit names the chunks around it', counts[0] === 8 && counts[2] >= 1 && counts[2] <= 2, { counts: counts.join(' ') });
  const dug = look(terrain.scene, [0, 4, 0], UP, 14);
  keep(dug.pixels, 'dug');
  let changed = 0;
  for (let i = 0; i < dug.pixels.length; i += 4) if (Math.abs(dug.pixels[i] - before.pixels[i]) > 12) changed++;
  check('dig: the holes show', changed > 2000, { changed });
  const open = dug.holes(inGround);
  check('dig: no holes along the seams after digging', open.holes === 0, open);
  const oblique = look(terrain.scene, [0, 4, 0], [0.36, 0.8, 0.48], 8);
  keep(oblique.pixels, 'dug, oblique');
  const slanted = oblique.holes((x, y) => Math.hypot(x, y) < 3.5);
  check('dig: no holes seen at a slant', slanted.holes === 0, slanted);

  // Chunk (0, 2, 0), y 8 to 12, holds no surface: its mesh is the placeholder until something is filled in.
  const sky = [2, 10, 2], side = [0, 0, 1];
  const empty = look(terrain.scene, sky, side, 4).holes(() => true);
  await carve(sky, 1, true);
  const ball = look(terrain.scene, sky, side, 4).holes((x, y) => Math.hypot(x, y) < 0.9);
  check('dig: a chunk goes from empty to filled', empty.holes === empty.of && ball.holes === 0, { emptyOutside: empty.of - empty.holes, holesInBall: ball.holes });
  await carve(sky, 1.2);
  const gone = look(terrain.scene, sky, side, 4).holes(() => true);
  check('dig: and back to empty', gone.holes === gone.of, { left: gone.of - gone.holes });
  check('dig: no late compiles, no GPU errors', engine.stats.lateCompiles === 0 && engine.stats.gpuErrors === 0,
    { lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors });

  // ---------------------------------------------------------------- churn
  const random = rng(5);
  let early = 0, peak = 0;
  for (let n = 0; n < 200; n++) {
    await carve([random() * 12 - 6, 2.5 + random() * 3, random() * 12 - 6], 0.4 + random() * 0.8, random() < 0.5);
    if (n === 99) early = peak = engine.stats.bufferBytes;
    if (n > 99) peak = Math.max(peak, engine.stats.bufferBytes);
  }
  look(terrain.scene, [0, 4, 0], UP, 14);
  check('churn: GPU buffers stop growing', peak - early <= 2 * 1024 * 1024, { after100: early, peak });
  check('churn: no late compiles, no GPU errors', engine.stats.lateCompiles === 0 && engine.stats.gpuErrors === 0,
    { lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors });
  harness.stats.times = {
    edits: times.chunks.length, chunksPerEdit: median(times.chunks), fieldMs: median(times.field),
    meshAndBuildMsPerChunk: median(times.mesh), commitMs: median(times.commit), longestSliceMs: median(times.slice),
  };
  terrain.scene.destroy();

  // ---------------------------------------------------------------- times
  // One rolling-ground chunk edited and replaced 60 times at 16 and 32 cells: recorded in stats.chunkMs, not asserted
  // (they are timings only with the card and the machine to the page). `cpuMs` is field edit, meshing, buildMesh and
  // staging together, on the main thread.
  const chunkMs: Record<string, unknown> = {};
  for (const cells of [16, 32]) {
    const size = cells * STEP;
    const chunk = createFieldChunk({ at: [0, 0, 0], cells, step: STEP, value: (x, y, z) => size / 2 - y + 0.4 * Math.sin(x * 2) * Math.cos(z * 1.7) });
    const { scene, first } = await place([chunk], () => [0, 0, 0]);
    const t = { field: [] as number[], mesh: [] as number[], build: [] as number[], stage: [] as number[], cpu: [] as number[], slice: [] as number[] };
    let triangles = 0;
    for (let n = 0; n < 60; n++) {
      const c = [size / 2 + Math.sin(n) * size / 4, size / 2, size / 2 + Math.cos(n) * size / 4], r = n & 1 ? 0.8 : 0.56;
      const a = performance.now();
      editFieldChunks([chunk], { min: [c[0] - r, c[1] - r, c[2] - r], max: [c[0] + r, c[1] + r, c[2] + r] }, (x, y, z, old) => Math.min(old, Math.hypot(x - c[0], y - c[1], z - c[2]) - r));
      const b = performance.now();
      const input = chunkMeshInput(chunk, { maxTriangles: 40000 });
      const d = performance.now();
      const mesh = buildMesh(input);
      const e = performance.now();
      const edit = scene.edit();
      edit.replaceMesh(first, mesh);
      const staged = edit.commit();
      const f = performance.now();
      let done = false;
      staged.then((report) => { done = true; t.slice.push(report.longestSliceMs); });
      while (!done) {
        await new Promise(requestAnimationFrame);
        engine.frame(scene, camera, time += 16);
      }
      t.field.push(b - a); t.mesh.push(d - b); t.build.push(e - d); t.stage.push(f - e); t.cpu.push(f - a);
      triangles = input.indices.length / 3;
    }
    chunkMs[cells] = { triangles, fieldMs: median(t.field), meshMs: median(t.mesh), buildMs: median(t.build), stageMs: median(t.stage), cpuMs: median(t.cpu), longestSliceMs: median(t.slice) };
    scene.destroy();
  }
  harness.stats.chunkMs = chunkMs;
  check('times: nothing compiled late', engine.stats.lateCompiles === 0 && engine.stats.gpuErrors === 0, { lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors });

  // ---------------------------------------------------------------- sphere
  const VIEWS: readonly (readonly number[])[] = [[0, 0, 1], [1, 0, 0], [0, 1, 0], [0.6, 0, 0.8], [0.48, 0.6, 0.64], [-0.36, -0.8, 0.48], [0, -0.6, -0.8]];
  async function sphere(at: number, moved: boolean) {
    const cells = 12, centre = [at * cells * STEP, 0, at * cells * STEP];
    const rough = (x: number, y: number, z: number): number => 2.2 + 0.15 * Math.sin(5 * (x - centre[0])) * Math.sin(4 * y) * Math.sin(6 * (z - centre[2]))
      - Math.hypot(x - centre[0], y, z - centre[2]);
    const parts: FieldChunk[] = [];
    for (let i = 0; i < 8; i++) parts.push(createFieldChunk({ at: [at - (i & 1), -(i >> 1 & 1), at - (i >> 2)], cells, step: STEP, value: rough }));
    const { scene } = await place(parts, (c) => moved && c.at[0] === at && c.at[1] === 0 && c.at[2] === at ? [0.03, 0, 0] : [0, 0, 0]);
    let holes = 0, of = 0;
    for (const [n, view] of VIEWS.entries()) {
      const image = look(scene, centre, view, 6);
      const disc = image.holes((x, y) => Math.hypot(x, y) < 1.9);
      holes += disc.holes;
      of += disc.of;
      if (n === 0 || n === 4) keep(image.pixels, `ball at ${centre[0]} m${moved ? ', one chunk moved' : ''}`);
    }
    scene.destroy();
    return { holes, of };
  }
  const near = await sphere(0, false);
  check('sphere: no holes from seven sides', near.holes === 0, near);
  const far = await sphere(4096, false);
  check('sphere: no holes 12 km from the origin', far.holes === 0, far);
  const cracked = await sphere(0, true);
  check('control: a chunk moved by 3 cm leaves a crack', cracked.holes > 20, cracked);

  engine.destroy();
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch((e: unknown) => fail(e instanceof Error ? e.message + '\n' + e.stack : String(e)));

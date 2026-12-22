// Check page of the NURBS and Marching Cubes experiment: the results drawn as ordinary meshes, lit from the camera
// with back faces culled, and judged by readback. Background is green; a lit white surface never is.

import { buildMesh, type MeshRanges } from '../../src/asset/mesh-builder.ts';
import type { Geometry } from '../../src/asset/primitives.ts';
import { createEngine } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { marchingCubes, sampleField } from './marching-cubes.ts';
import { createNurbsSurface, nurbsSphere, tessellateNurbs, type NurbsSurface } from './nurbs.ts';

const SIZE = 192, SCALE = SIZE / 3;

/** Two patches over x in [-1.2, 1.2] with a shared edge that bends in x, so unequal samplings of it would gap. */
function patches(): NurbsSurface[] {
  const edgeX = [0, 0.7, -0.7, 0.45, 0], y = [-1.2, -0.6, 0, 0.6, 1.2], knots = [0, 0, 0, 0, 0.5, 1, 1, 1, 1];
  return [-1, 1].map((side) => {
    const columns = side < 0 ? [null, -0.9, edgeX] : [edgeX, 0.9, null];
    const points = columns.flatMap((column) => y.flatMap((py, j) => {
      const x = Array.isArray(column) ? column[j] : column ?? 1.2 * side;
      return [x, py, Array.isArray(column) ? 0.2 * (j % 2) : 0.1 * (j % 3)];
    }));
    return createNurbsSurface({ name: side < 0 ? 'left' : 'right', degreeU: 2, degreeV: 3, knotsU: [0, 0, 0, 1, 1, 1], knotsV: knots, points });
  });
}

function without(g: Geometry, drop: (triangle: number[]) => boolean): Geometry {
  const indices: number[] = [];
  for (let i = 0; i < g.indices.length; i += 3) {
    const triangle = Array.from(g.indices.subarray(i, i + 3));
    if (!drop(triangle)) indices.push(...triangle);
  }
  return { ...g, indices: Uint32Array.from(indices) };
}

async function main(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const canvas = document.createElement('canvas');
  canvas.id = 'live';
  canvas.width = canvas.height = SIZE;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    engine.post.dither = 0;
    const camera = engine.createCamera();
    camera.projection = 'orthographic';
    camera.height = 3; camera.near = 0.1; camera.far = 15;
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let time = 0, shown = 0;
    const gallery = document.createElement('canvas');
    gallery.width = 5 * SIZE; gallery.height = 2 * (SIZE + 20);
    document.body.append(gallery);
    // A plain 2D canvas can come out empty in screenshots under Vulkan in gamescope (docs/development/gpu-testing.md).
    const sheet = gallery.getContext('2d', { willReadFrequently: true })!;
    sheet.fillStyle = '#ddd';
    sheet.font = '11px system-ui, sans-serif';

    async function draw(name: string, parts: readonly Geometry[], ranges?: MeshRanges) {
      const meshes = parts.map((part, i) => buildMesh({ name: `${name} ${i}`, ...part, ranges }));
      const scene = await engine.createScene({
        meshes, materials: [{ name: 'chalk', color: [0.8, 0.8, 0.8], roughness: 1 }],
        statics: meshes.map((_, mesh) => ({ mesh, position: [0, 0, 0] })),
        lights: [{ kind: 'directional', direction: [0, 0, -1], intensity: 2 }],
      });
      scene.clearColor.set([0, 0.6, 0]);
      engine.frame(scene, camera, time += 16);
      engine.frame(scene, camera, time += 16);
      const pixels = readCanvas(canvas);
      const { triangles, gpuErrors, lateCompiles } = engine.stats;
      const expected = parts.reduce((sum, part) => sum + part.indices.length / 3, 0);
      check(`${name}: drawn`, gpuErrors === 0 && lateCompiles === 0 && triangles === expected, { triangles, expected, gpuErrors, lateCompiles });
      scene.destroy();

      const column = shown % 5 * SIZE, row = Math.floor(shown++ / 5) * (SIZE + 20);
      sheet.putImageData(new ImageData(new Uint8ClampedArray(pixels), SIZE, SIZE), column, row);
      sheet.fillText(`${name} (${expected})`, column + 3, row + SIZE + 14);

      // World position of a pixel's centre on the z = 0 plane.
      const where = (i: number): [number, number] => [(i % SIZE + 0.5 - SIZE / 2) / SCALE, (SIZE / 2 - Math.floor(i / SIZE) - 0.5) / SCALE];
      const background = (i: number): boolean => pixels[i * 4 + 1] > pixels[i * 4] + 30 && pixels[i * 4 + 1] > pixels[i * 4 + 2] + 30;
      return {
        /** Background pixels among those whose position passes. */
        holes(region: (x: number, y: number) => boolean): { holes: number; of: number } {
          let holes = 0, of = 0;
          for (let i = 0; i < SIZE * SIZE; i++) {
            if (!region(...where(i))) continue;
            of++;
            if (background(i)) holes++;
          }
          return { holes, of };
        },
        luma: (x: number, y: number): number => pixels[(Math.floor(SIZE / 2 - y * SCALE) * SIZE + Math.floor(SIZE / 2 + x * SCALE)) * 4],
      };
    }

    const radius = (x: number, y: number): number => Math.hypot(x, y);
    const ball = (x: number, y: number, z: number): number => 1 - Math.hypot(x, y, z);
    const origin = [-1.2, -1.2, -1.2] as const;
    const cubes = marchingCubes(sampleField(ball, [24, 24, 24], 0.1, origin), { maxTriangles: 20000 });
    const nurbs = tessellateNurbs(nurbsSphere(1), { segments: { u: 48, v: 24 }, maxTriangles: 2208 });
    for (const [name, geometry] of [['marching cubes sphere', cubes], ['nurbs sphere', nurbs]] as const) {
      const image = await draw(name, [geometry]);
      const inside = image.holes((x, y) => radius(x, y) < 0.95), outside = image.holes((x, y) => radius(x, y) > 1.04);
      check(`${name}: whole disc`, inside.holes === 0 && outside.holes === outside.of, { inside: inside.holes, outsideNotBackground: outside.of - outside.holes });
      // Lit along the view: outward normals are bright in the middle and darker towards the rim.
      const centre = image.luma(0, 0), rim = image.luma(0.9, 0);
      check(`${name}: normals face out`, centre > 150 && rim < centre - 30, { centre, rim });
    }

    const reversed = { ...cubes, indices: cubes.indices.slice().reverse() };
    const inward = await draw('control: winding reversed', [reversed]);
    // Only the ambient light reaches them, so the centre falls below what the check above asks of a sphere.
    check('control: reversed winding shows the unlit far side', inward.luma(0, 0) < 150, { centre: inward.luma(0, 0) });
    const punctured = await draw('control: triangles removed', [without(cubes, (t) => t.every((i) => cubes.positions[i * 3 + 2] > 0.9))]);
    const hole = punctured.holes((x, y) => radius(x, y) < 0.95);
    check('control: the hole count sees a removed cap', hole.holes > 100, hole);

    const ring = (x: number, y: number, z: number): number => 0.3 - Math.hypot(Math.hypot(x, y) - 0.9, z);
    const torus = marchingCubes(sampleField(ring, [28, 28, 8], 0.1, [-1.4, -1.4, -0.4]), { maxTriangles: 20000 });
    const donut = await draw('marching cubes torus', [torus]);
    const body = donut.holes((x, y) => radius(x, y) > 0.66 && radius(x, y) < 1.14), middle = donut.holes((x, y) => radius(x, y) < 0.54);
    check('torus: ring without holes around an open middle', body.holes === 0 && middle.holes === middle.of, { ring: body.holes, middle: middle.of - middle.holes });

    // Two chunks as two meshes. Separate meshes need the same quantisation ranges to keep the seam.
    const chunks = [0, 12].map((from) => marchingCubes(sampleField(ball, [12, 24, 24], 0.1, origin, [from, 0, 0]), { maxTriangles: 20000 }));
    const box = { aabbMin: [...origin], aabbMax: [1.2, 1.2, 1.2] };
    const joined = await draw('two chunks, two meshes', chunks, box);
    const seam = joined.holes((x, y) => radius(x, y) < 0.95);
    check('chunks: no crack', seam.holes === 0, seam);

    const [left, right] = patches();
    const flat = (x: number, y: number): boolean => Math.abs(x) < 1.1 && Math.abs(y) < 1.1;
    const merged = tessellateNurbs([left, right], { segments: [{ u: 6, v: 5 }, { u: 24, v: 31 }], maxTriangles: 4000 });
    const one = (await draw('nurbs patches 6x5 and 24x31', [merged])).holes(flat);
    check('patches: no crack at unequal densities', one.holes === 0, one);
    const apart = [
      tessellateNurbs(left, { segments: { u: 6, v: 5, edges: { uMax: 31 } }, maxTriangles: 4000 }),
      tessellateNurbs(right, { segments: { u: 24, v: 31 }, maxTriangles: 4000 }),
    ];
    const two = (await draw('the same, two meshes', apart, { aabbMin: [-1.25, -1.25, -0.25], aabbMax: [1.25, 1.25, 0.25] })).holes(flat);
    check('patches: no crack between two meshes', two.holes === 0, two);
    const unmatched = [
      tessellateNurbs(left, { segments: { u: 6, v: 5 }, maxTriangles: 4000 }),
      apart[1],
    ];
    const gap = (await draw('control: edge sampled 5 and 31', unmatched)).holes(flat);
    check('control: unequal edge samplings leave a crack', gap.holes > 0, gap);
  } finally { engine.destroy(); }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch((e: unknown) => fail(e instanceof Error ? e.message + '\n' + e.stack : String(e)));

// Extruded 3D text from an application-supplied TrueType font and extruded SVG outlines, measured on screen: the
// lit pixels of a front view must cover the area of the outlines, with their holes open.
// Run node tools/build.ts && node tools/shot.ts --page examples/text-3d-check/index.html --url-params "backend=webgl2"
import { buildMesh, createEngine, geometry, lookAt, type MeshDesc } from '../../src/index.ts';
import { parseFont, textShapes } from '../../src/asset/font.ts';
import { svgPathShapes, type OutlineShape } from '../../src/asset/svg.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent } from '../shared/content.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { FONT_GPOS } from './font-fixture.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 960, H = 540;
/** Pixels per world unit in the front view. */
const PPM = 160;

/** One mesh per shape: extrude takes one outer ring and its holes. */
function solids(name: string, shapes: readonly OutlineShape[], material: number): MeshDesc[] {
  return shapes.map((s, i) => {
    const g = geometry.extrude(s, { depth: 0.4 });
    return buildMesh({ name: `${name}${i}`, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });
  });
}

async function main(): Promise<void> {
  harness.stats.checks = checks;
  const font = parseFont(Uint8Array.from(atob(FONT_GPOS), c => c.charCodeAt(0)));
  const line = textShapes(font, 'ZORZA', { size: 1.2, tracking: 0.05 });
  // A badge: a ring and a dot in it, from one path.
  const badge = svgPathShapes('M50 0A50 50 0 1 1 -50 0A50 50 0 1 1 50 0ZM30 0A30 30 0 1 0 -30 0A30 30 0 1 0 30 0ZM12 0A12 12 0 1 1 -12 0A12 12 0 1 1 12 0Z', { tolerance: 0.05 })
    .map(s => { const scale = 1 / 100, map = (p: readonly [number, number]): [number, number] => [p[0] * scale, p[1] * scale - 0.9];
      const { shape, holes } = s.extractPoints(); const out = geometry.shape(shape.map(map)); out.holes.push(...holes.map(h => h.map(map))); return out; });

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  harness.stats.backend = engine.backend;
  engine.post.toneMapper = 'none';
  engine.post.bloom = 0;
  engine.post.dither = 0;
  const content = contentBuilder();
  const white = addMaterial(content, { name: 'white', unlit: true, color: [1, 1, 1] });
  const left = -line.width / 2;
  const placed = [...line.glyphs.flatMap(g => solids(`glyph${g.x}-`, g.shapes, white)).map(mesh => ({ mesh, x: left })),
    ...solids('badge', badge, white).map(mesh => ({ mesh, x: 0 }))];
  for (const { mesh, x } of placed) addStatic(content, { mesh: addMesh(content, mesh), position: [x, 0, 0], castShadows: false });
  const scene = await engine.createScene(finishContent(content));
  scene.clearColor.fill(0);
  const front = engine.createCamera({ projection: 'orthographic', height: H / PPM, near: 0.1, far: 20 });
  lookAt(front, 0, 0, 8, 0, 0, 0);
  let time = 0;
  for (let i = 0; i < 3; i++) engine.frame(scene, front, time += 17);
  const pixels = readCanvas(canvas);
  check('no GPU errors', engine.stats.gpuErrors === 0, { errors: engine.stats.gpuErrors });

  const lit = (x: number, y: number): boolean => pixels[(Math.floor(H / 2 - y * PPM) * W + Math.floor(W / 2 + x * PPM)) * 4] > 128;
  // Coverage, with antialiased edge pixels counting by their value in linear light.
  const covered = (from: number, to: number): number => {
    let sum = 0;
    for (let row = from; row < to; row++) for (let col = 0; col < W; col++) {
      const v = pixels[(row * W + col) * 4] / 255;
      sum += v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }
    return sum;
  };
  // The glyph areas in font units (1000 to the em): Z, O, R, Z, A.
  const units = 198200 + 250000 + 241550 + 198200 + 198200;
  const textArea = units * (1.2 / 1000) ** 2 * PPM * PPM;
  const textPixels = covered(0, Math.floor(H / 2));
  check('text covers the area of its glyphs', Math.abs(textPixels / textArea - 1) < 0.01, { pixels: textPixels, expected: textArea });
  const badgeArea = Math.PI * (0.5 ** 2 - 0.3 ** 2 + 0.12 ** 2) * PPM * PPM;
  const badgePixels = covered(Math.floor(H / 2) + 20, H);
  check('the badge covers its ring and dot', Math.abs(badgePixels / badgeArea - 1) < 0.015, { pixels: badgePixels, expected: badgeArea });
  const o = line.glyphs[1], cx = left + o.x + 0.35 * 1.2, cy = 0.35 * 1.2;
  check('the counter of O is open', !lit(cx, cy) && lit(cx - 0.22 * 1.2, cy), { centre: lit(cx, cy), ring: lit(cx - 0.22 * 1.2, cy) });
  check('the badge has its hole', !lit(0.2, -0.9) && lit(0.4, -0.9) && lit(0, -0.9), { gap: lit(0.2, -0.9), ring: lit(0.4, -0.9), dot: lit(0, -0.9) });
  harness.stats.glyphs = line.glyphs.length;

  // What the page shows: the same solids lit, seen from the side, so their walls appear.
  engine.destroy();
  canvas.remove();
  const show = document.createElement('canvas');
  show.width = W; show.height = H;
  document.body.append(show);
  const shown = await createEngine(show, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  const lively = contentBuilder();
  const gold = addMaterial(lively, { name: 'gold', color: [1, 0.72, 0.3], metallic: 1, roughness: 0.35 });
  for (const { mesh, x } of placed) {
    const copy = { ...mesh, submeshes: mesh.submeshes.map(s => ({ ...s, material: gold })) };
    addStatic(lively, { mesh: addMesh(lively, copy), position: [x, 0, 0], castShadows: false });
  }
  const view = await shown.createScene(finishContent(lively));
  const camera = shown.createCamera(Math.PI / 5, 0.1);
  lookAt(camera, -2.6, 1.2, 5.2, 0, -0.1, 0);
  shown.start(view, camera, undefined, () => {
    harness.frame++;
    if (harness.frame === 3) finishChecks();
  });
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));

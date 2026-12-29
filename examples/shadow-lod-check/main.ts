// Coarser shadow casters (buildClusterMesh shadowError), on both backends. Rocks under a sun, a spot and a point light,
// one rock behind the camera and one whose clusters page in. The picture with the cut is held against the twin whose full
// meshes cast: over the frame, along the contact lines, in the penumbrae, and frame by frame while the camera creeps.
//   node tools/build.ts && node tools/shot.ts --page examples/shadow-lod-check/index.html [--url-params backend=webgl2]
import { createEngine, lookAt, type SceneContent } from '../../src/index.ts';
import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { buildClusterMesh, ClusterGroupStream, packClusterGroups } from '../../src/cluster-lod/index.ts';
import { DRAW_FIELDS, D_GEOMETRY } from '../../src/render/draw-list.ts';
import { check, checks, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 640, H = 360;
/** Object-space error of the caster cut under test. */
const ERROR = 0.02;
/** A pixel differs when a channel is further apart than this, of 255: a step a viewer can find flipping two pictures. */
const STEP = 8;
/** Frames of the creeping camera, and how far it moves in each, in world units (about half a pixel at the rocks). */
const CREEP = 90, CREEP_STEP = 0.01;

/** A bumpy welded sphere, so that the cut has a silhouette to lose. */
function rock(shadowError: number | undefined) {
  const g = sphere(1, 96, 64);
  const positions = Float32Array.from(g.positions);
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i], positions[i + 1], positions[i + 2]];
    const k = 1 + 0.18 * Math.sin(5 * x + 2 * z) * Math.sin(4 * y - 3 * x);
    positions.set([x * k, y * k, z * k], i);
  }
  return buildClusterMesh({ name: 'rock', positions, indices: g.indices, normals: g.normals!, uvs: g.uvs! }, { shadowError });
}

interface Options {
  /** The caster cut of the resident rocks. */
  readonly cut?: number;
  /** The caster cut of the mesh the paged rock was packed from. */
  readonly pagedCut?: number;
  readonly shadows?: boolean;
  readonly behind?: boolean;
  readonly paged?: boolean;
}

/** Where the five resident rocks in front and the paged one stand. */
const ROCKS = [-2, -1, 0, 1, 2].map(i => [i * 2.8, 0.7, -2] as const);
const PAGED = [1.4, 0.7, 0.8] as const;

async function open({ cut, pagedCut = cut, shadows = true, behind = true, paged = true }: Options) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0 });
  const ground = box(40, 1, 40), mesh = rock(cut);
  const { manifest, pages } = packClusterGroups(rock(pagedCut), 8192);
  const stream = await ClusterGroupStream.open(manifest, async i => pages[i], { budgetBytes: 4 << 20, maxInFlight: 64, uploadBytesPerFrame: 16 << 20 });
  const statics: NonNullable<SceneContent['statics']>[number][] = [{ mesh: 0, position: [0, -0.5, 0] }];
  for (const position of ROCKS) statics.push({ mesh: 1, position: [...position], scale: 0.9 });
  if (behind) statics.push({ mesh: 1, position: [0, 4, 12], scale: 1.4 });
  if (paged) statics.push({ mesh: 2, position: [...PAGED], scale: 0.9 });
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'ground', positions: ground.positions, indices: ground.indices, normals: ground.normals }), mesh, stream.mesh],
    materials: [{ color: [0.7, 0.7, 0.7], roughness: 0.9 }],
    statics,
    lights: [
      { kind: 'directional', direction: [0.1, -0.35, -0.93], intensity: 2, castShadows: shadows, shadow: { distance: 30 } },
      { kind: 'spot', position: [-4, 6, 1], direction: [0.2, -1, -0.45], range: 14, innerAngle: 0.5, outerAngle: 0.75, color: [1, 0.8, 0.6], intensity: 90, castShadows: shadows },
      { kind: 'point', position: [4.2, 2.2, 0.2], range: 8, color: [0.6, 0.7, 1], intensity: 18, castShadows: shadows },
    ],
  });
  const camera = engine.createCamera({ fovY: Math.PI / 3, near: 0.1, far: 100 });
  let frames = 0;
  /** One frame with the camera moved `shift` to the side. Pages are asked for first, as an app does. */
  const draw = (shift = 0): Uint8ClampedArray => {
    lookAt(camera, shift, 4.5, 8, shift, 0, -1);
    stream.update();
    engine.frame(scene, camera, ++frames * 1000 / 60);
    return readCanvas(canvas);
  };
  /** Frames until every page the views ask for is resident, then two more so that the shadows see them. */
  const settle = async (): Promise<Uint8ClampedArray> => {
    for (let i = 0; i < 120; i++) {
      draw();
      await new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); });
      if (i > 3 && stream.settled) break;
    }
    if (!stream.settled) throw new Error('the paged rock did not finish loading');
    draw();
    return draw();
  };
  /** What the shadow lists draw: index counts of ranged rock draws, and whether any list has ranges at all. */
  const casters = () => {
    const { lists } = scene.internal.shadows, geometry = (scene.internal as unknown as { arena: { geometry: { mesh: ArrayLike<number> } } }).arena.geometry;
    const rockCounts = new Set<number>(), pagedCounts = new Set<number>();
    let ranged = 0, cast = 0;
    for (const list of lists) {
      if (list.ranges === undefined) continue;
      for (let k = 0; k < list.count; k++) {
        const row = geometry.mesh[list.data[k * DRAW_FIELDS + D_GEOMETRY]], count = list.ranges[2 * k + 1];
        ranged++;
        if (row === 1) { rockCounts.add(count); cast++; }
        if (row === 2) pagedCounts.add(count);
      }
    }
    return { ranged, cast, rockCounts: [...rockCounts], pagedCounts: [...pagedCounts] };
  };
  const close = (): void => { engine.destroy(); stream.destroy(); canvas.remove(); };
  return { draw, settle, casters, close, camera, full: mesh.submeshes[0].indexCount, cut: mesh.clusterLod?.caster?.[1] };
}

async function picture(options: Options) {
  const world = await open(options);
  const pixels = await world.settle(), casters = world.casters();
  world.close();
  return { pixels, casters, full: world.full, cut: world.cut };
}

const differs = (a: Uint8ClampedArray, b: Uint8ClampedArray, p: number): boolean =>
  Math.max(Math.abs(a[4 * p] - b[4 * p]), Math.abs(a[4 * p + 1] - b[4 * p + 1]), Math.abs(a[4 * p + 2] - b[4 * p + 2])) > STEP;

/** Share of differing pixels, in percent, over the frame or over the pixels of a mask. */
function share(a: Uint8ClampedArray, b: Uint8ClampedArray, mask?: Uint8Array): number {
  let n = 0, all = 0;
  for (let p = 0; p < W * H; p++) {
    if (mask !== undefined && mask[p] === 0) continue;
    all++;
    if (differs(a, b, p)) n++;
  }
  return all ? Math.round(n / all * 1e5) / 1e3 : 0;
}

const count = (mask: Uint8Array): number => mask.reduce((a, b) => a + b, 0);

/** The band of 4 pixels to each side of a shadow's edge: where the twin and the unshadowed picture stop differing. */
function penumbra(full: Uint8ClampedArray, unshadowed: Uint8ClampedArray): Uint8Array {
  const shadowed = new Uint8Array(W * H), band = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) shadowed[p] = differs(full, unshadowed, p) ? 1 : 0;
  for (let y = 4; y < H - 4; y++) for (let x = 4; x < W - 4; x++) {
    const p = y * W + x, s = shadowed[p];
    if (shadowed[p - 4] !== s || shadowed[p + 4] !== s || shadowed[p - 4 * W] !== s || shadowed[p + 4 * W] !== s) band[p] = 1;
  }
  return band;
}

/** Windows of 9 × 9 pixels along the circle in which each rock in front meets the ground. */
function contactLine(viewProj: ArrayLike<number>): Uint8Array {
  const m = viewProj, mask = new Uint8Array(W * H);
  // A rock of scale 0.9 centred 0.7 above the ground cuts it in a circle of about this radius.
  const radius = Math.sqrt(0.9 ** 2 - 0.7 ** 2);
  for (const [x0, , z0] of [...ROCKS, PAGED]) for (let a = 0; a < 48; a++) {
    const x = x0 + radius * Math.cos(a * Math.PI / 24), z = z0 + radius * Math.sin(a * Math.PI / 24);
    const w = m[3] * x + m[11] * z + m[15];
    const sx = Math.round(((m[0] * x + m[8] * z + m[12]) / w + 1) * W / 2), sy = Math.round((1 - (m[1] * x + m[9] * z + m[13]) / w) * H / 2);
    for (let j = Math.max(0, sy - 4); j < Math.min(H, sy + 5); j++) for (let i = Math.max(0, sx - 4); i < Math.min(W, sx + 5); i++) mask[j * W + i] = 1;
  }
  return mask;
}

try {
  const twin = await open({});
  const full = await twin.settle(), fullCasters = twin.casters(), contact = contactLine(twin.camera.viewProj);
  twin.close();
  const cut = await picture({ cut: ERROR });
  const unshadowed = await picture({ shadows: false }), alone = await picture({ behind: false }), unpaged = await picture({ paged: false });
  const plainPages = await picture({ cut: ERROR, pagedCut: undefined });
  const band = penumbra(full, unshadowed.pixels);

  check('without shadowError no shadow list takes an index range', fullCasters.ranged === 0, { ranged: fullCasters.ranged });
  check('the cut is under half of the full mesh', cut.cut !== undefined && cut.cut < cut.full / 2, { cut: cut.cut ?? 0, full: cut.full });
  check('every resident rock a light draws is the cut, in several views', cut.casters.cast >= 3 && cut.casters.rockCounts.length === 1 && cut.casters.rockCounts[0] === cut.cut,
    { draws: cut.casters.cast, indices: cut.casters.rockCounts.join(' ') });
  check('the scene has shadows, contacts and penumbrae to lose', share(full, unshadowed.pixels) > 3 && count(contact) > 500 && count(band) > 2000,
    { percent: share(full, unshadowed.pixels), contactPixels: count(contact), penumbraPixels: count(band) });
  check('the rock behind the camera throws a shadow into view', share(full, alone.pixels) > 1, { percent: share(full, alone.pixels) });
  check('the paged rock is in the picture', share(full, unpaged.pixels) > 1, { percent: share(full, unpaged.pixels) });
  check('paged clusters cast as before: shadowError in their source changes nothing', share(cut.pixels, plainPages.pixels) === 0, { percent: share(cut.pixels, plainPages.pixels) });
  check('the cut keeps the whole picture', share(full, cut.pixels) < 0.5, { percent: share(full, cut.pixels) });
  check('the cut keeps the contact lines', share(full, cut.pixels, contact) < 2, { percent: share(full, cut.pixels, contact) });
  check('the cut keeps the penumbrae', share(full, cut.pixels, band) < 3, { percent: share(full, cut.pixels, band) });

  // Popping: the two twins side by side while the camera creeps. A caster that switched detail would make the
  // difference jump between frames; a fixed cut can only move with the picture.
  const a = await open({}), b = await open({ cut: ERROR });
  await a.settle();
  await b.settle();
  let worst = 0, jump = 0, last = -1;
  const indices = new Set<number>();
  for (let i = 0; i < CREEP; i++) {
    const s = share(a.draw(i * CREEP_STEP), b.draw(i * CREEP_STEP));
    for (const n of b.casters().rockCounts) indices.add(n);
    worst = Math.max(worst, s);
    if (last >= 0) jump = Math.max(jump, Math.abs(s - last));
    last = s;
  }
  jump = Math.round(jump * 1e3) / 1e3;
  a.close();
  b.close();
  check('a creeping camera never changes what casts', indices.size === 1, { frames: CREEP, indices: [...indices].join(' ') });
  check('no frame of the creep leaves the twin, and the difference does not jump', worst < 0.5 && jump < 0.1, { worstPercent: worst, largestJumpPoints: jump });
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const beat = (): void => { harness.frame++; requestAnimationFrame(beat); };
  requestAnimationFrame(beat);
} catch (error) {
  harness.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
}

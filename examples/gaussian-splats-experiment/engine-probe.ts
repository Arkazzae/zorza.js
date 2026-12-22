// How far the public API takes splats today: a custom material definition (RFC 20 rung 2, WebGPU only) over one mesh
// of quads, one quad per place in the order. The splat data and the order are RGBA8 data textures; a new order is a
// writeTextureRegion in a scene edit. The engine gives the reverse-Z depth test against what is already drawn, and
// blends in linear light, not in the space the splat colours were trained in.

import { createEngine, lookAt, type Engine, type EditTextureDesc, type Scene, type ShaderDesc } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import { check, harness, readCanvas } from '../lifecycle/harness.ts';
import { analyticCases, SIZE, type Case } from './cases.ts';
import type { SplatScene } from './ply.ts';
import { BLUR, createProjected, CUTOFF, MAX_SIGMA, projectSplat } from './project.ts';
import { difference, referenceImage } from './reference.ts';
import { DepthSorter } from './sort.ts';
import { syntheticScene, writeSplatPly } from './synthetic.ts';
import { readSplatPly } from './ply.ts';

/** Texels per row of both data textures, and texels per splat: position, covariance, colour. */
const ROW = 1024, TEXELS = 10;

const SPLATS: ShaderDesc = {
  name: 'gaussian-splats',
  blend: 'premultiplied', cull: 'none', fog: false, compat: 'omit',
  // The quads' own positions are indices: the bounds must cover wherever the program puts them.
  maxDisplacement: 100000,
  params: { viewport: 'vec2f', blur: 'f32' },
  textures: ['splatData', 'splatOrder'],
  varyings: { color: 'vec4f', corner: 'vec2f' },
  wgsl: `fn dataWord(k: u32) -> u32 {
    let b = vec4u(textureLoad(splatData, vec2i(i32(k % ${ROW}u), i32(k / ${ROW}u)), 0) * 255.0 + vec4f(0.5));
    return b.x | (b.y << 8u) | (b.z << 16u) | (b.w << 24u);
  }
  fn dataFloat(k: u32) -> f32 { return bitcast<f32>(dataWord(k)); }
  fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let slot = u32(v.position.x + 0.5) + ${ROW}u * u32(v.position.y + 0.5);
    let o = vec4u(textureLoad(splatOrder, vec2i(i32(slot % ${ROW}u), i32(slot / ${ROW}u)), 0) * 255.0 + vec4f(0.5));
    let at = (o.x | (o.y << 8u) | (o.z << 16u)) * ${TEXELS}u;
    let world = toWorld(vec3f(dataFloat(at), dataFloat(at + 1u), dataFloat(at + 2u)));
    let clip = toClip(world);
    let color = textureLoad(splatData, vec2i(i32((at + 9u) % ${ROW}u), i32((at + 9u) / ${ROW}u)), 0);
    let corner = v.uv * 2.0 - 1.0;
    var out = vec4f(0.0, 0.0, 2.0, 1.0);
    if (clip.w > 0.05) {
      // toClip is affine in the world position, so unit steps give the matrix's columns.
      let dx = toClip(world + vec3f(1.0, 0.0, 0.0)) - clip;
      let dy = toClip(world + vec3f(0.0, 1.0, 0.0)) - clip;
      let dz = toClip(world + vec3f(0.0, 0.0, 1.0)) - clip;
      let ndc = clip.xy / clip.w;
      let ju = (vec3f(dx.x, dy.x, dz.x) - ndc.x * vec3f(dx.w, dy.w, dz.w)) * (0.5 * v.params.viewport.x / clip.w);
      let jv = (vec3f(dx.y, dy.y, dz.y) - ndc.y * vec3f(dx.w, dy.w, dz.w)) * (0.5 * v.params.viewport.y / clip.w);
      let cov = mat3x3f(
        dataFloat(at + 3u), dataFloat(at + 4u), dataFloat(at + 5u),
        dataFloat(at + 4u), dataFloat(at + 6u), dataFloat(at + 7u),
        dataFloat(at + 5u), dataFloat(at + 7u), dataFloat(at + 8u));
      let cu = cov * ju;
      let xx = dot(ju, cu) + v.params.blur;
      let xy = dot(jv, cu);
      let yy = dot(jv, cov * jv) + v.params.blur;
      let mean = 0.5 * (xx + yy);
      let spread = length(vec2f(0.5 * (xx - yy), xy));
      let major = mean + spread;
      let minor = max(mean - spread, 0.0);
      var axis = select(vec2f(xy, major - xx), vec2f(major - yy, xy), xx >= yy);
      let norm = length(axis);
      axis = select(vec2f(1.0, 0.0), axis / norm, norm > 0.000001 * mean);
      let offset = axis * (corner.x * ${CUTOFF}.0 * min(sqrt(major), ${MAX_SIGMA}.0))
        + vec2f(-axis.y, axis.x) * (corner.y * ${CUTOFF}.0 * min(sqrt(minor), ${MAX_SIGMA}.0));
      out = vec4f(clip.xy + offset * 2.0 / v.params.viewport * clip.w, clip.z, clip.w);
    }
    return MaterialVertexOut(out, world, vec3f(0.0, 0.0, 1.0), MaterialVaryings(color, corner));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    let r2 = dot(f.varyings.corner, f.varyings.corner);
    let c = f.varyings.color;
    let alpha = select(0.0, c.a * exp(${(-0.5 * CUTOFF * CUTOFF).toFixed(3)} * r2), r2 <= 1.0);
    let low = c.rgb / 12.92;
    let high = pow((c.rgb + vec3f(0.055)) / 1.055, vec3f(2.4));
    return vec4f(select(high, low, c.rgb <= vec3f(0.04045)) * alpha, alpha);
  }`,
};

function dataTexture(words: Uint32Array, editable: boolean): EditTextureDesc {
  const height = Math.max(1, Math.ceil(words.length / ROW)), data = new Uint8Array(ROW * height * 4);
  data.set(new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
  return { usage: 'orm', colorSpace: 'linear', mipmaps: false, editable, image: { width: ROW, height, data } };
}

function splatWords(scene: SplatScene): Uint32Array {
  const words = new Uint32Array(scene.count * TEXELS), floats = new Float32Array(words.buffer), bytes = new Uint8Array(words.buffer);
  for (let i = 0; i < scene.count; i++) {
    floats.set(scene.positions.subarray(i * 3, i * 3 + 3), i * TEXELS);
    floats.set(scene.covariances.subarray(i * 6, i * 6 + 6), i * TEXELS + 3);
    bytes.set(scene.colors.subarray(i * 4, i * 4 + 4), (i * TEXELS + 9) * 4);
  }
  return words;
}

/** Quad `slot` carries its slot in x and y, so the 16-bit vertex positions hold it exactly. */
function quads(count: number) {
  const positions = new Float32Array(count * 12), uvs = new Float32Array(count * 8), indices = new Uint32Array(count * 6);
  for (let s = 0; s < count; s++) {
    for (let k = 0; k < 4; k++) {
      positions.set([s % ROW, Math.floor(s / ROW), 0], s * 12 + k * 3);
      uvs.set([k & 1, k >> 1], s * 8 + k * 2);
    }
    indices.set([0, 1, 2, 2, 1, 3].map((k) => s * 4 + k), s * 6);
  }
  return buildMesh({ name: 'splat-quads', material: 0, positions, uvs, indices, wideIndices: count * 4 > 65535 });
}

/** A scene of the splats over the triangles (their colour read as encoded, like the reference), in an editable scene. */
async function build(engine: Engine, viewport: readonly [number, number], splats: SplatScene, order: Uint32Array, triangles: Float32Array, blur: number): Promise<Scene> {
  // The engine clears to its own colour, the reference to black: without a wall, a black one stands far behind.
  const behind = new Float32Array([[-9, -9], [9, -9], [9, 9], [-9, -9], [9, 9], [-9, 9]].flatMap(([x, y]) => [x, y, -3, 0, 0, 0]));
  const wall = triangles.length ? triangles : behind, corners = wall.length / 6;
  const color = [0, 1, 2].map((c) => srgbToLinear(wall[3 + c])) as [number, number, number];
  const meshes = [quads(splats.count), buildMesh({
    name: 'wall', material: 1,
    positions: Array.from({ length: corners }, (_, i) => [...wall.subarray(i * 6, i * 6 + 3)]).flat(),
    uvs: new Float32Array(corners * 2), indices: Array.from({ length: corners }, (_, i) => i),
  })];
  return engine.createScene({
    textures: [dataTexture(splatWords(splats), false), dataTexture(order, true)],
    materials: [
      { shader: SPLATS.name, hookTextures: { splatData: 0, splatOrder: 1 }, hookParams: { viewport: [...viewport], blur } },
      { unlit: true, color, doubleSided: true },
    ],
    meshes,
    statics: meshes.map((_, mesh) => ({ mesh, merge: false })),
  }, { shaders: [SPLATS], editable: true });
}

async function start(backend: 'webgpu' | 'webgl2', width: number, height: number, messages: string[]): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60, onError: (m) => messages.push(m) });
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  return { engine, canvas };
}

/**
 * Whether the pixel centre lies within half a pixel of a splat's cut-off ellipse. Over black, linear blending encodes
 * the alpha left there (0.011 x opacity) to as much as 16/255, so which side a pixel falls on is not an opacity error.
 */
function onRim(c: Case): (x: number, y: number) => boolean {
  const splats = Array.from(c.order, (i) => {
    const p = createProjected();
    projectSplat(c.view.viewProj, SIZE, SIZE, c.view.near, c.scene.positions, c.scene.covariances, i, c.view.blur, p);
    return p;
  });
  return (x, y) => splats.some((p) => {
    const dx = x - p.x, dy = y - p.y, det = p.xx * p.yy - p.xy * p.xy;
    const d = Math.sqrt((p.yy * dx * dx - 2 * p.xy * dx * dy + p.xx * dy * dy) / det);
    return Math.abs(d - CUTOFF) * (Math.hypot(dx, dy) / d) < 0.5;
  });
}

export async function engineProbe(backend: 'webgpu' | 'webgl2'): Promise<void> {
  const messages: string[] = [];
  const { engine, canvas } = await start(backend, SIZE, SIZE, messages);
  const camera = engine.createCamera({ fovY: 2 * Math.atan(0.4), near: 0.05 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const shot = async (c: Case): Promise<Uint8ClampedArray> => {
    const scene = await build(engine, [SIZE, SIZE], c.scene, c.order, c.triangles, c.view.blur);
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 16);
    const image = readCanvas(canvas);
    scene.destroy();
    return image;
  };
  for (const c of analyticCases()) {
    const image = await shot(c);
    const mid = (128 * SIZE + 128) * 4, measured = `${image[mid]},${image[mid + 1]},${image[mid + 2]}`;
    if (backend === 'webgl2') {
      // The definition cannot run: nothing of the splats may appear, only the wall or the clear colour.
      harness.stats[c.name] = measured;
      continue;
    }
    const rim = onRim(c), skip = (x: number, y: number): boolean => c.skip(x, y) || rim(x, y);
    const whole = difference(image, referenceImage(c.scene, c.order, c.view, SIZE, SIZE, c.surface, c.skip, true));
    const linear = difference(image, referenceImage(c.scene, c.order, c.view, SIZE, SIZE, c.surface, skip, true));
    const encoded = difference(image, referenceImage(c.scene, c.order, c.view, SIZE, SIZE, c.surface, c.skip));
    // 4, not 2: the engine's HDR target is rg11b10ufloat here, whose blue channel has five mantissa bits.
    check(`engine: ${c.name}`, linear.max <= 4, { max: linear.max, maxWithRim: whole.max, over2: linear.over2, worst: linear.worst, againstEncodedSpaceBlend: encoded.max, centre: measured });
  }
  canvas.remove();
  engine.destroy();

  // A larger scene: frame cost, and what a new order costs through the edit API.
  const count = Number(new URLSearchParams(location.search).get('count') ?? 100000);
  const splats = readSplatPly(writeSplatPly(syntheticScene(count)), { maxSplats: count });
  const { engine: big } = await start(backend, 1280, 720, messages);
  const view = big.createCamera({ fovY: 0.9, near: 0.05 });
  lookAt(view, 0, 1.6, 5, 0, -0.2, 0);
  const sorter = new DepthSorter(count), order = new Uint32Array(count);
  const length = Math.hypot(1.8, 5);
  sorter.sort(splats.positions, 0, -1.8 / length, -5 / length, order);
  const corners = [[0.3, -1.2], [2.1, -1.2], [2.1, 0.4], [0.3, -1.2], [2.1, 0.4], [0.3, 0.4]];
  const wall = new Float32Array(corners.flatMap(([x, y]) => [x, y, 0.9, 0.35, 0.12, 0.1]));
  const t0 = performance.now();
  const scene = await build(big, [1280, 720], splats, order, wall, BLUR);
  const loadMs = performance.now() - t0;
  const bytes = new Uint8Array(order.buffer), height = Math.ceil(count / ROW), padded = new Uint8Array(ROW * height * 4);
  const commits: number[] = [];
  const frame = (): void => { big.frame(scene, view, performance.now()); };
  for (let i = 0; i < 10; i++) frame();
  for (let i = 0; i < 10; i++) {
    const start0 = performance.now();
    padded.set(bytes);
    const edit = scene.edit();
    edit.writeTextureRegion(1, { x: 0, y: 0, width: ROW, height }, padded);
    const done = edit.commit();
    const pump = setInterval(frame, 0);
    await done;
    clearInterval(pump);
    commits.push(performance.now() - start0);
  }
  for (let i = 0; i < 240; i++) {
    await new Promise(requestAnimationFrame);
    frame();
  }
  commits.sort((a, b) => a - b);
  Object.assign(harness.stats, {
    backend, count, loadMs, orderCommitMs: commits[5], cpuMeanMs: { ...big.stats.cpuMean }, gpuMsMean: big.stats.gpuMsMean, mainPassMs: big.stats.gpuPassMean.main,
    gpuErrors: big.stats.gpuErrors, lateCompiles: big.stats.lateCompiles, messages,
  });
  if (backend === 'webgpu') check('engine: no errors, no late compiles', big.stats.gpuErrors === 0 && big.stats.lateCompiles === 0, { messages: messages.join('; ') });
}

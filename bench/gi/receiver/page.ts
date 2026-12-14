import { createEngine, type IrradianceGridDesc, type SceneContent } from '../../../src/index.ts';
import { box, buildMesh } from '../../../src/asset/geometry.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { createDiffuseGi } from '../../../src/gi/index.ts';

const args = new URLSearchParams(location.search);
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 65;
document.body.append(canvas);

async function main() {
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: fail,
    gpu: { disableFeatures: args.has('limited') ? [backend === 'webgpu' ? 'float32-filterable' : 'EXT_color_buffer_float'] : [] } });
  engine.post.directOutput = false;
  engine.post.renderScale = 1;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 4], target: [0, 0, 0], projection: 'orthographic',
    height: 2, near: 0.05, far: 20 });
  const reverseCamera = engine.createCamera({ position: [0, 0, -4], target: [0, 0, 0], projection: 'orthographic',
    height: 2, near: 0.05, far: 20 });
  const receiver = box(1, 1, 0.25);
  const content: SceneContent = {
    meshes: [buildMesh({ name: 'receiver', positions: receiver.positions, normals: receiver.normals, indices: receiver.indices })],
    materials: [{ name: 'white receiver', metallicFactor: 0, baseColorFactor: [1, 1, 1, 1] }],
    lights: [],
    statics: [{ mesh: 0, materials: [0], position: [0, 0, -0.125] }],
  };
  const irradiance = Float32Array.from({ length: 8 * 18 }, (_, i) => [0.25, 0.5, 0.125][i % 3]);
  const visibility = new Float32Array(8 * 12).fill(1);
  const grid: IrradianceGridDesc = { bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, size: [2, 2, 2],
    irradiance, visibility, maxRayDistance: 4 };
  const ambient = { intensity: 0 };
  const off = await engine.createScene(content, { ambient });
  off.envIntensity = 0;
  const frame = async (scene: typeof off, view = camera) => {
    await new Promise<void>(resolve => requestAnimationFrame(now => { engine.frame(scene, view, now); resolve(); }));
    return readCanvas(canvas);
  };
  const draw = async (scene: typeof off, view = camera) => {
    const data = await frame(scene, view);
    const center = 4 * (32 + 65 * 32);
    return [...data.slice(center, center + 3)];
  };
  const black = await draw(off);
  const memory = () => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes].join(',');
  const before = memory();
  const scene = await engine.createScene(content, { ambient, irradianceGrid: grid });
  scene.envIntensity = 0;
  const caps = scene.irradianceGridCaps;
  check('requested bounded receiver is supported', caps?.supported === true && caps.probes === 8, { caps: JSON.stringify(caps) });
  if (!caps?.supported) {
    scene.destroy(); engine.destroy(); harness.stats.checks = checks; finishChecks(); return;
  }
  const bytesBefore = caps.uploadBytes;
  const clear = await draw(scene);
  check('constant field preserves indirect diffuse energy', clear.every((code, i) => Math.abs(code - [137, 188, 99][i]) <= 2),
    { rgb: clear.join(',') });

  // The four rear corners lie across the opaque receiver. A dark rear field must leave its front unchanged.
  scene.updateIrradianceGrid({ irradiance: new Float32Array(4 * 18), visibility: visibility.subarray(0, 4 * 12) });
  const frontOnly = await draw(scene);
  check('darker rear probes do not dilute the receiving side',
    frontOnly.every((code, i) => Math.abs(code - clear[i]) <= 2), { rgb: frontOnly.join(',') });
  const reverse = await draw(scene, reverseCamera);
  check('the reverse face receives no light from the opposite side of the slab',
    reverse.every((code, i) => Math.abs(code - black[i]) <= 1), { rgb: reverse.join(',') });

  // Of eight equal-weight corners, the last is clear. All other rays hit a near blocker.
  visibility.fill(0, 0, 7 * 12);
  scene.updateIrradianceGrid({ irradiance, visibility });
  const partial = await draw(scene);
  check('a credible visible corner preserves constant indirect illumination',
    partial.every((code, i) => Math.abs(code - clear[i]) <= 2), { rgb: partial.join(',') });
  visibility.fill(0);
  scene.updateIrradianceGrid({ firstProbe: 7, irradiance: irradiance.subarray(7 * 18), visibility: visibility.subarray(7 * 12) });
  const blocked = await draw(scene);
  check('all blocked corners stay at the direct-only floor', blocked.every((code, i) => Math.abs(code - black[i]) <= 1),
    { rgb: blocked.join(','), black: black.join(',') });
  check('only the edited probe ranges were uploaded', caps.uploadBytes - bytesBefore === 13 * 128, { bytes: caps.uploadBytes - bytesBefore });
  scene.destroy();

  // The receiving plane is 0.10 from the dark layer and 1.90 from the white layer.
  // The dark layer has a 0.5 side weight halfway through the 0.20 transition band.
  const tangentIrradiance = new Float32Array(8 * 18).fill(0.25, 4 * 18);
  const tangent = await engine.createScene(content, { ambient, irradianceGrid: {
    bounds: { min: [-1, -1, -0.10], max: [1, 1, 1.90] }, size: [2, 2, 2], irradiance: tangentIrradiance,
  } });
  tangent.envIntensity = 0;
  const tangentRgb = await draw(tangent);
  const expected = 255 * (1.055 * (0.25 * 0.05 / (0.95 * 0.5 + 0.05)) ** (1 / 2.4) - 0.055);
  check('near-tangent probes fade continuously with a neutral field',
    tangentRgb.every(code => Math.abs(code - expected) <= 2), { rgb: tangentRgb.join(','), expected });
  tangent.destroy();
  check('scene disposal releases receiver resources', before === memory(), { before, after: memory() });

  // One receiver changes materials without changing the view or the grid. The identity hook runs both stages.
  const identity = {
    name: 'identity', maxDisplacement: 0, receiveIrradianceGrid: true,
    wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }`,
  };
  const sideways = {
    name: 'sideways', receiveIrradianceGrid: true,
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.normal = vec3f(1.0, 0.0, 0.0); return o; }',
  };
  const custom = {
    name: 'ownBounce', receiveIrradianceGrid: false,
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = vec3f(0.25, 0.5, 0.125); return o; }',
  };
  const plain = content.materials![0], hooked = { ...plain, hook: identity.name };
  const mask = { ...plain, alphaMode: 'mask', alphaCutoff: 0.5, baseColorTexture: 0 } as const;
  const sun = { kind: 'directional', direction: [0, 0, -1], intensity: 0 } as const;
  visibility.fill(1);
  const variants = await engine.createScene({
    meshes: [buildMesh({ name: 'slab', positions: receiver.positions, normals: receiver.normals, uvs: receiver.uvs, indices: receiver.indices })],
    materials: [plain, hooked, mask, { ...mask, hook: identity.name }, { ...plain, hook: sideways.name },
      { ...plain, hook: custom.name }, { ...hooked, metallicFactor: 1 }, { ...hooked, alphaMode: 'blend' }],
    textures: [{ name: 'cutout', usage: 'baseColor', mipmaps: false,
      image: { width: 2, height: 1, data: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0]) } }],
    lights: [sun],
  }, { ambient, irradianceGrid: grid, hooks: [identity, sideways, custom] });
  variants.envIntensity = 0;
  // Exact black is invariant to rounding of the 8-bit clear colour on the limited WebGL 2 target.
  variants.clearColor.fill(0);
  const slab = variants.spawn(0, { position: [0, 0, -0.125] });
  const image = async (material: number) => {
    variants.setMaterial(slab, material);
    return frame(variants);
  };
  const stock = await image(0), opaque = diffImages(stock, await image(1), canvas.width);
  const cutout = await image(2), masked = diffImages(cutout, await image(3), canvas.width);
  const holes = diffImages(cutout, stock, canvas.width).pixels;
  check('identity hook matches stock diffuse GI across the opaque receiver', opaque.pixels === 0, { ...opaque });
  check('identity hook matches stock GI and cutout coverage', masked.pixels === 0 && holes > 100, { ...masked, holes });

  const compare = async (name: string, material: number, expected: number[]) => {
    variants.setMaterial(slab, material);
    const rgb = await draw(variants);
    check(name, rgb.every((value, i) => value === expected[i]), { rgb: rgb.join(','), expected: expected.join(',') });
  };
  await compare('opted-out hook adds its own indirect light only once', 5, clear);
  await compare('hooked metal has no diffuse response', 6, black);
  await compare('blended hook stays outside the diffuse receiver', 7, black);

  // The front (+Z) probes emit only into their +X lobe. A hook turns the shading normal to +X.
  // Choosing lobes with the unperturbed normal would give black, while using +X for visibility would halve the energy.
  const lobes = new Float32Array(8 * 18);
  for (let p = 4; p < 8; p++) lobes.set([0.25, 0.5, 0.125], p * 18);
  variants.updateIrradianceGrid({ irradiance: lobes, visibility });
  await compare('hook normal chooses the lobe and geometric normal rejects rear probes', 4, clear);
  await compare('unmodified normal selects the dark lobe', 1, black);
  variants.updateIrradianceGrid({ irradiance, visibility });
  variants.setPosition(slab, 0, 0, -2);
  await compare('hooked receiver outside the grid has no bounce', 1, black);
  variants.setLight(0, { ...sun, intensity: 0.5 });
  const direct = await draw(variants);
  check('direct control lights the slab', direct.every((v, i) => v > black[i]), { rgb: direct.join(',') });
  variants.setPosition(slab, 0, 0, -0.125);
  variants.updateIrradianceGrid({ irradiance: new Float32Array(8 * 18), visibility });
  await compare('zeroing the grid preserves direct light', 1, direct);
  variants.destroy();

  const baked = await engine.createScene({
    meshes: content.meshes, materials: [hooked],
    statics: [{ mesh: 0, position: [0, 0, -0.125], lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } }],
    lightmaps: { width: 1, height: 1, layersPerAtlas: 1, atlasCount: 1, data: new Uint16Array([0x3400, 0x3800, 0x3000, 0x3c00]) },
  }, { ambient, irradianceGrid: grid, hooks: [identity] });
  baked.envIntensity = 0;
  const bakedRgb = await draw(baked);
  check('baked diffuse takes precedence over the grid on a hook', bakedRgb.every((v, i) => v === clear[i]), { rgb: bakedRgb.join(',') });
  baked.destroy();

  // A grid solved under a uniform sky L, with an ambient hemisphere that stands for the same sky (E/π = L on every
  // side). The plate faces only sky, so it reads L once; the same field without the flag adds L to the ambient's L.
  const skyRadiance = [0.25, 0.5, 0.125];
  const hemisphere = { sky: skyRadiance, ground: skyRadiance, intensity: Math.PI };
  const solved = createDiffuseGi({ bounds: grid.bounds, size: [2, 2, 2], maxRayDistance: 4, raysPerProbe: 64, lights: [],
    meshes: [{ positions: receiver.positions, indices: receiver.indices, albedo: [1, 1, 1], position: [0, 0, -0.125] }],
    sky: skyRadiance }).bake();
  // FNV-1a of whole images: a grid without the flag must keep the bits it had before the flag existed.
  const fnv = (bytes: Uint8ClampedArray) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
    return h.toString(16);
  };
  const hashes: Record<string, string> = {}, skyRgb = [];
  for (const includesSky of [true, false]) {
    const lit = await engine.createScene(content, { ambient: hemisphere, irradianceGrid: { ...solved, includesSky } });
    lit.envIntensity = 0;
    const image = await frame(lit), center = 4 * (32 + 65 * 32);
    skyRgb.push([...image.slice(center, center + 3)]);
    if (!includesSky) hashes.sky = fnv(image);
    lit.destroy();
  }
  check('a grid solved with the sky replaces an ambient that stands for it, so the sky counts once',
    skyRgb[0].every((code, i) => Math.abs(code - [137, 188, 99][i]) <= 2) && skyRgb[1].every((code, i) => Math.abs(code - [188, 255, 137][i]) <= 2),
    { once: skyRgb[0].join(','), twice: skyRgb[1].join(',') });

  // Errors are counted after the device has had two more frames to report them.
  await frame(off);
  await frame(off);

  check('grid frame has no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  harness.stats.irradiance = { black, clear, frontOnly, reverse, partial, blocked, tangentRgb, skyRgb, hashes, caps: { ...caps } };
  harness.stats.checks = checks;
  finishChecks();
  const animate = (now: number): void => {
    engine.frame(off, camera, now);
    harness.frame++;
    requestAnimationFrame(animate);
  };
  requestAnimationFrame(animate);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));

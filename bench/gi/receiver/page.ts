import { createEngine, type IrradianceGridDesc, type SceneContent } from '../../../src/index.ts';
import { box, buildMesh } from '../../../src/asset/geometry.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { createDiffuseGi } from '../../../src/gi/index.ts';
import { GridLookup } from '../../../src/gi/lookup.ts';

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

  // The CPU twin (src/gi/lookup.ts) against every pixel of a tilted plate. Each probe and lobe holds its own light. The
  // plate passes just in front of the centre probe, inside the front-side fade; the centre probe in front of it has
  // first hits too near to see it, and one beside it is half visible. The third image moves the bounds so the right of
  // the view lies past them, where a grid that holds the sky fades out to an ambient of 0.125. The last two add a probe
  // inside geometry, in front of the plate, and a probe that sees no further than 0.4 moved 0.4 toward the plate, with
  // a step on every axis, so it sees the plate only from its offset.
  const encode = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  // The scene colour target keeps 6, 6 and 5 mantissa bits in rg11b10ufloat and writes truncate, so a code may sit up
  // to one step of that format below the exact value, a step more where float32 lands just under its edge;
  // rgba16float's 10 bits cost under a fifth of a code. An 8-bit sRGB target rounds once more before the output.
  const format = engine.stats.colorFormat, bits = format === 'rg11b10ufloat' ? [6, 6, 5] : [10, 10, 10];
  const truncate = (v: number, m: number) => {
    if (!(v > 0)) return 0;
    const step = 2 ** (Math.floor(Math.log2(v)) - m);
    return Math.floor(v / step) * step;
  };
  type Vec3 = [number, number, number];
  const varied = (min: Vec3, max: Vec3, includesSky: boolean, moved = false) => {
    const values = new Float32Array(27 * 18), moments = new Float32Array(27 * 12).fill(1);
    for (let i = 0; i < values.length; i++) values[i] = 0.05 + 0.6 * ((((Math.sin(i * 12.9898) * 43758.5453) % 1) + 1) % 1);
    for (let lobe = 0; lobe < 6; lobe++) {
      moments.set([0.05, 0.0026], 22 * 12 + lobe * 2);
      moments.set([0.15, 0.0265], 23 * 12 + lobe * 2);
    }
    const field = { bounds: { min, max }, size: [3, 3, 3] as Vec3, irradiance: values, visibility: moments, maxRayDistance: 4, includesSky };
    if (!moved) return field;
    moments.fill(0, 19 * 12, 20 * 12);
    for (let lobe = 0; lobe < 6; lobe++) moments.set([0.1, 0.0101], 25 * 12 + lobe * 2);
    const offsets = new Float32Array(27 * 3);
    offsets.set([0.1, -0.2, -0.4], 25 * 3);
    return { ...field, offsets };
  };
  const twinCases = [
    { normal: [0.3, -0.4, 1], offset: 0.04, field: varied([-1, -1, -1], [1, 1, 1], false), ambient: 0 },
    { normal: [-0.35, 0.25, 1], offset: 0.07, field: varied([-1, -1, -1], [1, 1, 1], false), ambient: 0 },
    { normal: [0.3, -0.4, 1], offset: 0.04, field: varied([-1.6, -1, -1], [0.4, 1, 1], true), ambient: 0.125 },
    { normal: [-0.35, 0.25, 1], offset: 0.07, field: varied([-1, -1, -1], [1, 1, 1], false), ambient: 0.125 },
    { normal: [0.3, -0.4, 1], offset: 0.04, field: varied([-1, -1, -1], [1, 1, 1], false, true), ambient: 0 },
    { normal: [-0.35, 0.25, 1], offset: 0.07, field: varied([-1, -1, -1], [1, 1, 1], true, true), ambient: 0.125 },
  ];
  const twin = [];
  for (const { normal, offset, field, ambient } of twinCases) {
    const length = Math.hypot(...normal), n = normal.map(v => v / length), d = offset;
    const z = (x: number, y: number) => (d - n[0] * x - n[1] * y) / n[2];
    const corners = [[-1.5, -1.5], [1.5, -1.5], [1.5, 1.5], [-1.5, 1.5]];
    const plate = buildMesh({ name: 'plate', positions: corners.flatMap(([x, y]) => [x, y, z(x, y)]),
      normals: corners.flatMap(() => n), indices: [0, 1, 2, 0, 2, 3] });
    const shade = { sky: [ambient, ambient, ambient], ground: [ambient, ambient, ambient], intensity: ambient ? Math.PI : 0 };
    const tilted = await engine.createScene({ meshes: [plate], materials: content.materials, lights: [], statics: [{ mesh: 0 }] },
      { ambient: shade, irradianceGrid: field });
    tilted.envIntensity = 0;
    const image = await frame(tilted);
    tilted.destroy();
    if (!field.includesSky && !('offsets' in field)) hashes[`plate ${twin.length}`] = fnv(image);
    const lookup = new GridLookup(field), query = new Float64Array(9), out = new Float64Array(4);
    // The field the plate would read with the moved probe at its lattice point and the inside probe taken as open.
    const unmoved = { ...field, offsets: undefined, visibility: Float32Array.from(field.visibility, (v, i) => i >= 19 * 12 && i < 20 * 12 ? 1 : v) };
    const plain = new GridLookup(unmoved), other = new Float64Array(4);
    let worst = 0, at = '', beyond = 0, low = 255, high = 0, apart = 0;
    for (let row = 0; row < 65; row++) for (let column = 0; column < 65; column++) {
      const x = -1 + (column + 0.5) * 2 / 65, y = 1 - (row + 0.5) * 2 / 65;
      query.set([x, y, z(x, y), ...n, ...n]);
      lookup.sample(field.irradiance, query, out);
      plain.sample(field.irradiance, query, other);
      if (Math.abs(encode(ambient * (1 - other[3]) + other[0]) - encode(ambient * (1 - out[3]) + out[0])) > 4) apart++;
      if (x > field.bounds.max[0]) beyond++;
      for (let c = 0; c < 3; c++) {
        const code = image[4 * (row * 65 + column) + c], value = ambient * (1 - out[3]) + out[c];
        // Outside [the truncated value − 1, the exact value + 1]: 8-bit and float32 rounding cover a code either way.
        const twice = format === 'rgba8unorm-srgb' ? 1 : 0;
        const floor = twice ? encode(value) - 2 : encode(truncate(value * (1 - 1e-3), bits[c])) - 1;
        const miss = Math.max(floor - code, code - encode(value) - 1 - twice, 0);
        low = Math.min(low, code); high = Math.max(high, code);
        if (miss > worst) { worst = miss; at = `${column},${row}:${c} ${code}/${encode(value).toFixed(2)}`; }
      }
    }
    twin.push({ worst, at, beyond, low, high, apart });
  }
  check('the CPU twin of the receiver matches the shader on a varied field within 8-bit rounding',
    twin.every(t => t.worst === 0 && t.high - t.low > 40), { twin: JSON.stringify(twin), format });
  check('past its bounds a grid that holds the sky fades to the ambient as the twin does', twin[2].beyond > 500,
    { beyond: twin[2].beyond });
  // Read at its lattice point and taken as open, the two probes would put many pixels more than 4 codes away.
  check('a moved probe and a probe inside geometry change what the plate reads', twin[4].apart > 200 && twin[5].apart > 200,
    { apart: twin.map(t => t.apart).join(',') });
  // Errors are counted after the device has had two more frames to report them.
  await frame(off);
  await frame(off);

  check('grid frame has no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  harness.stats.irradiance = { black, clear, frontOnly, reverse, partial, blocked, tangentRgb, skyRgb, twin, hashes, format,
    caps: { ...caps } };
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

import { createEngine, type LightDesc, type SceneContent } from '../../src/index.ts';
import { box, buildMesh } from '../../src/asset/geometry.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { reference } from './reference.ts';
import { measureMotion } from './motion.ts';
import { motionFrames, observeRoom } from './observation.ts';
import { boxesFor, cameraHeight, cameraY, gridBounds, gridSize, maxRayDistance, probes, room, states, type RoomState, type Vec3 } from './rig.ts';

const args = new URLSearchParams(location.search);
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const enabled = args.get('mode') === 'gi';
const width = 384, height = 288, rays = Number(args.get('rays') ?? 128), updateBudget = 72;
if (![128, 256, 512].includes(rays)) throw new Error('Expected 128, 256 or 512 rays per probe');
const canvas = document.createElement('canvas');
canvas.width = width;
canvas.height = height;
document.body.append(canvas);

const lightmap = Uint16Array.from([0x3800, 0x3800, 0x3800, 0x3c00]); // 0.5 RGB, 1 alpha
const controls = [
  { name: 'baked', position: [-1.6, 1.8, 0.035] },
  { name: 'unlit', position: [-0.75, 1.8, 0.035] },
  { name: 'metallic', position: [0.75, 1.8, 0.035] },
  { name: 'outside', position: [1.65, 2.73, 0.035] },
] as const;
const geometry = room.map(item => box(...item.size));
const contentMeshes = geometry.map((mesh, i) => buildMesh({ name: room[i].name, positions: mesh.positions, normals: mesh.normals, indices: mesh.indices }));
const controlGeometry = box(0.55, 0.45, 0.06);
const controlMesh = buildMesh({ name: 'material controls', positions: controlGeometry.positions, normals: controlGeometry.normals,
  indices: controlGeometry.indices, lightmapUvs: controlGeometry.uvs });

function lamp(state: RoomState): LightDesc {
  return { kind: 'point', ...state.light, castShadows: true };
}

function patch(pixels: Uint8ClampedArray, x: number, y: number): Vec3 {
  const cx = Math.round(width / 2 + x * height / cameraHeight);
  const cy = Math.round(height / 2 - (y - cameraY) * height / cameraHeight);
  const total = [0, 0, 0];
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const start = ((cy + dy) * width + cx + dx) * 4;
    for (let channel = 0; channel < 3; channel++) total[channel] += pixels[start + channel];
  }
  return [total[0] / 25, total[1] / 25, total[2] / 25];
}

function probesOf(pixels: Uint8ClampedArray) {
  return probes.map(([x, y]) => patch(pixels, x, y));
}

function controlSamples(pixels: Uint8ClampedArray) {
  return Object.fromEntries(controls.map(({ name, position: [x, y] }) => [name, patch(pixels, x, y)]));
}

const linear = (code: number) => code <= 10.31475 ? code / 3294.6 : ((code / 255 + 0.055) / 1.055) ** 2.4;
const nowFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const milliseconds = (samples: number[], p: number) =>
  samples.slice().sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1] ?? null;

async function digest(pixels: Uint8ClampedArray): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(pixels)));
  return Array.from(hash, value => value.toString(16).padStart(2, '0')).join('');
}

async function main() {
  const context = args.has('formal') && backend === 'webgpu' ? canvas.getContext('webgpu') as GPUCanvasContext | null : null;
  let queue: GPUQueue | undefined;
  const configure = context?.configure;
  if (context && configure) {
    // Capture the engine-owned queue without adding a production API or wrapping timed submissions.
    context.configure = function (configuration) {
      queue = configuration.device.queue;
      configure.call(this, configuration);
    };
  }
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: fail,
    gpu: { disableFeatures: args.has('limited') ? [backend === 'webgpu' ? 'float32-filterable' : 'EXT_color_buffer_float'] : [] } })
    .finally(() => { if (context && configure) context.configure = configure; });
  engine.post.directOutput = false;
  engine.post.renderScale = 1;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, cameraY, 8], target: [0, cameraY, 0], projection: 'orthographic',
    height: cameraHeight, near: 0.05, far: 40 });
  const controlMaterial = { roughnessFactor: 0.88, baseColorFactor: [0.68, 0.68, 0.68, 1] } as const;
  const materials: SceneContent['materials'] = [
    ...room.map(item => ({ name: item.name, roughnessFactor: 0.88, metallicFactor: 0, baseColorFactor: [...item.albedo, 1] })),
    { name: 'baked', ...controlMaterial, metallicFactor: 0 },
    { name: 'unlit', ...controlMaterial, unlit: true },
    { name: 'metallic', ...controlMaterial, metallicFactor: 1 },
    { name: 'outside', ...controlMaterial, metallicFactor: 0 },
  ];
  const content: SceneContent = {
    meshes: [...contentMeshes, controlMesh],
    materials,
    statics: [
      ...room.slice(0, 5).map((item, i) => ({ mesh: i, materials: [i], position: item.position })),
      ...controls.map(({ position }, i) => ({ mesh: room.length, materials: [room.length + i], position,
        lightmap: i === 0 ? { atlas: 0, scale: [1, 1], offset: [0, 0] } : undefined })),
    ],
    lights: [lamp(states[0])],
    lightmaps: { width: 1, height: 1, layersPerAtlas: 1, atlasCount: 1, data: lightmap },
  };
  const sceneOptions = { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] }, maxLights: 1 } as const;
  const direct = await engine.createScene(content, sceneOptions);
  direct.exposure = 1;
  direct.envIntensity = 0;
  direct.clearColor.fill(0);
  const directPartition = direct.spawn(5, { position: states[0].partitionPosition, materials: [5] });
  const directShutter = direct.spawn(6, { position: states[0].shutterPosition, materials: [6] });
  const draw = (scene: typeof direct, now: number) => {
    engine.frame(scene, camera, now);
    return readCanvas(canvas);
  };
  function transform(scene: typeof direct, partition: number, shutter: number, state: RoomState) {
    scene.setLight(0, lamp(state));
    scene.setPosition(partition, ...state.partitionPosition);
    scene.setPosition(shutter, ...state.shutterPosition);
  }
  const memory = () => ({ targets: engine.stats.targetBytes, textures: engine.stats.textureBytes, buffers: engine.stats.bufferBytes });
  const references = states.map(state => reference(state));
  const controlsDirect: { name: string; rgb: Vec3[]; controls: ReturnType<typeof controlSamples>; hash: string;
    memory: ReturnType<typeof memory>; draws: number; pipelines: number }[] = [];
  for (const [i, state] of states.entries()) {
    transform(direct, directPartition, directShutter, state);
    const pixels = draw(direct, await nowFrame());
    const rgb = probesOf(pixels);
    controlsDirect.push({ name: state.name, rgb, controls: controlSamples(pixels), hash: await digest(pixels), memory: memory(),
      draws: engine.stats.drawCalls, pipelines: engine.stats.pipelines });
    check('direct receiver is behind the active key baffle', references[i].every(p => p.direct === 0) &&
      rgb.every(probe => probe.every(channel => channel <= 3)), { state: state.name, rgb: JSON.stringify(rgb) });
  }
  const before = memory();
  const perf: Record<string, unknown> = {};
  async function measure(scene: typeof direct) {
    for (let i = 0; i < 12; i++) engine.frame(scene, camera, await nowFrame());
    const intervals: number[] = [], cpu: number[] = [], gpu: number[] = [];
    const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
    const timer = gl?.getExtension('EXT_disjoint_timer_query_webgl2');
    const queries: WebGLQuery[] = [];
    let latest = performance.now(), samples = engine.stats.gpuSamples;
    for (let i = 0; i < 60; i++) {
      const now = await nowFrame();
      const query = timer ? gl?.createQuery() : null;
      if (gl && timer && query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      engine.frame(scene, camera, now);
      if (gl && timer && query) {
        gl.endQuery(timer.TIME_ELAPSED_EXT);
        queries.push(query);
      }
      intervals.push(now - latest);
      latest = now;
      cpu.push(engine.stats.cpuMs.total);
      if (engine.stats.gpuSamples !== samples) {
        samples = engine.stats.gpuSamples;
        gpu.push(engine.stats.gpuMs.total);
      }
    }
    if (gl && timer) {
      for (let i = 0; i < 8 && queries.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)); i++) await nowFrame();
      const valid = !gl.getParameter(timer.GPU_DISJOINT_EXT);
      for (const query of queries) {
        if (valid && gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) gpu.push(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
        gl.deleteQuery(query);
      }
    }
    return { cpuMedianMs: milliseconds(cpu, 0.5), frameP99Ms: milliseconds(intervals, 0.99),
      gpuMedianMs: milliseconds(gpu, 0.5), gpuSamples: gpu.length };
  }
  if (args.has('timings')) perf.direct = await measure(direct);
  harness.stats.gi = { backend: engine.backend, refs: references, direct: controlsDirect, perf };

  if (enabled) {
    const { createDiffuseGi } = await import('../../src/gi/index.ts');
    const config = {
      bounds: gridBounds, size: gridSize, raysPerProbe: rays, maxRayDistance,
      meshes: geometry.map((g, i) => ({ positions: g.positions, indices: g.indices, albedo: room[i].albedo, position: boxesFor(states[0])[i].position })),
      lights: [{ kind: 'point' as const, ...states[0].light }],
    };
    const coldStart = performance.now();
    const producer = createDiffuseGi(config);
    producer.bake();
    const coldBuildMs = performance.now() - coldStart;
    const scene = await engine.createScene(content, { ...sceneOptions, irradianceGrid: producer.grid });
    scene.exposure = 1;
    scene.envIntensity = 0;
    scene.clearColor.fill(0);
    const partition = scene.spawn(5, { position: states[0].partitionPosition, materials: [5] });
    const shutter = scene.spawn(6, { position: states[0].shutterPosition, materials: [6] });
    const caps = scene.irradianceGridCaps;
    const outcomes = [];
    let firstPicture: Uint8ClampedArray | undefined;
    if (caps?.supported) {
      for (const [i, state] of states.entries()) {
        transform(scene, partition, shutter, state);
        const start = performance.now();
        const steps: { first: number; count: number; rays: number; solveMs: number; uploadMs: number; renderMs: number; rgb: Vec3[] }[] = [];
        const changed = i > 0;
        if (changed) {
          const old = states[i - 1];
          if (state.light !== old.light) producer.setLight(0, { kind: 'point', ...state.light });
          if (state.partitionPosition !== old.partitionPosition) producer.setMeshTransform(5, state.partitionPosition);
          if (state.shutterPosition !== old.shutterPosition) producer.setMeshTransform(6, state.shutterPosition);
          while (producer.pendingProbes > 0) {
            const now = await nowFrame();
            const t = performance.now();
            const update = producer.update(updateBudget);
            if (!update.count || update.count > updateBudget) throw new Error('Unbounded GI update or invalid progress');
            const solved = performance.now();
            scene.updateIrradianceGrid({ firstProbe: update.start,
              irradiance: producer.grid.irradiance.subarray(update.start * 18, (update.start + update.count) * 18),
              visibility: producer.grid.visibility.subarray(update.start * 12, (update.start + update.count) * 12),
              offsets: producer.grid.offsets!.subarray(update.start * 3, (update.start + update.count) * 3) });
            const submitted = performance.now();
            const rgb = probesOf(draw(scene, now));
            steps.push({ first: update.start, count: update.count, rays: update.rays, solveMs: solved - t,
              uploadMs: submitted - solved, renderMs: engine.stats.cpuMs.total, rgb });
          }
        }
        const updateWallMs = performance.now() - start;
        for (let frame = steps.length; args.has('formal') && frame < motionFrames - 1; frame++) {
          engine.frame(scene, camera, await nowFrame());
        }
        const pixels = draw(scene, await nowFrame());
        const observation = args.has('formal') ? await observeRoom(now => engine.frame(scene, camera, now),
          () => probesOf(readCanvas(canvas))) : undefined;
        const rgb = observation?.rgb ?? probesOf(pixels);
        const observedIndirect = rgb.map((p, j) => p.map((c, k) => linear(c) - linear(controlsDirect[i].rgb[j][k])));
        const expected = references[i].map(p => p.bounce);
        const error = Math.sqrt(observedIndirect.flatMap((p, j) => p.map((c, k) => (c - expected[j][k]) ** 2)).reduce((sum, v) => sum + v, 0) / 6);
        const stale: Vec3[] | undefined = outcomes[i - 1]?.rgb;
        const within = (a: Vec3[], b: Vec3[]) => a.every((probe, j) => probe.every((channel, k) => Math.abs(channel - b[j][k]) <= 1));
        const firstResponseFrame: number = stale ? steps.findIndex(step => !within(step.rgb, stale)) + 1 : 0;
        const settledFrame = steps.findLastIndex(step => !within(step.rgb, rgb)) + 2;
        outcomes.push({ name: state.name, rgb, controls: controlSamples(pixels), expected, observedIndirect, error,
          updateWallMs, observation, frames: steps.length, firstResponseFrame, settledFrame: changed ? settledFrame : 0, steps, caps: scene.irradianceGridCaps, memory: memory() });
        if (i === 0) firstPicture = pixels;
      }
      const redOpen = outcomes[0].rgb, redClosed = outcomes[1].rgb, redBlocked = outcomes[2].rgb;
      const blueClosed = outcomes[3].rgb, blueOpen = outcomes[4].rgb, redRestored = outcomes[5].rgb;
      check('off-screen red and blue relays reverse signed red-minus-blue chroma', redOpen[0][0] - redOpen[0][2] > 8 &&
        blueOpen[1][0] - blueOpen[1][2] < -8, { red: JSON.stringify(redOpen), blue: JSON.stringify(blueOpen) });
      check('thin partition shields both opposite receivers', redOpen[1][0] > 8 && blueOpen[0][2] > 8 &&
        redClosed[1][0] <= redOpen[1][0] / 2 && blueClosed[0][2] <= blueOpen[0][2] / 2,
      { redOpen: redOpen[1][0], redClosed: redClosed[1][0], blueOpen: blueOpen[0][2], blueClosed: blueClosed[0][2] });
      check('moving a shutter reduces bounce and reversing the sequence restores it', redBlocked[0][0] <= redClosed[0][0] / 2 &&
        redRestored.every((patch, j) => patch.every((channel, k) => Math.abs(channel - redOpen[j][k]) <= 0.000001)), { redClosed: redClosed[0][0], redBlocked: redBlocked[0][0],
        restored: JSON.stringify(redRestored) });
      check('baked, unlit, metallic and outside-grid controls preserve the direct renderer', outcomes.every((outcome, i) =>
        JSON.stringify(outcome.controls) === JSON.stringify(controlsDirect[i].controls)),
      { baked: JSON.stringify(outcomes[0].controls.baked), directBaked: JSON.stringify(controlsDirect[0].controls.baked) });
      const neutral = createDiffuseGi({ ...config, meshes: config.meshes.map((m, i) =>
        i === 1 || i === 2 ? { ...m, albedo: [0.4, 0.4, 0.4] } : m) });
      scene.updateIrradianceGrid(neutral.bake());
      const neutralRgb = probesOf(draw(scene, await nowFrame()));
      check('neutral off-screen relays remove signed chroma', neutralRgb[0][0] > 6 &&
        Math.abs(neutralRgb[0][0] - neutralRgb[0][2]) <= 2, { rgb: JSON.stringify(neutralRgb) });
      scene.updateIrradianceGrid(producer.grid);
      if (args.has('timings')) perf.gi = await measure(scene);

      if (args.has('formal')) {
        const gpuQueue = queue;
        if (!gpuQueue) throw new Error('Formal timing requires the WebGPU submission queue');
        const motion = await measureMotion((state, previous) => {
          transform(scene, partition, shutter, state);
          if (state.light !== previous.light) producer.setLight(0, { kind: 'point', ...state.light });
          if (state.partitionPosition !== previous.partitionPosition) producer.setMeshTransform(5, state.partitionPosition);
          if (state.shutterPosition !== previous.shutterPosition) producer.setMeshTransform(6, state.shutterPosition);
        }, now => {
          if (producer.pendingProbes > 0) {
            const update = producer.update(updateBudget);
            scene.updateIrradianceGrid({ firstProbe: update.start,
              irradiance: producer.grid.irradiance.subarray(update.start * 18, (update.start + update.count) * 18),
              visibility: producer.grid.visibility.subarray(update.start * 12, (update.start + update.count) * 12),
              offsets: producer.grid.offsets!.subarray(update.start * 3, (update.start + update.count) * 3) });
          }
          engine.frame(scene, camera, now);
        }, () => gpuQueue.onSubmittedWorkDone(), () => probesOf(readCanvas(canvas)));
        Object.assign(harness.stats.gi as object, { motion });
      }

      if (firstPicture) {
        const image = document.createElement('canvas');
        image.width = width;
        image.height = height;
        image.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(firstPicture), width, height), 0, 0);
        canvas.replaceWith(image);
      }
    }
    const held = memory();
    scene.destroy();
    const released = memory();
    check('GI resources return to the warmed direct-only baseline', JSON.stringify(released) === JSON.stringify(before),
      { before: JSON.stringify(before), held: JSON.stringify(held), released: JSON.stringify(released) });
    Object.assign(harness.stats.gi as object, { caps, coldBuildMs, rays, size: gridSize, updateBudget, outcomes, held, released });
  }
  const lateCompiles = engine.stats.lateCompiles, gpuErrors = engine.stats.gpuErrors;
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  Object.assign(harness.stats.gi as object, { lateCompiles, gpuErrors, glRenderer, checks });
  check('zero late compiles and GPU errors', !lateCompiles && !gpuErrors, { lateCompiles, gpuErrors });
  if (args.has('diagnostic')) harness.ready = true;
  else finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch(error => fail(String(error)));

// Repeat the acceptance room's light and occluder changes with only the indirect component visible.
// The emitter, baffles and moving partition are in the transport proxy. The camera only sees the white wall.
import { createEngine, type HookDesc, type Scene, type SceneContent } from '../../../src/index.ts';
import { box, buildMesh } from '../../../src/asset/geometry.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiGrid } from '../../../src/gi/index.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { bakeGrid, readBake, sourceFingerprint } from '../bake.ts';
import { roomSource } from '../room-source.ts';
import { cameraHeight, cameraY, probes, receiver, states } from '../rig.ts';
import { reference } from '../reference.ts';
import { linear } from '../observation.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 384, height = 288, rays = 192, budget = 72;
const canvas = document.createElement('canvas');
canvas.width = width;
canvas.height = height;
document.body.append(canvas);
const wall = box(...receiver.size);
const material = { name: 'wall', metallicFactor: 0, baseColorFactor: [...receiver.albedo, 1] };
const room: SceneContent = {
  meshes: [buildMesh({ name: 'wall', positions: wall.positions, normals: wall.normals, indices: wall.indices })],
  materials: [material], statics: [{ mesh: 0, position: receiver.position }],
};

// Compact control: six square-root encoded RGB lobes in an RGBA8 texture without moments.
// Hardware filters XZ, then the shader decodes the neighbouring Y slices before blending them.
// The wall faces +Z, so this control needs only the fifth of the six tiles at runtime.
function atlas(grid: DiffuseGiGrid) {
  const [nx, ny, nz] = grid.size, width = nx * 6, height = ny * nz;
  const data = new Uint8Array(width * height * 4);
  let clipped = 0;
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    for (let axis = 0; axis < 6; axis++) {
      const probe = x + nx * (y + ny * z), texel = x + nx * axis + width * (z + nz * y);
      for (let c = 0; c < 3; c++) {
        const value = grid.irradiance[probe * 18 + axis * 3 + c];
        if (value > 1) clipped++;
        data[4 * texel + c] = Math.round(Math.sqrt(Math.min(1, value)) * 255);
      }
      data[4 * texel + 3] = 255;
    }
  }
  const vector = (v: readonly number[]) => 'vec3f(' + v.map(x => x.toFixed(9)).join(', ') + ')';
  const lo = grid.bounds.min, inverse = grid.bounds.max.map((x, i) => (grid.size[i] - 1) / (x - lo[i]));
  const hook: HookDesc = {
    name: 'compact', textures: ['bakedTile'],
    wgsl: `fn wallSlice(q: vec3f, row: f32) -> vec3f {
  let atlasUv = vec2f(q.x + ${nx * 4}.5, q.z + row * ${nz}.0 + 0.5) / vec2f(${width}.0, ${height}.0);
  let encoded = textureSampleLevel(bakedTile, hookSampler, atlasUv, 0.0).rgb;
  return encoded * encoded;
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let q = clamp((s.world - ${vector(lo)}) * ${vector(inverse)} + vec3f(0.0, 0.0, 0.125),
    vec3f(0.0), ${vector(grid.size.map(n => n - 1))});
  let row = floor(q.y);
  var o = s;
  o.emissive = s.base * mix(wallSlice(q, row), wallSlice(q, min(row + 1.0, ${ny - 1}.0)), q.y - row);
  return o;
}`,
  };
  const content: SceneContent = {
    ...room, materials: [{ ...material, hook: hook.name, hookTextures: { bakedTile: 0 } }],
    textures: [{ usage: 'orm', name: 'atlas', mipmaps: false, image: { width, height, data } }],
  };
  return { hook, content, bytes: data.byteLength, clipped };
}

function patches(rgba: Uint8ClampedArray) {
  return probes.flatMap(([x]) => {
    const cx = Math.round(width / 2 + x * height / cameraHeight), cy = height / 2;
    const out = [0, 0, 0];
    for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
      const index = ((cy + i) * width + cx + j) * 4;
      for (let c = 0; c < 3; c++) out[c] += rgba[index + c] / 25;
    }
    return out;
  });
}
function rms(codes: number[], target: number[]) {
  return Math.sqrt(codes.reduce((sum, v, i) => sum + (linear(v) - target[i]) ** 2, 0) / codes.length);
}
const close = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 1);

async function main() {
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: fail });
  engine.post.directOutput = false;
  engine.post.autoExposure = false;
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  const camera = engine.createCamera({ position: [0, cameraY, 8], target: [0, cameraY, 0], projection: 'orthographic',
    height: cameraHeight, near: 0.05, far: 40 });
  const ambient = { intensity: 0 };
  const draw = async (scene: Scene) => {
    scene.envIntensity = 0;
    await new Promise<void>(resolve => requestAnimationFrame(now => { engine.frame(scene, camera, now); resolve(); }));
    return patches(readCanvas(canvas));
  };
  const source = roomSource(states[0], rays);
  const started = performance.now(), { bytes } = await bakeGrid(source), baked = performance.now();
  const fingerprint = await sourceFingerprint(source);
  const decode = performance.now(), initial = await readBake(bytes, fingerprint), decoded = performance.now();
  const fixed = await engine.createScene(room, { ambient, irradianceGrid: initial });
  const staticRgb = await draw(fixed), staticCaps = { ...fixed.irradianceGridCaps! };
  fixed.destroy();

  const pack = performance.now(), tile = atlas(initial), packed = performance.now();
  const mapped = await engine.createScene(tile.content, { ambient, hooks: [tile.hook] });
  const atlasRgb = await draw(mapped);
  mapped.destroy();

  const start = performance.now(), producer = createDiffuseGi(source);
  producer.bake();
  const ready = performance.now();
  const live = await engine.createScene(room, { ambient, irradianceGrid: producer.grid });
  const caps = live.irradianceGridCaps!, initialBytes = caps.uploadBytes;
  const outcomes = [];
  let previous = await draw(live);
  check('loaded bake matches the live producer', previous.every((x, i) => x === staticRgb[i]), { rgb: previous.join(',') });
  check('compressed control lights the red side', atlasRgb[0] > atlasRgb[2] + 8, { rgb: atlasRgb.join(',') });
  for (const [i, state] of states.entries()) {
    const expected = reference(state).flatMap(patch => patch.bounce);
    const old = states[i - 1], before = caps.uploadBytes;
    const t0 = performance.now();
    if (old) {
      if (state.light !== old.light) producer.setLight(0, { kind: 'point', ...state.light });
      if (state.partitionPosition !== old.partitionPosition) producer.setMeshTransform(5, state.partitionPosition);
      if (state.shutterPosition !== old.shutterPosition) producer.setMeshTransform(6, state.shutterPosition);
    }
    const steps = [];
    while (producer.pendingProbes > 0) {
      const solve = performance.now(), step = producer.update(budget), solved = performance.now();
      live.updateIrradianceGrid({ firstProbe: step.start, probeCount: step.count,
        irradiance: producer.grid.irradiance, visibility: producer.grid.visibility, offsets: producer.grid.offsets });
      const submitted = performance.now(), rgb = await draw(live);
      steps.push({ ...step, solveMs: solved - solve, submitMs: submitted - solved, renderCpuMs: engine.stats.cpuMs.total, rgb });
    }
    const wallMs = performance.now() - t0;
    const rgb = steps.at(-1)?.rgb ?? previous;
    const settled = steps.length ? steps.findLastIndex(step => !close(step.rgb, rgb)) + 2 : 0;
    const changed = steps.findIndex(step => !close(step.rgb, previous)) + 1;
    const fresh = createDiffuseGi(roomSource(state, rays)).bake();
    check('scheduled solution agrees with a fresh bake: ' + state.name,
      producer.grid.irradiance.every((v, k) => v === fresh.irradiance[k]) && producer.grid.visibility.every((v, k) => v === fresh.visibility[k])
      && producer.grid.offsets!.every((v, k) => v === fresh.offsets![k]),
      { count: steps.length, bytes: caps.uploadBytes - before });
    outcomes.push({ state: state.name, rgb, expected, staticRms: rms(staticRgb, expected), atlasRms: rms(atlasRgb, expected),
      scheduledRms: rms(rgb, expected), firstResponse: changed, settled, wallMs, uploaded: caps.uploadBytes - before, steps });
    previous = rgb;
  }
  const work = outcomes.flatMap(item => item.steps);
  const visible = outcomes[0].rgb[3], closed = outcomes[1].rgb[3], sealed = Math.max(...outcomes[2].rgb);
  check('updating the partition and shutter removes stale red bounce', visible > 8 && closed <= visible * 0.5 && sealed <= 3,
    { visible, closed, sealed, staleRed: staticRgb[3], atlasRed: atlasRgb[3] });
  check('each change refreshed one complete field within budget', work.every(s => s.count <= budget)
    && caps.uploadBytes - initialBytes === (states.length - 1) * caps.probes * 128, { bytes: caps.uploadBytes - initialBytes });
  // Reuse the restored receiver and replay all transitions with invalid irradiance suppressed.
  const scheduled = { createAndBakeMs: ready - start, ...caps };
  const dynamic = createDynamicDiffuseGi({ ...source, stale: 'dark' });
  dynamic.bake();
  const upload = { firstProbe: 0, probeCount: 0, irradiance: dynamic.grid.irradiance, visibility: dynamic.grid.visibility,
    offsets: dynamic.grid.offsets };
  function apply(limit: number) {
    const step = dynamic.update(limit);
    for (let r = 0; r < step.rangeCount; r++) {
      upload.firstProbe = step.starts[r];
      upload.probeCount = step.counts[r];
      live.updateIrradianceGrid(upload);
    }
    return step;
  }
  const spatial = [];
  for (let i = 1; i < states.length; i++) {
    const state = states[i], before = caps.uploadBytes;
    dynamic.setLight(0, { kind: 'point', ...state.light });
    dynamic.setMeshTransform(5, state.partitionPosition);
    dynamic.setMeshTransform(6, state.shutterPosition);
    const pending = dynamic.pendingProbes;
    const suppressed = apply(0).changed;
    const interim = await draw(live);
    let solves = 0, queries = 0, frames = 0, cpuMs = 0;
    let rgb = interim;
    while (dynamic.pendingProbes) {
      const t0 = performance.now(), step = apply(budget);
      cpuMs += performance.now() - t0;
      solves += step.count;
      queries += step.rays;
      frames++;
      rgb = await draw(live);
    }
    const uploaded = caps.uploadBytes - before;
    const fresh = createDiffuseGi(roomSource(state, rays)).bake();
    check('spatial update matches a full recomputation of ' + state.name,
      close(rgb, outcomes[i].rgb) && solves === pending && suppressed === pending && frames === Math.ceil(pending / budget)
      && uploaded === (solves + suppressed) * 128
      && dynamic.grid.irradiance.every((v, k) => v === fresh.irradiance[k])
      && dynamic.grid.visibility.every((v, k) => v === fresh.visibility[k])
      && dynamic.grid.offsets!.every((v, k) => v === fresh.offsets![k]), { pending, solves, uploaded, frames });
    spatial.push({ state: state.name, pending, interim, rgb, solves, queries, frames, cpuMs, uploaded });
  }
  // Closing the shutter once left valid only the probes sealed inside the partition. The producer now moves those out
  // of it, so they see the room and the shutter re-queues them too: every probe is pending, as with the partition.
  check('zero-budget invalidation blocks stale red bounce before the next solve',
    spatial[0].interim[3] <= 3 && Math.max(...spatial[1].interim) <= 3,
    { throughPartition: spatial[0].interim[3], throughShutter: Math.max(...spatial[1].interim), pending: spatial[1].pending });
  check('no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  harness.stats.response = {
    rays, budget, fingerprint, initialBakeMs: baked - started, outcomes,
    static: { fileBytes: bytes.length, readMs: decoded - decode, rgb: staticRgb, ...staticCaps },
    atlas: { encodeMs: packed - pack, rgb: atlasRgb, clipped: tile.clipped, residentBytes: tile.bytes, uploadBytes: tile.bytes },
    scheduled, spatial,
  };
  harness.stats.checks = checks;
  finishChecks();
  const animate = (now: number) => {
    engine.frame(live, camera, now);
    harness.frame++;
    requestAnimationFrame(animate);
  };
  requestAnimationFrame(animate);
}

void main().catch(e => fail(e instanceof Error ? e.message : String(e)));
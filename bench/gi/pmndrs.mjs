// Benchmark-only adapter for @pmndrs/gi at fd25b5a and Three.js 0.187.0.
import * as THREE from 'three/webgpu';
import { createGIRenderer, DDGIVolume } from '@pmndrs/gi/three';
import { fail, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { reference } from './reference.ts';
import { measureMotion } from './motion.ts';
import { linear, motionFrames, observeRoom } from './observation.ts';
import { boxesFor, cameraHeight, cameraY, gridBounds, gridSize, probes, room, states } from './rig.ts';

const args = new URLSearchParams(location.search);
const width = 384, height = 288, raysPerProbe = Number(args.get('rays') ?? 128), updateBudget = 72;
if (![128, 256, 512].includes(raysPerProbe)) throw new Error('Expected 128, 256 or 512 rays per probe');
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
const percentile = (values, p) => values.slice().sort((a, b) => a - b)[Math.ceil(p * values.length) - 1] ?? null;

function sample(pixels) {
  return probes.map(([x, y]) => {
    const cx = Math.round(width / 2 + x * height / cameraHeight), cy = Math.round(height / 2 - (y - cameraY) * height / cameraHeight);
    const total = [0, 0, 0];
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const index = ((cy + dy) * width + cx + dx) * 4;
      for (let c = 0; c < 3; c++) total[c] += pixels[index + c];
    }
    return total.map(value => value / 25);
  });
}

async function main() {
  const { renderer, adapter, device } = await createGIRenderer({ renderer: { antialias: false, trackTimestamp: true } });
  renderer.setSize(width, height);
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  renderer.setClearColor(0, 1);
  document.body.append(renderer.domElement);
  const scene = new THREE.Scene();
  const halfWidth = cameraHeight * width / height / 2;
  const camera = new THREE.OrthographicCamera(-halfWidth, halfWidth, cameraHeight / 2, -cameraHeight / 2, 0.05, 40);
  camera.position.set(0, cameraY, 8);
  camera.lookAt(0, cameraY, 0);
  const meshes = room.map(({ name, size, albedo }) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(...albedo), roughness: 0.88, metalness: 0,
    }));
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  });
  const lamp = new THREE.PointLight(0xffffff, 30, 6.3);
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(1024, 1024);
  lamp.shadow.camera.near = 0.05;
  lamp.shadow.camera.far = 12;
  scene.add(lamp);
  function apply(state, gi) {
    for (const [i, { position }] of boxesFor(state).entries()) {
      if (meshes[i].position.x !== position[0] || meshes[i].position.y !== position[1] || meshes[i].position.z !== position[2]) {
        meshes[i].position.set(...position);
        gi?.markChanged(meshes[i]);
      }
    }
    if (lamp.position.x !== state.light.position[0] || lamp.position.y !== state.light.position[1] ||
        lamp.position.z !== state.light.position[2] || lamp.intensity !== state.light.intensity ||
        lamp.distance !== state.light.range) {
      lamp.position.set(...state.light.position);
      lamp.intensity = state.light.intensity;
      lamp.distance = state.light.range;
      gi?.markChanged(lamp);
    }
  }
  async function render(samplePixels = false) {
    await nextFrame();
    const started = performance.now();
    renderer.render(scene, camera);
    const cpuMs = performance.now() - started;
    // Keep responsive timing separate from forced diagnostic readback.
    if (!samplePixels) return { cpuMs };
    const rgba = readCanvas(renderer.domElement);
    return { cpuMs, rgba, rgb: sample(rgba) };
  }
  const direct = [];
  for (const state of states) {
    apply(state);
    direct.push((await render(true)).rgb);
  }
  apply(states[0]);
  async function timing(gi, platform) {
    const cpu = [], frame = [], renderGpu = [], updateGpu = [], hostCpu = [];
    let prior = performance.now(), lastPass = -1;
    for (let i = 0; i < 36; i++) {
      const result = await render();
      const now = performance.now();
      if (i >= 6) {
        frame.push(now - prior);
        cpu.push(result.cpuMs);
        const ms = await renderer.resolveTimestampsAsync('render');
        if (typeof ms === 'number' && ms > 0) renderGpu.push(ms);
        if (gi) hostCpu.push({ ...gi.timings });
        const passes = platform?.stats.passes ?? [];
        if (passes.length && passes[0].frame !== lastPass) {
          lastPass = passes[0].frame;
          updateGpu.push(passes.reduce((total, pass) => total + (pass.gpuMs ?? 0), 0));
        }
      }
      prior = now;
    }
    return { cpuMedianMs: percentile(cpu, 0.5), frameP99Ms: percentile(frame, 0.99),
      renderGpuMedianMs: percentile(renderGpu, 0.5), updateGpuMedianMs: percentile(updateGpu, 0.5),
      renderGpuSamples: renderGpu.length, updateGpuSamples: updateGpu.length, hostCpu };
  }
  const directTiming = await timing();
  const spacing = gridBounds.max.map((value, i) => (value - gridBounds.min[i]) / (gridSize[i] - 1));
  const size = spacing.map((step, i) => step * gridSize[i]);
  const volume = new DDGIVolume(...size, ...gridSize);
  volume.position.set(...gridBounds.min.map((value, i) => (value + gridBounds.max[i]) / 2));
  scene.add(volume);
  const coldStart = performance.now();
  // Keep the configured ray and probe budget aligned. Disable secondary
  // irradiance feedback so the independent single-bounce room is comparable.
  await volume.start(renderer, scene, { camera, budget: { units: updateBudget }, warmUp: { passes: 12, calibrate: false },
    ddgi: { raysPerProbe, bounceEnergy: 0, relocation: false, classification: false } });
  const coldBuildMs = performance.now() - coldStart;
  const outcomes = [];
  let picture;
  for (const [i, state] of states.entries()) {
    apply(state, volume.threeGI);
    const frames = [];
    const start = performance.now();
    const passes = args.has('formal') ? motionFrames : Number(args.get('response-frames') ?? motionFrames);
    for (let frame = 0; frame < passes; frame++) {
      const rendered = await render(true);
      frames.push({ rgb: rendered.rgb, cpuMs: rendered.cpuMs });
      if (i === 0 && frame === passes - 1) picture = rendered.rgba;
    }
    const wallMs = performance.now() - start;
    const observation = args.has('formal') ? await observeRoom(() => renderer.render(scene, camera),
      () => sample(readCanvas(renderer.domElement))) : undefined;
    const rgb = observation?.rgb ?? frames.at(-1).rgb;
    const expected = reference(state).map(p => p.bounce);
    const observedIndirect = rgb.map((p, j) => p.map((c, k) => linear(c) - linear(direct[i][j][k])));
    const error = Math.sqrt(observedIndirect.flatMap((p, j) => p.map((c, k) => (c - expected[j][k]) ** 2)).reduce((sum, v) => sum + v, 0) / 6);
    const settledFrame = frames.findLastIndex(frame => frame.rgb.some((probe, j) => probe.some((channel, k) => Math.abs(channel - rgb[j][k]) > 1))) + 2;
    outcomes.push({ name: state.name, rgb, expected, observedIndirect, error, wallMs, settledFrame, frames, observation });
  }
  const giTiming = await timing(volume.threeGI, volume.platform);
  const motion = args.has('formal') ? await measureMotion(state => apply(state, volume.threeGI),
    () => renderer.render(scene, camera), () => device.queue.onSubmittedWorkDone(),
    () => sample(readCanvas(renderer.domElement))) : undefined;
  const stats = volume.platform?.stats;
  const snapshot = document.createElement('canvas');
  snapshot.width = width;
  snapshot.height = height;
  snapshot.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(picture), width, height), 0, 0);
  renderer.domElement.replaceWith(snapshot);
  harness.stats.gi = { engine: 'pmndrs/gi', three: THREE.REVISION, adapter: adapter.info, raysPerProbe, updateBudget, size: gridSize,
    coldBuildMs, direct, outcomes, directTiming, giTiming, motion, platform: stats };
  volume.dispose();
  for (const mesh of meshes) { mesh.geometry.dispose(); mesh.material.dispose(); }
  renderer.dispose();
  await device.queue.onSubmittedWorkDone();
  harness.ready = true;
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch(error => fail(String(error)));

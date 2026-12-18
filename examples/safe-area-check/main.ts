import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 320, height = 240, largeWidth = 448, largeHeight = 352;
const area = { x: 0, y: 30, width: 220, height: 190 };
const pose = { yaw: 0.6, pitch: 0.55, distance: 22 };
const shape = box(1, 1, 1);
const meshes = Array.from({ length: 3 }, (_, i) => buildMesh({
  name: `building-${i}`, positions: shape.positions, indices: shape.indices, normals: shape.normals, material: i,
}));
const content: SceneContent = {
  meshes,
  materials: [
    { name: 'brick', unlit: true, color: [0.7, 0.25, 0.12] },
    { name: 'glass', unlit: true, color: [0.15, 0.58, 0.74] },
    { name: 'metal', unlit: true, color: [0.77, 0.68, 0.18] },
  ],
  statics: Array.from({ length: 81 }, (_, i) => ({
    mesh: i % 3, position: [((i % 9) - 4) * 1.5, (i % 5) * 0.2, (Math.floor(i / 9) - 4) * 1.5],
  })),
};

async function render(w: number, h: number, shifted: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const scene = await engine.createScene(content);
    const camera = engine.createCamera({ safeArea: shifted ? area : undefined, near: 0.1, far: 100 });
    const orbit = createOrbit(camera, null, pose);
    const output = [];
    for (const projection of ['perspective', 'orthographic'] as const) {
      camera.projection = projection;
      camera.fovY = Math.PI / 3;
      orbit.update(0);
      if (!shifted) {
        camera.fovY = 2 * Math.atan(Math.tan(camera.fovY * 0.5) * h / height);
        camera.height *= h / height;
      }
      engine.frame(scene, camera, 0);
      engine.frame(scene, camera, 16);
      output.push({ projection, pixels: readCanvas(canvas), late: engine.stats.lateCompiles, errors: engine.stats.gpuErrors });
    }
    scene.destroy();
    return output;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  const centred = await render(largeWidth, largeHeight, false);
  const shifted = await render(width, height, true);
  const x = largeWidth / 2 - area.x - area.width / 2, y = largeHeight / 2 - area.y - area.height / 2;
  for (let i = 0; i < centred.length; i++) {
    const crop = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((y + row) * largeWidth + x) * 4;
      crop.set(centred[i].pixels.subarray(start, start + width * 4), row * width * 4);
    }
    const diff = diffImages(crop, shifted[i].pixels, width, 1);
    check(`${shifted[i].projection} matches the centred crop`, diff.pixels === 0, diff);
    check(`${shifted[i].projection} GPU errors and late compiles`, shifted[i].errors === 0 && shifted[i].late === 0
      && centred[i].errors === 0 && centred[i].late === 0, { errors: shifted[i].errors + centred[i].errors, late: shifted[i].late + centred[i].late });
  }
  const preview = document.createElement('canvas');
  preview.width = width;
  preview.height = height;
  document.body.append(preview);
  const image = new ImageData(width, height);
  image.data.set(shifted[0].pixels);
  preview.getContext('2d')!.putImageData(image, 0, 0);
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

async function benchmark(variant: string): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 640;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  const scene = await engine.createScene(content);
  const moving = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  const camera = engine.createCamera({ safeArea: variant === 'safe-area' ? moving : undefined, near: 0.1, far: 100 });
  const motion = createOrbit(camera, null, { yaw: 0.6, pitch: 0.55, distance: 37 });
  const warmup = 30, samples = 90;
  const cpu = new Float64Array(samples), intervals = new Float64Array(samples);
  let firstFrameMs = 0, previous = 0, observedDrawCalls = 0, observedDirect = false, stable = true;
  const p99 = (values: Float64Array): number => values.sort()[Math.ceil(values.length * 0.99) - 1];
  let workDigest = 2166136261;
  function frameAt(frame: number): void {
    camera.projection = frame % 2 === 0 ? 'perspective' : 'orthographic';
    motion.yaw = 0.6 + Math.sin(frame * 0.02) * 0.3;
    motion.update(0);
    moving.width = canvas.width * (0.88 + 0.12 * Math.cos((frame + 15) * 0.045));
    moving.height = canvas.height * (0.94 + 0.06 * Math.cos((frame + 15) * 0.06));
    engine.frame(scene, camera, frame * 1000 / 60);
  }
  const tick = (now: number): void => {
    if (!harness.ready) {
      const start = performance.now(), frame = harness.frame;
      frameAt(frame);
      const elapsed = performance.now() - start;
      const stats = engine.stats;
      if (frame === 0) firstFrameMs = elapsed;
      if (frame === warmup) {
        observedDrawCalls = stats.drawCalls;
        observedDirect = stats.direct;
        stable = observedDrawCalls > 0;
      }
      if (frame >= warmup) {
        stable &&= stats.drawCalls === observedDrawCalls && stats.direct === observedDirect;
        workDigest = Math.imul(workDigest ^ stats.drawCalls, 16777619);
        workDigest = Math.imul(workDigest ^ stats.triangles, 16777619);
        workDigest = Math.imul(workDigest ^ stats.shadowDraws, 16777619);
        workDigest = Math.imul(workDigest ^ stats.targetBytes, 16777619);
        workDigest = Math.imul(workDigest ^ stats.shadowPasses, 16777619);
        workDigest = Math.imul(workDigest ^ (stats.opaqueColor | stats.opaqueDepth << 1 | Number(stats.direct) << 2), 16777619);
        cpu[frame - warmup] = elapsed;
        intervals[frame - warmup] = now - previous;
      }
      if (frame === warmup + samples - 1) {
        // Replay one frame of each projection after timing. Readback never enters the timed interval.
        let imageDigest = 2166136261;
        for (let probe = frame + 1; probe <= frame + 2; probe++) {
          frameAt(probe);
          for (const byte of readCanvas(canvas)) imageDigest = Math.imul(imageDigest ^ byte, 16777619);
        }
        harness.stats = {
          workDigest: workDigest >>> 0, imageDigest: imageDigest >>> 0,
          variant, backend: engine.backend, width: canvas.width, height: canvas.height, stable, drawCalls: observedDrawCalls,
          adapter: engine.caps.architecture, fallback: engine.caps.isFallbackAdapter,
          direct: observedDirect, targets: stats.targetBytes, lateCompiles: stats.lateCompiles, gpuErrors: stats.gpuErrors,
          meanCpuMs: cpu.reduce((sum, duration) => sum + duration, 0) / samples,
          warmedCpuP99Ms: p99(cpu), cappedP99FrameIntervalMs: p99(intervals), firstFrameMs,
        };
        harness.ready = true;
      }
      previous = now;
    }
    harness.frame++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const variant = params.get('variant');
void (variant === null ? main() : benchmark(variant)).catch(error => fail(error instanceof Error ? error.message : String(error)));

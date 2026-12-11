import { createEngine } from '../../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { extend } from '../extensions.ts';
import { backdrop, makeField } from '../field.ts';

async function main(): Promise<void> {
  const canvas = document.querySelector('canvas')!;
  canvas.width = 1920;
  canvas.height = 1080;
  const engine = await createEngine(canvas, { tier: 'medium', backend: 'webgpu', fixedDt: 1 / 60, transparent: true, timestamps: false });
  if (engine.backend !== 'webgpu') throw new Error('The light culling comparison requires WebGPU');
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 9], target: [0, 0, 0], projection: 'orthographic', height: 6, near: 0.1, far: 30 });
  const stage = backdrop('smoke');
  const field = makeField('smoke');
  for (const count of [4, 16, 64] as const) {
    const capture = async (lane: 'flat' | 'volume') => {
      const fixture = extend(stage, field, `lights${count}`, lane);
      const lights = fixture.content.lights!;
      const scene = await engine.createScene(fixture.content, {
        lightCulling: fixture.clustered ? 'clustered' : 'flat',
        volumes: [{ ...fixture.volume!, density: undefined }],
      });
      scene.clearColor.fill(0);
      scene.envIntensity = 0;
      const shot = (phase: number) => {
        scene.writeVolume(0, field.fields[phase]);
        engine.frame(scene, camera, phase * 1000 / 60);
        const { lights, clustered, clusterEntries, clusterOverflow, uploadBytes, gpuErrors, lateCompiles } = engine.stats;
        return { lights, clustered, clusterEntries, clusterOverflow, uploadBytes, gpuErrors, lateCompiles, pixels: readCanvas(canvas) };
      };
      const frames = field.fields.map((_, phase) => shot(phase));
      const contributions = lane === 'flat' ? lights.map((light, index) => {
        scene.setLight(index, { ...light, intensity: 0 });
        const muted = shot(0);
        scene.setLight(index, light);
        const delta = diffImages(frames[0].pixels, muted.pixels, canvas.width, 1);
        return { index, kind: light.kind, lights: muted.lights, clustered: muted.clustered,
          gpuErrors: muted.gpuErrors, lateCompiles: muted.lateCompiles, pixelsAboveOne: delta.pixels, maxDelta: delta.maxDiff };
      }) : [];
      scene.destroy();
      return { frames, contributions };
    };
    const flat = await capture('flat');
    const clustered = await capture('volume');
    const phases = flat.frames.map(({ pixels: expected, ...flatStats }, phase) => {
      const { pixels, ...clusteredStats } = clustered.frames[phase];
      const delta = diffImages(pixels, expected, canvas.width, 1);
      return { phase, flat: flatStats, clustered: clusteredStats, pixelsAboveOne: delta.pixels, maxDelta: delta.maxDiff };
    });
    const correctFrame = (frame: Omit<(typeof flat.frames)[number], 'pixels'>, mode: number) =>
      frame.lights === count && frame.clustered === mode && frame.clusterOverflow === 0 &&
      frame.uploadBytes === 32768 && frame.gpuErrors === 0 && frame.lateCompiles === 0;
    check(`${count} lights use the requested culling mode and the same R8 upload in each phase`,
      phases.every(phase => correctFrame(phase.flat, 0) && correctFrame(phase.clustered, 1) && phase.clustered.clusterEntries > 0),
      { count, phases });
    check(`${count} lights give full-frame parity within one RGB code in each phase`,
      phases.every(phase => phase.pixelsAboveOne === 0), { count, phases: phases.map(({ phase, pixelsAboveOne, maxDelta }) => ({ phase, pixelsAboveOne, maxDelta })) });
    check(`every one of the ${count} flat-list lights contributes to phase zero`,
      flat.contributions.length === count && flat.contributions.every(light => light.lights === count &&
        light.clustered === 0 && light.gpuErrors === 0 && light.lateCompiles === 0 && light.pixelsAboveOne > 0),
      { count, contributions: flat.contributions });
  }
  harness.stats.checks = checks;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
void main().catch(problem => fail(problem instanceof Error ? problem.message : String(problem)));

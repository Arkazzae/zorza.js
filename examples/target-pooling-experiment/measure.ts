// The configurations of the resource pooling experiment: one engine each, every effect of the configuration on, two
// consecutive frames recorded by the frame debugger and put through lifetimes.ts.

import { createEngine, type SceneContent, type SceneOptions, type ViewList } from '../../src/engine.ts';
import { createFrameDebugger, type FrameRecording } from '../../src/devtools/index.ts';
import { antialias, motionBlur } from '../../src/screen-effects/index.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { pooling, type Pooling } from './lifetimes.ts';

export interface Config {
  readonly name: string;
  readonly post: boolean;
  readonly screen?: () => SceneOptions['screen'];
  /** Camera views side by side; absent: one camera. */
  readonly views?: number;
}

export const CONFIGS: readonly Config[] = [
  { name: 'plain', post: false },
  { name: 'post', post: true },
  { name: 'post and screen chain', post: true, screen: () => [...antialias(), ...motionBlur()] },
  { name: 'two views', post: true, views: 2 },
];

export interface Measured extends Pooling {
  readonly name: string;
  /** Median time of one pooling() call, ms: what a frame graph would add if it planned every frame. */
  readonly planMs: number;
}

/**
 * Draws `config` on a canvas of its own and measures it. `step` waits between frames; `content` is the scene, which
 * both a browser and the tests' fake device can draw.
 */
export async function measure(canvas: HTMLCanvasElement, backend: 'webgpu' | 'webgl2', content: SceneContent, config: Config,
  step: () => Promise<unknown>): Promise<Measured> {
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  const debug = createFrameDebugger(engine);
  Object.assign(engine.post, config.post
    ? { bloom: 0.05, depthOfField: true, taa: true, autoExposure: true } : { bloom: 0, depthOfField: false, taa: false, autoExposure: false });
  const scene = await engine.createScene(content, config.screen ? { screen: config.screen() } : {});
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 20, 0, 0, 0);
  let views: ViewList | null = null;
  if (config.views) {
    const width = Math.floor(canvas.width / config.views);
    views = await engine.prepareViews(scene, Array.from({ length: config.views }, (_, i) =>
      ({ camera, rect: { x: i * width, y: 0, width, height: canvas.height } })));
  }
  let now = 0;
  const draw = (): void => {
    if (views) engine.frameViews(scene, views, now += 16);
    else engine.frame(scene, camera, now += 16);
  };
  for (let i = 0; i < 12; i++) { draw(); await step(); }
  const frames: FrameRecording[] = [];
  for (let i = 0; i < 2; i++) { frames.push(debug.capture(draw).recording); await step(); }
  const times: number[] = [];
  let result = pooling(frames);
  for (let i = 0; i < 21; i++) {
    const t0 = performance.now();
    result = pooling(frames);
    times.push(performance.now() - t0);
  }
  debug.detach();
  engine.destroy();
  return { name: config.name, ...result, planMs: times.sort((a, b) => a - b)[10] };
}

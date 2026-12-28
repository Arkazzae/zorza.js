// Steady frames of a WebGL 2 scene after a slot moved, the holder's strength set every frame, on a context without
// recording (as gl-frame-alloc-probe.ts).
import assert from 'node:assert/strict';
import { createEngine, lookAt } from '../../src/engine.ts';
import { moveShadow, setShadowStrength } from '../../src/scene/shadow-slots.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { measureFrameAllocations, sampleAllocations } from '../support/frame-allocations.ts';

const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
const getUniformLocation = fake.gl.getUniformLocation;
fake.gl.getUniformLocation = (program, name) => name === 'shadowHook' ? null : getUniformLocation(program, name);
const strengths = [0, 0.2, 0.4, 0.6, 0.8, 1];

async function make(gl: WebGL2RenderingContext) {
  const engine = await createEngine(new FakeCanvas(gl, 320, 200).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: () => {} });
  const lamp = (name: string, x: number, castShadows: boolean) => ({ kind: 'point' as const, name, position: [x, 2, 0], range: 6, castShadows });
  const scene = await engine.createScene({ meshes: [buildMesh({ name: 'ground', positions: [0, 0, 0, 1, 0, 0, 0, 0, -1], indices: [0, 1, 2] })], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [lamp('a', -2, true), lamp('b', 2, false)] }, { shadowCasters: 1 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 8, 0, 0, 0);
  let k = 0;
  const frame = (): void => {
    setShadowStrength(scene, lights.b, strengths[k++ % strengths.length]);
    engine.frame(scene, camera, k * 16);
  };
  const lights = { a: scene.lights.a, b: scene.lights.b };
  engine.frame(scene, camera, 0);
  moveShadow(scene, lights.a, lights.b);
  return { engine, frame };
}

const recording = await make(fake.gl);
fake.calls.length = 0;
for (let i = 0; i < 8; i++) recording.frame();
const commands = new Set(fake.calls.map(call => call[0]));
recording.engine.destroy();

const gl = Object.defineProperties({} as WebGL2RenderingContext, Object.getOwnPropertyDescriptors(fake.gl));
const { engine, frame } = await make(gl);
for (const name of commands) {
  assert.doesNotMatch(name, /^(create|compile|link|delete|get|check)/);
  Object.defineProperty(gl, name, { value: () => {} });
}
fake.calls.length = 0;
performance.now = () => 0;

const run = (frames: number): void => { for (let n = 0; n < frames; n++) frame(); };
const result = measureFrameAllocations(run, 8, { frames: 2_000, settleMs: 15_000 });
console.log(`after a move: ${result.perFrame.toFixed(2)} B/frame in window ${result.window} of ${result.windows}`);
if (!result.settled) assert.fail(`the frame loop did not settle below 8 B/frame${sampleAllocations(run, 2000)}`);
assert.ok(engine.stats.drawCalls > 0, 'missing draws');

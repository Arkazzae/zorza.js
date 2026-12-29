// Measures steady frames on a WebGL context without recording or a Proxy.
import assert from 'node:assert/strict';
import { makeAllocationScene } from '../../examples/gl-frame-alloc/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { measureFrameAllocations, sampleAllocations } from '../support/frame-allocations.ts';
import { FakeContainer, FakeElement } from '../ui/label-fakes.ts';

const element = (tag: 'div' | 'span') => (tag === 'div' ? new FakeContainer() : new FakeElement()) as unknown as HTMLElement;
const poses = process.argv.includes('--poses'), lamps = process.argv.includes('--lamps');
const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
// These programs have no custom vertex hooks. Real GL returns null for the absent uniform.
const getUniformLocation = fake.gl.getUniformLocation;
fake.gl.getUniformLocation = (program, name) => name === 'shadowHook' ? null : getUniformLocation(program, name);
const recording = await makeAllocationScene(new FakeCanvas(fake.gl, 320, 200).canvas, poses, element, lamps);
fake.calls.length = 0;
recording.frame(8);
recording.frameViews(8);
const commands = new Set(fake.calls.map(call => call[0]));
recording.engine.destroy();

// Copy the warmed context to eliminate the proxy and its recording arguments from the measured loop.
const gl = Object.defineProperties({} as WebGL2RenderingContext, Object.getOwnPropertyDescriptors(fake.gl));
const { engine, frame, frameViews } = await makeAllocationScene(new FakeCanvas(gl, 320, 200).canvas, poses, element, lamps);
if (engine.stats.lateCompiles !== 0 || fake.misuse.length > 0) throw new Error(`late compiles ${engine.stats.lateCompiles}, misuse ${fake.misuse}`);
const noop = () => {};
for (const name of commands) {
  // Resource creation, compilation and deletion must still run in the test context.
  assert.doesNotMatch(name, /^(create|compile|link|delete|get|check)/);
  Object.defineProperty(gl, name, { value: noop });
}
fake.calls.length = 0;
performance.now = () => 0;

const renders = [['one view', frame], ['two views', frameViews]] as const;
for (const [label, render] of renders) {
  if (poses && render === frameViews) continue;
  const run = (frames: number): void => {
    for (let n = 0; n < frames; n++) render(n);
  };
  const result = measureFrameAllocations(run, 8, { frames: 2_000, settleMs: 15_000 });
  console.log(`${label}: ${result.perFrame.toFixed(2)} B/frame in window ${result.window} of ${result.windows}`);
  if (!result.settled) assert.fail(`${label}: frame loop did not settle below 8 B/frame${sampleAllocations(run, 2000)}`);
  if (lamps) assert.ok(engine.stats.clustered === 1 && engine.stats.clusterEntries > 0, `${label}: the clustered walk did not run`);
  assert.ok(engine.stats.drawCalls > 0 && engine.stats.shadowDraws > 0, `${label}: missing forward or shadow draws`);
}
assert.equal(fake.calls.length, 0, `unexpected GL recording: ${fake.calls[0]?.[0]}`);

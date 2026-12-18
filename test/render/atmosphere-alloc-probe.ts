// Run by atmosphere-budget.test.ts in a process of its own: an update allocates nothing, with or without a budget,
// whether every call changes the time or holds it. The times are heap numbers already (an array of generic elements),
// as a frame clock's are: a caller that unboxes a double and passes it to a call it did not inline boxes it again,
// which is the caller's allocation, not the atmosphere's.
import { createAtmosphere, type AtmosphereOptions } from '../../src/render/atmosphere.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const options: AtmosphereOptions = {
  position: [0, 0, 0], halfSize: [6, 4, 6], size: { width: 4, height: 6, depth: 4 },
  medium: { scattering: [1, 1, 1], extinction: 0.3 }, cloudBase: -1, cloudTop: 3, fog: 0.3,
  coverage: 0.2, growth: 0.04, wind: [1.5, -0.5], acceleration: [-0.3, 0.1], detailSize: 2,
  fronts: [{ center: [-4, 0], radius: 3, velocity: [1, 0.2], coverage: 0.8 }, { center: [4, 1], radius: 2.5, coverage: 0.6 }],
  sun: { kind: 'directional', direction: [0, -1, 0], intensity: 3, castShadows: true },
  flash: { start: 0, duration: 10, velocity: [1, 0, 0], light: { kind: 'point', position: [0, 0, 0], intensity: 4, range: 1 } },
};
const generic: unknown[] = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, null];
generic.pop();
const times = generic as number[];
const scene = { volumes: { 0: { write() {} } }, lights: { 1: { set() {} } } };
// Windows of 50 000 updates: one that allocated the limit's 4 B would show as 200 kB, and the settled windows read
// 0.01-0.09 B an update, so a quarter of the default 200 000 updates measures as well in a quarter of the time.
const frames = 50_000;
for (const budget of [undefined, 10]) {
  const air = createAtmosphere({ ...options, budget });
  const name = budget === undefined ? 'whole field' : 'budget ' + budget;
  checkFrameAllocations(name + ', time changing every update', frames => {
    for (let i = 0; i < frames; i++) air.update(times[i & 7], scene);
  }, 4, { frames });
  checkFrameAllocations(name + ', time held', frames => {
    for (let i = 0; i < frames; i++) air.update(times[0], scene);
  }, 4, { frames });
}

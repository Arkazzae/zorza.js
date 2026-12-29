// The timer that publishes a prepared scene edit when no frame comes (src/scene/edits.ts, PUBLISH_WITHOUT_FRAME_MS)
// races a test that looks at an edit, or at the scene, between the edit's prepare and a frame the test draws: on a
// loaded machine that delay can pass while the test waits for the prepare, and the edit is published before the test
// looks ('published' where it expects 'ready', a change already made where it expects none). holdEditTimer(t) moves
// that timer past the end of test t. The engine still arms, unrefs and clears a real timer, but an edit publishes only
// at a frame the test draws. Every other timeout keeps its delay (a WebGL 2 compile or fence poll, a fake's slow
// pipeline), so nothing a test waits for stalls; a timeout of exactly PUBLISH_WITHOUT_FRAME_MS from anywhere is held
// too. When t ends, node:test restores setTimeout and the held timers are cleared.
//
// It also gives a commit that names no budget one slice, however long that takes. These tests wait a fixed number of
// turns for a prepare and then draw the frame that publishes it: a prepare that a loaded machine slows past 4 ms would
// be cut, outlast that wait, miss the frame and leave the test waiting for good. With a budget of the test's own the
// slicer's wait for a frame (src/render/edit-slice.ts, IDLE_MS) ends at once, since no frame comes while it prepares.
//
// A test that commits an edit and inspects it before its own frame calls it first; a file whose tests all do installs
// it for each with beforeEach(holdEditTimer). A test of publishing without a frame needs the timer and does not call
// it (test/scene/edits.test.ts drives the timer with t.mock.timers).
import type { SuiteContext, TestContext } from 'node:test';
import { frameClock, PUBLISH_WITHOUT_FRAME_MS } from '../../src/scene/edits.ts';
import { IDLE_MS } from '../../src/render/edit-slice.ts';

/** The longest delay setTimeout takes, about 24.8 days. */
const PAST_THE_TEST = 0x7fffffff;

/**
 * Holds the timer that publishes an edit without a frame for the rest of test `t`: see the file comment. A hook's
 * type admits a suite's context too, which has no mocks: called with one, it throws.
 */
export function holdEditTimer(t: TestContext | SuiteContext): void {
  if (!('mock' in t)) throw new Error('holdEditTimer: call it in a test, or in beforeEach');
  const setTimeout = globalThis.setTimeout, held: NodeJS.Timeout[] = [];
  // Frames are taken to be coming, or an edit would publish as soon as it is prepared.
  t.mock.method(frameClock, 'quiet', () => false);
  const budgetMs = frameClock.budgetMs;
  frameClock.budgetMs = Number.MAX_VALUE;
  t.mock.method(globalThis, 'setTimeout', (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === IDLE_MS) return setTimeout(run, 0, ...args);
    if (ms !== PUBLISH_WITHOUT_FRAME_MS) return setTimeout(run, ms, ...args);
    const timer = setTimeout(run, PAST_THE_TEST, ...args);
    held.push(timer);
    return timer;
  });
  // A test that fails before its edit publishes leaves the timer armed; were it not unref'd, the process would wait.
  t.after(() => { frameClock.budgetMs = budgetMs; for (const timer of held) clearTimeout(timer); });
}

// Waiting for something that real work ends: a module read on first use, a compile, the slices of a commit. A time and
// not a number of turns, since a busy computer draws hundreds of frames before the first such module is read.

/** Runs `step` between turns of the event loop until `done` returns true, for a minute at most. Returns whether it did. */
export async function until(done: () => boolean, step: () => unknown = () => {}): Promise<boolean> {
  const end = performance.now() + 60_000;
  while (!done() && performance.now() < end) {
    await new Promise((resume) => setTimeout(resume, 1));
    await step();
  }
  return done();
}

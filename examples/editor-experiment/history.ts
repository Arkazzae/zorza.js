// Undo and redo over plain data. A step is a list of commands that are undone together (deleting three objects is one
// step), and a command names its object by id, never by reference: an object that was deleted and brought back, or a
// scene that was saved and reloaded, holds new JavaScript objects under the same ids. Being plain data, the stacks can
// also be written to JSON beside the document.

export interface HistoryStacks<C> {
  readonly done: readonly (readonly C[])[];
  readonly undone: readonly (readonly C[])[];
}

export interface History<C> {
  /** Records a step whose commands were already carried out; an empty step is ignored. Drops what could be redone. */
  record(step: readonly C[]): void;
  /** Takes the last step back, its commands in reverse order. False with nothing to undo. */
  undo(): boolean;
  /** Carries the last undone step out again. False with nothing to redo. */
  redo(): boolean;
  readonly undoCount: number;
  readonly redoCount: number;
  /** Whether the document differs from what it was at the last markSaved (or at the start). */
  readonly dirty: boolean;
  markSaved(): void;
  stacks(): HistoryStacks<C>;
  load(stacks: HistoryStacks<C>): void;
}

/**
 * @param apply Carries one command out (`forward` true) or takes it back. A throw leaves the stacks as they were, after
 * the commands of the step that had been applied are reversed again.
 * @param limit Steps kept; the oldest is dropped past it.
 */
export function createHistory<C>(apply: (command: C, forward: boolean) => void, limit = 200): History<C> {
  if (!(Number.isInteger(limit) && limit >= 1)) throw new RangeError(`history: limit must be a whole number from 1, not ${limit}`);
  let done: (readonly C[])[] = [], undone: (readonly C[])[] = [];
  // Every state of the document has a number; undo and redo return to numbers, a new step takes a fresh one.
  let states: number[] = [0], future: number[] = [], next = 1, saved = 0;

  function run(step: readonly C[], forward: boolean): void {
    let n = 0;
    try {
      for (; n < step.length; n++) apply(step[forward ? n : step.length - 1 - n], forward);
    } catch (error) {
      while (n-- > 0) apply(step[forward ? n : step.length - 1 - n], !forward);
      throw error;
    }
  }

  return {
    record(step) {
      if (step.length === 0) return;
      done.push(step);
      states.push(next++);
      undone = [];
      future = [];
      if (done.length > limit) { done.shift(); states.shift(); }
    },
    undo() {
      const step = done.at(-1);
      if (step === undefined) return false;
      run(step, false);
      done.pop();
      undone.push(step);
      future.push(states.pop()!);
      return true;
    },
    redo() {
      const step = undone.at(-1);
      if (step === undefined) return false;
      run(step, true);
      undone.pop();
      done.push(step);
      states.push(future.pop()!);
      return true;
    },
    get undoCount() { return done.length; },
    get redoCount() { return undone.length; },
    get dirty() { return states.at(-1) !== saved; },
    markSaved() { saved = states.at(-1)!; },
    stacks: () => ({ done: done.slice(), undone: undone.slice() }),
    load(stacks) {
      done = stacks.done.slice();
      undone = stacks.undone.slice();
      states = Array.from({ length: done.length + 1 }, () => next++);
      future = Array.from({ length: undone.length }, () => next++);
      saved = states.at(-1)!;
    },
  };
}

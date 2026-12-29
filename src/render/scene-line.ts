// One load of a scene at a time: the prepares of its edits (a streamed region's among them), what adds to its forward
// shader after it was built (frame-extension.ts, createDecals on WebGL 2) and createUpscaler's bias of it. Each reads the
// scene's frame set, mode and tables, compiles for them across awaits and then writes: two of them at once would compile
// for a state the other is about to leave. An edit holds its place until it is published or discarded, since what it
// compiled and recorded is for the state it read; the edit queue does either within a frame, or a few dozen milliseconds
// without one (scene/edits.ts). Load time.

/** Each scene's line: settled once every place taken before now has been left. */
const lines = new WeakMap<object, Promise<void>>();

export interface Place {
  /** Null where nothing is ahead: the caller may start in the same task. */
  readonly ahead: Promise<void> | null;
  /** Frees the place; a second call does nothing. */
  leave(): void;
}

/** Takes the next place in `scene`'s line. */
export function joinSceneLine(scene: object): Place {
  const ahead = lines.get(scene) ?? null;
  let leave!: () => void;
  const mine = new Promise<void>((resolve) => { leave = resolve; });
  const behind: Promise<void> = (ahead === null ? mine : ahead.then(() => mine)).then(() => {
    if (lines.get(scene) === behind) lines.delete(scene);
  });
  lines.set(scene, behind);
  return { ahead, leave };
}

/** The leave of each prepared edit that has not been published or discarded. */
const held = new WeakMap<object, () => void>();

/**
 * Runs an edit's prepare in its place of the line. The place is left when the prepare rejects, or by leaveSceneLine
 * with what it resolved to.
 */
export function prepareInLine<T extends object>(scene: object, prepare: () => Promise<T>): Promise<T> {
  const { ahead, leave } = joinSceneLine(scene);
  return (ahead === null ? prepare() : ahead.then(prepare)).then((prepared) => {
    held.set(prepared, leave);
    return prepared;
  }, (error: unknown) => {
    leave();
    throw error;
  });
}

/** Frees the place a prepared edit holds: it was published or discarded. */
export function leaveSceneLine(prepared: object): void {
  held.get(prepared)?.();
  held.delete(prepared);
}

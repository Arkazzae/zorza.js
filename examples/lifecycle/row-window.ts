// The wall clock of the frames whose time a page counts, so that a runner can read the card's clock over each row of a
// page that times several. Spans are [first, last] in Date.now() milliseconds. A row timed in several rounds has a span
// for each.

export type Span = [first: number, last: number];

/** A span this long holds enough samples of a clock logged ten times a second to be judged. */
export const ROW_MS = 700;

/** Starts a span at the next counted frame. Call the result once for each counted frame; it returns the span's length. */
export function span(spans: Span[]): () => number {
  let at: Span | null = null;
  return () => {
    const now = Date.now();
    if (at === null) spans.push(at = [now, now]);
    at[1] = now;
    return now - at[0];
  };
}

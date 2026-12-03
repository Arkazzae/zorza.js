import type { LoadTimings } from './adapter.ts';
import { STREAM_TILE_COUNT, STREAM_TILE_FRAMES, streamTileAt } from '../shared/stream-scene.ts';

// Start reading the next tile four frames before the camera reaches it. The
// active tile includes the neighbouring geometry, so a slow load can keep
// drawing before a replacement is ready.
const LEAD = 4;
type StageTile = (tile: number, timings: LoadTimings) => Promise<() => void>;

interface StreamTile extends LoadTimings {
  tile: number;
  scheduledFrame: number;
  requestedFrame: number;
  requestedAt: number;
  readyAt?: number;
  firstFrame?: number;
  error?: string;
}

export function createStreamFlight(stage: StageTile, now: () => number) {
  const tiles: StreamTile[] = [];
  const ready: (() => void)[] = [];
  const pending: Promise<void>[] = [];
  let active = -1;

  function requestThrough(tile: number, frame: number): void {
    while (tiles.length <= tile) {
      const index = tiles.length;
      const row: StreamTile = { tile: index, scheduledFrame: index * STREAM_TILE_FRAMES, requestedFrame: frame, requestedAt: now() };
      tiles.push(row);
      pending.push(Promise.resolve().then(() => stage(index, row)).then(activate => {
        ready[index] = activate;
        row.readyAt = now();
      }).catch((error: unknown) => { row.error = error instanceof Error ? error.message : String(error); }));
    }
  }

  function show(tile: number): void {
    if (tile === active) return;
    try {
      ready[tile]();
      active = tile;
    } catch (error) {
      tiles[tile].error = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    step(frame: number): void {
      requestThrough(streamTileAt(frame + LEAD), frame);
      // Advance in camera order. Allow display to catch up if network I/O
      // takes longer than one sector, and record any sector it passed over.
      const desired = streamTileAt(frame);
      for (let tile = desired; tile > active; tile--) {
        if (ready[tile] && tiles[tile].error === undefined) { show(tile); break; }
      }
    },
    async prepareFrame(frame: number): Promise<void> {
      const desired = streamTileAt(frame);
      requestThrough(desired, frame);
      await Promise.all(pending.slice(0, desired + 1));
      const failed = tiles.slice(0, desired + 1).find(tile => tile.error !== undefined);
      if (failed) throw new Error(`stream tile ${failed.tile}: ${failed.error}`);
      show(desired);
      if (active !== desired) throw new Error(`stream tile ${desired}: ${tiles[desired].error}`);
    },
    submitted(frame: number, time: number): void {
      const row = tiles[active];
      if (!row || row.firstFrame !== undefined) return;
      row.firstFrame = frame;
      row.firstSubmit = time;
    },
    report() { return { expected: STREAM_TILE_COUNT, tiles }; },
  };
}

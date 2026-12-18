// Preallocated diagnostics record, updated by Input.beginFrame(). Numbers and
// booleans only, so reading or serialising it never touches the frame loop.

export interface InputStats {
  frame: number;
  /** Queue records applied this frame, and in total. */
  events: number;
  eventsTotal: number;
  /** Live records discarded while a replay drove the input. */
  ignored: number;
  /** Records refused by a full queue (keys and buttons are never among them before samples are). */
  dropped: number;
  /** Coalesced samples refused or merged to keep room for discrete events. */
  droppedSamples: number;
  /** Intermediate samples from getCoalescedEvents() this frame, and in total. */
  coalesced: number;
  coalescedTotal: number;
  /** Pointer samples this frame (coalesced and event positions). */
  samples: number;
  queueHighWater: number;
  activePointers: number;
  touches: number;
  gamepads: number;
  keysHeld: number;
  focused: boolean;
  visible: boolean;
  textFocused: boolean;
  /** Devices the page's UI holds now, as bits: 1 keyboard, 2 pointer, 4 gamepad. */
  claims: number;
  locked: boolean;
  lockRequests: number;
  lockErrors: number;
  recordBytes: number;
  recordFull: boolean;
  replayFrame: number;
  /** Replayed frames whose state hash differed from the recording. */
  replayMismatches: number;
  /** beginFrame() CPU time: last frame and a running mean (performance.now() is coarse; read the mean). */
  cpuMs: number;
  cpuMean: number;
}

export function createInputStats(): InputStats {
  return {
    frame: 0, events: 0, eventsTotal: 0, ignored: 0, dropped: 0, droppedSamples: 0, coalesced: 0, coalescedTotal: 0,
    samples: 0, queueHighWater: 0, activePointers: 0, touches: 0, gamepads: 0, keysHeld: 0,
    focused: false, visible: true, textFocused: false, claims: 0, locked: false, lockRequests: 0, lockErrors: 0,
    recordBytes: 0, recordFull: false, replayFrame: 0, replayMismatches: 0, cpuMs: 0, cpuMean: 0,
  };
}

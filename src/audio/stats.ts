// One preallocated stats record, rewritten by update(). Strings are assigned
// from literals only, so updating it allocates nothing.

export interface AudioStats {
  contextState: string;
  /** '' | 'idle' | 'hidden' | 'user': why the engine suspended the context. */
  suspendedBy: string;
  unlocked: boolean;
  sampleRate: number;
  baseLatency: number;
  outputLatency: number;
  /** Voices with a channel (sounding). */
  activeVoices: number;
  virtualVoices: number;
  /** Waiting for unlock, loading or a scheduled stream start. */
  pendingVoices: number;
  pausedVoices: number;
  channelsInUse: number;
  channels: number;
  /** Totals since creation. */
  plays: number;
  stolenVoices: number;
  refusedPlays: number;
  virtualisations: number;
  expiredPlays: number;
  buffers: number;
  /** Decoded PCM bytes held (float32 × channels × frames). */
  bufferBytes: number;
  loading: number;
  streams: number;
  /** Media-element 'waiting' events while playing. */
  underruns: number;
  loadErrors: number;
  decodeErrors: number;
  eventsDropped: number;
  /** update() wall time of the last frame, ms. */
  updateMs: number;
}

export function createStats(): AudioStats {
  return {
    contextState: 'none', suspendedBy: '', unlocked: false, sampleRate: 0, baseLatency: 0, outputLatency: 0,
    activeVoices: 0, virtualVoices: 0, pendingVoices: 0, pausedVoices: 0, channelsInUse: 0, channels: 0,
    plays: 0, stolenVoices: 0, refusedPlays: 0, virtualisations: 0, expiredPlays: 0,
    buffers: 0, bufferBytes: 0, loading: 0, streams: 0, underruns: 0, loadErrors: 0, decodeErrors: 0,
    eventsDropped: 0, updateMs: 0,
  };
}

// zorzajs/audio/raw: the event queue's codes, for code that reads audio.events itself (a log, a replay, a tool).
// Games hear about their own sounds through play()'s object and onEnd.

export {
  AudioEvents, EVENT_NAMES, EV_ENDED, EV_STOPPED, EV_STOLEN, EV_VIRTUAL, EV_REAL, EV_REFUSED, EV_EXPIRED, EV_STALLED, EV_ERROR, EV_UNLOCKED, EV_STATE,
} from './events.ts';

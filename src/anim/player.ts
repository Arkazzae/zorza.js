// The clip player behind a model's instances (hero.play('walk')): clips by name with a fade, state machines by
// description, and events by name with listeners, over one animation world that the scene updates once a frame.
//
//   const model = createAnimModel('hero', skeleton, clips, [{ clip: 'walk', time: 0.4, name: 'step' }])
//   const players = createAnimPlayers()
//   const hero = players.add(model, scene)              // allocates its joints from the sink
//   hero.play('walk', { fade: 0.3 })
//   hero.on('step', e => audio.play('step'))
//   players.update(dt)                                  // the world's update, then the listeners
//
// One compiled graph per model serves play(): a rest state, and per clip a looping state and one that holds its
// last frame, each playing at a speed parameter of its clip, so a fade from walk at 2 into run at 1 keeps walk at 2
// while it fades out. A description given to setGraph is compiled once per model and shared by every instance that
// runs it, with a rest state added to its first layer for stop().
//
// Listeners run after the frame's poses: each hero's clip events in the order they were reached in the frame, then
// its 'end', heroes in the order of the world. Each event's instance is looked up again before its listeners run, so
// a listener may remove its hero or another one, and play(), on() and off() inside a listener are safe.
//
// Load-time calls (createAnimModel, add, setGraph, on, off) allocate and throw with the names to use. play, stop,
// trigger, params and update allocate nothing.

import { fail } from '../core/assert.ts';
import { createClip, type AnimClip } from './clip.ts';
import { EVENT_CLIP } from './events.ts';
import {
  checkLayers, compileGraph, startCrossfade, EASE_SMOOTH, PARAM_TRIGGER,
  type AnimGraph, type EventDesc, type GraphDesc, type GraphInstance, type LayerDesc,
} from './graph.ts';
import type { Skeleton } from './skeleton.ts';
import { createAnimWorld, type AnimInstance, type AnimWorld, type JointSink } from './world.ts';
import { SMALL_SLOT_MASK } from '../core/handle-slots.ts';

/** The rest state's (and clip's) name: no clip of a pack starts with a NUL. */
const REST = '\u0000rest';
/** Suffix of the state that plays a clip once and holds its last frame. */
const ONCE = '\u0000once';
const SPEED = '\u0000speed';
/** The event a clip played without a loop sends when it reaches its last frame. */
const END = 'end';

/** What a listener gets: one record per player set, rewritten for every event, so read it during the call. */
export interface AnimEvent<T = unknown> {
  /** The event's name: one of the model's or the graph's events, or 'end'. */
  type: string;
  /** The object the player was added for (AnimPlayers.add), the player itself by default. */
  object: T;
  /** Seconds into its clip where the event lies; for 'end', where the clip ended (its duration, or 0 backwards). */
  time: number;
}

export type AnimListener<T = unknown> = (event: AnimEvent<T>) => void;

/** How play() starts a clip. */
export interface PlayOptions {
  /**
   * Seconds over which the clip fades in from what plays now, 0 cuts. Range 0 or more.
   * @default 0.2
   */
  readonly fade?: number;
  /**
   * Loop the clip, or play it once, hold its last frame and send 'end'. Not with a graph (setGraph): its state
   * decides, and the option throws.
   * @default true
   */
  readonly loop?: boolean;
  /**
   * Playback rate, 1 as authored, negative backwards. With a graph it scales the hero's whole time.
   * @default 1
   */
  readonly speed?: number;
  /**
   * Start the clip again from its first frame when it plays already (with the fade from where it was). Without it a
   * clip that plays already is left alone, and only a new `speed` applies.
   * @default false
   */
  readonly restart?: boolean;
}

/** How stop() ends what plays. */
export interface StopOptions {
  /**
   * Seconds over which the pose fades to the rest pose, 0 cuts.
   * @default 0.2
   */
  readonly fade?: number;
}

/** A graph compiled for one model, with what its players need. */
interface CompiledGraph {
  readonly graph: AnimGraph;
  /** The rest state of layer 0. */
  readonly rest: number;
  /** Prototype of the params object: an accessor per parameter. */
  readonly params: object;
}

/** One model's animation, shared by its players: skeleton, clips, events and the compiled graphs. */
export interface AnimModel {
  readonly name: string;
  readonly skeleton: Skeleton;
  /** The clip names, in the model's order. */
  readonly clips: readonly string[];
  /** The model's clip events. */
  readonly events: readonly EventDesc[];
  /** Material, light, camera and visibility properties the clips animate (bindProperties); absent without any. */
  readonly properties?: readonly import('./property-tracks.ts').AnimProperty[];
  /** @internal The clips by name, with the rest clip. */
  readonly _clipSet: ReadonlyMap<string, AnimClip>;
  /** @internal play()'s graph and, per clip, its looping state, its state played once, and its speed parameter. */
  readonly _player: CompiledGraph;
  readonly _loopState: Int32Array;
  readonly _onceState: Int32Array;
  readonly _speedParam: Int32Array;
  readonly _clipIndex: ReadonlyMap<string, number>;
  readonly _durations: Float64Array;
  /** @internal setGraph's graphs, by description. */
  readonly _graphs: WeakMap<GraphDesc, CompiledGraph>;
}

function checkEvents(model: string, events: readonly EventDesc[]): void {
  for (const e of events) {
    if (e.name === END) fail(`model '${model}': an event may not be named '${END}', which a clip played once sends when it ends`);
  }
}

const values = Symbol('graph parameter values');

/** A params object's prototype for `graph`: one accessor per parameter, writing the hero's own values. */
function paramsPrototype(graph: AnimGraph): object {
  const proto = Object.create(null) as object;
  for (let i = 0; i < graph.paramNames.length; i++) {
    const name = graph.paramNames[i];
    if (name.startsWith('\u0000')) continue;
    Object.defineProperty(proto, name, {
      get(this: { [values]: Float32Array }) { return this[values][i]; },
      set(this: { [values]: Float32Array }, v: number | boolean) {
        if (typeof v === 'number') this[values][i] = v;
        else if (typeof v === 'boolean') this[values][i] = v ? 1 : 0;
        else fail(`params.${name}: expected a number or a boolean, not ${typeof v}`);
      },
      enumerable: true,
    });
  }
  return proto;
}

function compiled(graph: AnimGraph): CompiledGraph {
  return { graph, rest: graph.state(0, REST), params: paramsPrototype(graph) };
}

/**
 * The animation of model `name`: its skeleton, its clips (their names unique, none starting with a NUL) and its
 * clip events. Compiles play()'s graph, so a clip's first play compiles nothing. Load time.
 */
export function createAnimModel(name: string, skeleton: Skeleton, clips: readonly AnimClip[], events: readonly EventDesc[] = []): AnimModel {
  // The same loaded model may be configured again before creating another scene.
  events = events.map(({ clip, time, name }) => ({ clip, time, name }));
  checkEvents(name, events);
  const clipSet = new Map<string, AnimClip>();
  for (const c of clips) {
    if (c.name.startsWith('\u0000')) fail(`model '${name}': clip name ${JSON.stringify(c.name)} starts with a NUL`);
    if (clipSet.has(c.name)) fail(`model '${name}' has two clips named '${c.name}'; give each clip its own name when packing`);
    clipSet.set(c.name, c);
  }
  clipSet.set(REST, restClip(skeleton));
  const states: Record<string, LayerDesc['states'][string]> = Object.create(null);
  states[REST] = REST;
  const params: Record<string, { type: 'float'; value: number }> = {};
  clips.forEach((c, i) => {
    params[SPEED + i] = { type: 'float', value: 1 };
    states[c.name] = { motion: c.name, speed: SPEED + i, loop: true };
    states[c.name + ONCE] = { motion: c.name, speed: SPEED + i, loop: false };
  });
  const graph = compileGraph({ params, layers: [{ states, initial: REST }], events }, skeleton, clipSet);
  const n = clips.length;
  const loopState = new Int32Array(n), onceState = new Int32Array(n), speedParam = new Int32Array(n), durations = new Float64Array(n);
  const clipIndex = new Map<string, number>();
  // Numeric names can move ahead of the other keys. Index the compiled order once for all clips.
  const indices = new Map<string, number>();
  graph.layers[0].states.forEach((state, index) => indices.set(state.name, index));
  clips.forEach((c, i) => {
    loopState[i] = indices.get(c.name) ?? graph.state(0, c.name);
    onceState[i] = indices.get(c.name + ONCE) ?? graph.state(0, c.name + ONCE);
    speedParam[i] = graph.param(SPEED + i);
    durations[i] = c.duration;
    clipIndex.set(c.name, i);
  });
  return {
    name, skeleton, clips: clips.map((c) => c.name), events,
    _clipSet: clipSet, _player: compiled(graph),
    _loopState: loopState, _onceState: onceState, _speedParam: speedParam, _clipIndex: clipIndex, _durations: durations,
    _graphs: new WeakMap(),
  };
}

/** A clip that moves nothing: it samples to the rest pose, morph weights included. */
function restClip(skeleton: Skeleton): AnimClip {
  return createClip(skeleton, {
    name: REST, skeleton: 0, duration: 0,
    trackKeyCount: new Uint32Array(0), trackFirstTime: new Uint32Array(0),
    channelJoint: new Uint16Array(0), channelPath: new Uint8Array(0), channelInterpolation: new Uint8Array(0),
    channelTrack: new Uint32Array(0), channelFirstValue: new Uint32Array(0), data: new Float32Array(0),
  });
}

/** setGraph's graph for `desc` on `model`, compiled on first use: the description with a rest state in layer 0. */
function graphFor(model: AnimModel, desc: GraphDesc): CompiledGraph {
  let c = model._graphs.get(desc);
  if (c !== undefined) return c;
  if (desc === null || typeof desc !== 'object' || !Array.isArray(desc.layers) || desc.layers.length === 0) {
    fail(`setGraph: model '${model.name}': a graph needs { layers: [{ states: { … } }] }`);
  }
  const events = desc.events ?? [];
  checkEvents(model.name, events);
  checkLayers(desc.layers, `setGraph: model '${model.name}'`);
  const [first, ...rest]: readonly LayerDesc[] = desc.layers;
  if (REST in first.states) fail(`setGraph: model '${model.name}': a state name may not start with a NUL`);
  const firstState = Object.keys(first.states)[0];
  // '*' stands for the graph's own states: taken from the rest state too, a condition that holds would undo stop().
  const own = Object.keys(first.states);
  const transitions = first.transitions?.map((t) => ((Array.isArray(t.from) ? t.from.includes('*') : t.from === '*') ? { ...t, from: own } : t));
  const layer0: LayerDesc = { ...first, states: { ...first.states, [REST]: REST }, initial: first.initial ?? firstState, transitions };
  c = compiled(compileGraph({ ...desc, layers: [layer0, ...rest], events: [...model.events, ...events] }, model.skeleton, model._clipSet));
  model._graphs.set(desc, c);
  return c;
}

/** The scratch record listeners get. −0 gives `time` a double field from the start, stored in place. */
function eventRecord(): AnimEvent {
  return { type: '', object: null, time: -0 };
}

/** One animated instance of a model: what hero.play, stop, setGraph, params, trigger, on and off do. */
export class AnimPlayer<T = unknown> {
  /** @internal */ readonly _set: PlayerSet;
  readonly model: AnimModel;
  /** The world's instance: pose, joints, procedural layers (world.addTwoBoneIK and the others take it). */
  readonly instance: AnimInstance;
  /** What listeners get as `event.object`. */
  object: T;
  /** @internal play()'s graph or setGraph's. */ _graph: CompiledGraph;
  /** @internal Event ids queued before a listener first changed graphs during this dispatch. */
  _sourceNames: readonly string[];
  /** @internal */ _sourceFrame = -1;
  /** @internal True while setGraph's graph runs. */ _custom = false;
  /** @internal setGraph's description, which a copy of the model runs (src/scene/prefabs.ts). */ _desc: GraphDesc | null = null;
  /** @internal The clip play() started (−1: none or stopped), and the state it went to. */ _clip = -1;
  /** @internal The name play() went to under a graph, null when none or stopped. */ _stateName: string | null = null;
  /** @internal The state played once whose 'end' is still to come (−1 none). */ _endState = -1;
  /** @internal Endpoint already sent, until the clip moves away or restarts. */
  _heldEnd = -1;
  /** @internal Dispatch in which this watch started, or −1 when absent from the watch list. */ _endFrame = -1;
  /** @internal Listeners by event name. */ _listeners: Map<string, AnimListener<T>[]> | null = null;
  /** @internal The listeners of each event id of the running graph; the last entry is 'end'. */ _byId: (AnimListener<T>[] | undefined)[] = [];
  _params: object;

  /** @internal Made by AnimPlayers.add. */
  constructor(set: PlayerSet, model: AnimModel, instance: AnimInstance, object: T) {
    this._set = set;
    this.model = model;
    this.instance = instance;
    this.object = object;
    this._graph = model._player;
    this._sourceNames = model._player.graph.eventNames;
    this._params = Object.preventExtensions(Object.create(model._player.params) as object);
  }

  /** @internal The running graph instance, or a throw once the player was removed. */
  _gi(what: string): GraphInstance {
    if (!this.instance.alive) fail(`${what}: the model was removed`);
    return this.instance.graph!;
  }

  /** False once removed. */
  get alive(): boolean { return this.instance.alive; }

  /** The clip names of the model, in its order. */
  get clips(): readonly string[] { return this.model.clips; }

  /** The clip (or with a graph, the state) play() started last, or null when none plays or after stop(). */
  get playing(): string | null {
    this._gi('playing');
    if (this._custom) return this._stateName;
    return this._clip < 0 ? null : this.model.clips[this._clip];
  }

  /**
   * Plays a clip by name, fading from what plays now. The clip that plays already is left alone, unless `restart`;
   * a new `speed` still applies. An unknown clip throws and lists the clips. With a graph (setGraph) it goes to the
   * first layer's state of that name.
   */
  play(name: string, options?: PlayOptions): void {
    const gi = this._gi('play'), model = this.model;
    const fade = options === undefined || options.fade === undefined ? 0.2 : options.fade;
    const speed = options === undefined || options.speed === undefined ? 1 : options.speed;
    const restart = options !== undefined && options.restart === true;
    if (!(fade >= 0 && fade < Infinity)) fail(`play: fade must be 0 or more seconds, not ${fade}`);
    if (!(speed > -Infinity && speed < Infinity)) fail(`play: speed must be a finite number, not ${speed}`);
    const L = gi.layers[0];
    if (this._custom) {
      if (options !== undefined && options.loop !== undefined) fail('play: with a graph its state decides whether it loops; leave out loop');
      const state = this._stateIndex(name);
      gi.timeScale = speed;
      if (this._stateName === name && L.state === state && !restart) return;
      this._stateName = name;
      gi.xfDuration = fade; gi.xfOffset = 0;
      this._fade(gi, state);
      return;
    }
    const c = model._clipIndex.get(name);
    if (c === undefined) return this._unknownClip(name);
    const loop = options === undefined || options.loop !== false;
    const state = loop ? model._loopState[c] : model._onceState[c];
    gi.params[model._speedParam[c]] = speed;
    if (c === this._clip && !restart) {
      if (L.state === state) {
        // A held clip can reach its other end after a change of direction.
        if (!loop && this._endState < 0 && model._durations[c] > 0 &&
          ((speed < 0 && L.phase > 0) || (speed > 0 && L.phase < 1))) this._watchEnd(state);
        return;
      }
      // The same clip with another loop: its other state at the same phase, without a fade.
      const fresh = L.fresh;
      gi.xfDuration = 0; gi.xfOffset = L.phase; this._fade(gi, state);
      // The place was reached before, unless nothing has played it yet.
      L.fresh = fresh;
    } else {
      this._clip = c;
      // Backwards from the last frame.
      gi.xfDuration = fade; gi.xfOffset = speed < 0 ? 1 : 0;
      this._fade(gi, state);
    }
    this._heldEnd = -1;
    this._watchEnd(loop ? -1 : state);
  }

  /** @internal */
  _unknownClip(name: string): never {
    const clips = this.model.clips;
    return fail(clips.length === 0
      ? `play: model '${this.model.name}' has no clips`
      : `play: model '${this.model.name}' has no clip '${name}'; its clips are ${clips.map((c) => `'${c}'`).join(', ')}`);
  }

  /** @internal The first layer's state `name` of setGraph's graph; an unknown one throws and lists them. */
  _stateIndex(name: string): number {
    const states = this._graph.graph.layers[0].states;
    for (let s = 0; s < states.length; s++) if (states[s].name === name && name !== REST) return s;
    return fail(`play: the graph's first layer has no state '${name}'; its states are ${states.filter((s) => s.name !== REST).map((s) => `'${s.name}'`).join(', ')}`);
  }

  /**
   * @internal A crossfade of layer 0 to `state`, sending no state events, over gi.xfDuration seconds from phase
   * gi.xfOffset, which the caller wrote: fractions passed as arguments to a call V8 does not inline are boxed.
   */
  _fade(gi: GraphInstance, state: number): void {
    gi.xfEasing = EASE_SMOOTH; gi.xfInterruptible = true;
    startCrossfade(gi, 0, state, null, this.instance.id);
    this.instance.dirty = true;
  }

  /** @internal Waits for the 'end' of `state` (−1: none). */
  _watchEnd(state: number): void {
    this._endState = state;
    if (state < 0) return;
    // A stop followed by play before dispatch can reuse the pending entry.
    if (this._endFrame < 0) watch(this._set, this as AnimPlayer);
    this._endFrame = this._set.frame;
  }

  /** Fades to the rest pose; `playing` reads null after it. */
  stop(options?: StopOptions): void {
    const gi = this._gi('stop');
    const fade = options === undefined || options.fade === undefined ? 0.2 : options.fade;
    if (!(fade >= 0 && fade < Infinity)) fail(`stop: fade must be 0 or more seconds, not ${fade}`);
    this._clip = -1;
    this._stateName = null;
    this._endState = -1;
    if (gi.layers[0].state !== this._graph.rest) { gi.xfDuration = fade; gi.xfOffset = 0; this._fade(gi, this._graph.rest); }
  }

  /**
   * Runs a state machine described as for compileGraph (layers of states and transitions, params, events) in place
   * of play()'s clips, from its initial states; `null` goes back to them, at rest. One compiled graph per description
   * object and model: a hundred heroes given one object share it. Its events add to the model's. Load time.
   */
  setGraph(desc: GraphDesc | null): void {
    this._gi('setGraph');
    const c = desc === null ? this.model._player : graphFor(this.model, desc);
    if (this._sourceFrame !== this._set.frame) {
      this._sourceFrame = this._set.frame;
      this._sourceNames = this._graph.graph.eventNames;
    }
    this._graph = c;
    this._custom = desc !== null;
    this._desc = desc;
    this._clip = -1;
    this._stateName = null;
    this._endState = -1;
    this._set.world.setGraph(this.instance, c.graph);
    const params = Object.create(c.params) as { [values]: Float32Array };
    params[values] = this.instance.graph!.params;
    this._params = Object.preventExtensions(params);
    this._index();
  }

  /**
   * The graph's parameters by name, `hero.params.speed = 1`: numbers, and booleans for bool parameters. A name the
   * graph does not declare throws in a module (the object takes no new properties). Empty without a graph.
   */
  get params(): Record<string, number | boolean> {
    this._gi('params');
    return this._params as Record<string, number | boolean>;
  }

  /** Sets a trigger parameter of the graph; a transition that waits for it consumes it. */
  trigger(name: string): void {
    const gi = this._gi('trigger'), g = this._graph.graph;
    const i = g.paramNames.indexOf(name);
    if (i < 0 || g.paramType[i] !== PARAM_TRIGGER) {
      const triggers = g.paramNames.filter((_, k) => g.paramType[k] === PARAM_TRIGGER);
      fail(`trigger: ${this._custom ? 'the graph' : `model '${this.model.name}' without a graph`} has no trigger '${name}'${triggers.length > 0 ? `; its triggers are ${triggers.map((t) => `'${t}'`).join(', ')}` : ''}`);
    }
    gi.params[i] = 1;
  }

  /**
   * Calls `fn` for each event `name`: a clip event of the model or the graph, or 'end', which a clip play() plays
   * once sends when it reaches its last frame (its first, backwards). An unknown name throws and
   * lists them. Listeners run after the frame's poses.
   */
  on(name: string, fn: AnimListener<T>): this {
    this._gi('on');
    if (typeof fn !== 'function') fail(`on: the listener of '${name}' is not a function`);
    if (name !== END && !this._eventNames().includes(name)) {
      fail(`on: model '${this.model.name}' has no event '${name}'; its events are ${[...this._eventNames(), END].map((e) => `'${e}'`).join(', ')}`);
    }
    const map = this._listeners ??= new Map();
    // A new array, so a dispatch that runs over the old one is not disturbed.
    map.set(name, [...(map.get(name) ?? []), fn]);
    this._index();
    return this;
  }

  /** Removes a listener `on` added; without `fn`, every listener of `name`. */
  off(name: string, fn?: AnimListener<T>): this {
    const map = this._listeners;
    if (map === null) return this;
    const list = map.get(name);
    if (list === undefined) return this;
    const kept = fn === undefined ? [] : list.filter((f) => f !== fn);
    if (kept.length === 0) map.delete(name); else map.set(name, kept);
    this._index();
    return this;
  }

  /** @internal The event names the running graph (or the model) sends. */
  _eventNames(): string[] {
    const names = new Set(this.model.events.map((e) => e.name));
    for (const e of this._graph.graph.eventNames) names.add(e);
    return [...names];
  }

  /** @internal Listeners by event id of the running graph, 'end' last. */
  _index(): void {
    const names = this._graph.graph.eventNames, map = this._listeners;
    const byId: (AnimListener<T>[] | undefined)[] = [];
    for (let i = 0; i < names.length; i++) byId.push(map?.get(names[i]));
    byId.push(map?.get(END));
    this._byId = byId;
  }
}

/** @internal What the players of one world share. */
interface PlayerSet {
  readonly world: AnimWorld;
  /** Players by the slot of their instance id. */
  readonly bySlot: (AnimPlayer | undefined)[];
  /**
   * Players waiting for the 'end' of a clip played once: the first `watchCount` entries. The list only grows, so a
   * frame that starts and ends clips allocates nothing.
   */
  readonly watching: (AnimPlayer | null)[];
  watchCount: number;
  frame: number;
  readonly event: AnimEvent;
  /** Events lost to a full queue since the last update, for the warning. */
  lost: number;
}

/** The players of one animation world. */
export interface AnimPlayers {
  readonly world: AnimWorld;
  /**
   * A player of `model` writing its joints to `sink` (allocated from it), with `object` as its listeners'
   * `event.object` (the player itself by default). Load time.
   */
  add<T = unknown>(model: AnimModel, sink: JointSink | null, object?: T): AnimPlayer<T>;
  /** Removes a player: its joints go back to the sink, every member of it throws from now on. No-op when removed. */
  remove<T>(player: AnimPlayer<T>): void;
  /**
   * Advances every player by `dt` seconds, writes their joints, then runs the listeners of the events and the ends
   * the frame reached. A full event queue grows here, at the next update, and the development build says how many
   * events were lost.
   */
  update(dt: number): void;
}

/** A set of players over a world of their own (options as createAnimWorld's). */
export function createAnimPlayers(options: { eventCapacity?: number; timings?: boolean; trackChanges?: boolean } = {}): AnimPlayers {
  const set: PlayerSet = { world: createAnimWorld(options), bySlot: [], watching: [], watchCount: 0, frame: 0, event: eventRecord(), lost: 0 };
  const players: AnimPlayers = {
    world: set.world,
    add<T>(model: AnimModel, sink: JointSink | null, object?: T): AnimPlayer<T> {
      const inst = set.world.add(model.skeleton, { graph: model._player.graph, sink });
      const p = new AnimPlayer<T>(set, model, inst, object as T);
      if (object === undefined) p.object = p as unknown as T;
      const slot = inst.id & SMALL_SLOT_MASK;
      while (set.bySlot.length <= slot) set.bySlot.push(undefined);
      set.bySlot[slot] = p as AnimPlayer;
      return p;
    },
    remove(player) {
      if (!player.instance.alive) return;
      const slot = player.instance.id & SMALL_SLOT_MASK;
      if (set.bySlot[slot] === player) set.bySlot[slot] = undefined;
      player._endState = -1;
      set.world.remove(player.instance);
    },
    update(dt) {
      grow(set);
      // Passed on as it came: a number read back from an array would be boxed again for the call.
      set.world.update(dt);
      dispatch(set);
    },
  };
  return players;
}

function watch(set: PlayerSet, p: AnimPlayer): void {
  if (set.watchCount === set.watching.length) set.watching.push(p);
  else set.watching[set.watchCount] = p;
  set.watchCount++;
}

/** Takes entry `i` out of the watched ones: the last one takes its place. */
function unwatch(set: PlayerSet, i: number): void {
  set.watching[i]!._endFrame = -1;
  const last = --set.watchCount;
  set.watching[i] = set.watching[last];
  set.watching[last] = null;
}

/** Doubles a queue that overflowed in the last update. */
function grow(set: PlayerSet): void {
  if (set.lost === 0) return;
  const lost = set.lost, world = set.world;
  set.lost = 0;
  world.setEventCapacity(world.events.capacity * 2);
  // development only {
  console.warn(`zorza: ${lost} animation events were lost to a full queue in one frame; the queue grows to ${world.events.capacity}`);
  // } development only
}

/** The listeners of the frame's clip events, then the ends it reached. */
function dispatch(set: PlayerSet): void {
  const world = set.world, q = world.events, ev = set.event;
  const frame = ++set.frame;
  if (q.dropped > 0) set.lost += q.dropped;
  // Listeners may push into the queue (play inside a listener sends no state events, but the world might): only
  // what the update sent.
  const count = q.count;
  for (let i = 0; i < count; i++) {
    if (q.kind[i] !== EVENT_CLIP) continue;
    const inst = world.get(q.instance[i]);
    if (inst === null) continue;
    const p = set.bySlot[inst.id & SMALL_SLOT_MASK];
    if (p === undefined) continue;
    // A listener can replace the graph while its other markers are still queued.
    // Read their original names, but honour on/off changes made by earlier listeners.
    const changed = p._sourceFrame === frame;
    const name = (changed ? p._sourceNames : p._graph.graph.eventNames)[q.id[i]];
    const list = changed ? p._listeners?.get(name) : p._byId[q.id[i]];
    if (list === undefined) continue;
    ev.type = name;
    ev.object = p.object;
    ev.time = q.time[i];
    for (let k = 0; k < list.length; k++) {
      if (!inst.alive) break;
      list[k](ev);
    }
  }
  const watching = set.watching;
  for (let i = 0; i < set.watchCount; i++) {
    const p = watching[i]!;
    const state = p._endState;
    if (state < 0 || !p.instance.alive) { unwatch(set, i); i--; continue; }
    // A clip started from a marker or end listener gets its first update next frame.
    if (p._endFrame === frame) continue;
    const gi = p.instance.graph!, L = gi.layers[0];
    if (L.state !== state) continue;
    const c = p._clip, d = c >= 0 ? p.model._durations[c] : 0;
    const backward = gi.params[p.model._speedParam[c]] < 0;
    if (p._heldEnd >= 0) {
      if (L.phase === p._heldEnd) continue;
      p._heldEnd = -1;
    }
    // A clip of no length ends at the first update after it started.
    if (!(d === 0 || (backward ? L.phase <= 0 : L.phase >= 1))) continue;
    p._heldEnd = L.phase;
    p._endState = -1;
    unwatch(set, i); i--;
    const list = p._byId[p._byId.length - 1];
    if (list === undefined) continue;
    ev.type = END; ev.object = p.object; ev.time = backward ? 0 : d;
    for (let k = 0; k < list.length; k++) {
      if (!p.instance.alive) break;
      list[k](ev);
    }
  }
}

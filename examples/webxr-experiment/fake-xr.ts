// A small fake of an XR device for the page and the tests: a head with two asymmetric eyes, controllers, a hand, a
// layer with a real framebuffer in the page's WebGL 2 context, and the events of a session. The device is pumped by
// hand, so a check decides what every frame sees. It stands for the specification's shapes, not for any headset's
// timing, distortion, reprojection or failures.

import type {
  XrFrame, XrInputSource, XrJointPose, XrLayer, XrLayerConstructor, XrPose, XrReferenceSpace, XrSelectEvent, XrSession,
  XrSessionMode, XrSpace, XrSystem, XrView, XrViewerPose, XrViewport, XrVisibility,
} from './xr-types.ts';

export type Vec3 = readonly [number, number, number];

/** A column-major rigid transform: position, then yaw about y, then pitch about x, then roll about z. */
export function rigid(position: Vec3, yaw = 0, pitch = 0, roll = 0): Float32Array {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
  return new Float32Array([
    cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr, 0,
    -cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr, 0,
    sy * cp, -sp, cy * cp, 0,
    position[0], position[1], position[2], 1,
  ]);
}

/** The off-axis projection of clip depth −1 to 1 whose edges have these tangents. */
export function projection(left: number, right: number, down: number, up: number, near: number, far = 1000): Float32Array {
  const m = new Float32Array(16);
  m[0] = 2 / (right + left);
  m[5] = 2 / (up + down);
  m[8] = (right - left) / (right + left);
  m[9] = (up - down) / (up + down);
  m[10] = -(far + near) / (far - near);
  m[11] = -1;
  m[14] = -2 * far * near / (far - near);
  return m;
}

/** Tangents of the left eye; the right eye's are mirrored. Wider outwards and downwards, as headsets are. */
export const EYE = { outer: 1.1, inner: 0.85, down: 1.15, up: 0.95 } as const;
export const IPD = 0.064;

export interface FakeController {
  readonly source: XrInputSource;
  grip: Float32Array;
  ray: Float32Array;
}

export interface FakeHand {
  readonly source: XrInputSource;
  readonly joints: Map<string, Float32Array>;
}

export const JOINTS: readonly string[] = [
  'wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  ...['index', 'middle', 'ring', 'pinky'].flatMap((finger) => ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map((part) => `${finger}-finger-${part}`)),
];

export interface FakeXrDevice {
  readonly system: XrSystem;
  readonly Layer: XrLayerConstructor;
  /** The head in the reference space. */
  head: Float32Array;
  tracking: boolean;
  modes: XrSessionMode[];
  readonly session: XrSession | null;
  readonly layer: XrLayer | null;
  /** What the session asked for. */
  readonly requested: { mode: XrSessionMode; features: readonly string[]; depthNear: number } | null;
  /** Framebuffers made and not deleted. */
  readonly live: number;
  addController(handedness: 'left' | 'right', at: Vec3): FakeController;
  addHand(handedness: 'left' | 'right', at: Vec3): FakeHand;
  /** Runs the frame callbacks that are waiting, after clearing the layer as a browser does. */
  step(time: number): void;
  /** The primary action of an input source (a trigger or a pinch). */
  select(source: XrInputSource): void;
  setVisibility(state: XrVisibility): void;
  /** The device ends the session: taken off the head, unplugged, or the system's menu. */
  lose(): void;
}

const EVENTS = ['end', 'select', 'visibilitychange', 'inputsourceschange'] as const;

export function createFakeXr(size: { eyeWidth: number; eyeHeight: number } = { eyeWidth: 320, eyeHeight: 360 }): FakeXrDevice {
  const sources: XrInputSource[] = [];
  const poses = new Map<XrSpace, () => Float32Array>();
  let running: (XrSession & { callbacks: Map<number, (time: number, frame: XrFrame) => void>; visibility: XrVisibility; finish(): void }) | null = null;
  let layer: (XrLayer & { release(): void; clear(): void }) | null = null;
  let requested: { mode: XrSessionMode; features: readonly string[]; depthNear: number } | null = null;
  let live = 0, nextRequest = 1;
  const reference: XrReferenceSpace = { reference: true };

  const eyeMatrix = (side: -1 | 1): Float32Array => {
    const out = new Float32Array(device.head);
    for (let k = 0; k < 3; k++) out[12 + k] += out[k] * side * IPD / 2;
    return out;
  };
  const pose = (matrix: Float32Array): XrPose => ({ transform: { matrix } });

  function viewerPose(): XrViewerPose {
    const near = requested!.depthNear;
    const views: XrView[] = [
      { eye: 'left', transform: { matrix: eyeMatrix(-1) }, projectionMatrix: projection(EYE.outer, EYE.inner, EYE.down, EYE.up, near) },
      { eye: 'right', transform: { matrix: eyeMatrix(1) }, projectionMatrix: projection(EYE.inner, EYE.outer, EYE.down, EYE.up, near) },
    ];
    return { transform: { matrix: new Float32Array(device.head) }, views };
  }

  const frame: XrFrame = {
    getViewerPose: (space) => space === reference && device.tracking ? viewerPose() : null,
    getPose: (space) => { const at = poses.get(space); return at && device.tracking ? pose(at()) : null; },
    getJointPose: (joint): XrJointPose | null => { const at = poses.get(joint); return at && device.tracking ? { ...pose(at()), radius: 0.008 } : null; },
  };

  function open(): NonNullable<typeof running> {
    const listeners = new Map<string, Set<(event: never) => void>>(EVENTS.map((name) => [name, new Set()]));
    const emit = (name: string, event: unknown): void => { for (const fn of [...listeners.get(name)!]) (fn as (e: unknown) => void)(event); };
    let ended = false;
    const session: NonNullable<typeof running> & { emit: typeof emit } = {
      emit,
      callbacks: new Map(),
      visibility: 'visible',
      get visibilityState() { return session.visibility; },
      get inputSources() { return sources; },
      updateRenderState(state) { if (state.depthNear !== undefined) requested = { ...requested!, depthNear: state.depthNear }; },
      requestReferenceSpace: async (type) => {
        if (type !== 'local-floor') throw new Error(`fake xr: no reference space ${type}`);
        return reference;
      },
      requestAnimationFrame(callback) {
        if (ended) throw new Error('fake xr: the session ended');
        session.callbacks.set(nextRequest, callback);
        return nextRequest++;
      },
      cancelAnimationFrame: (id) => { session.callbacks.delete(id); },
      finish() {
        if (ended) return;
        ended = true;
        session.callbacks.clear();
        layer?.release();
        layer = null;
        running = null;
        emit('end', { session });
      },
      async end() { session.finish(); },
      addEventListener: (type, fn) => { listeners.get(type)?.add(fn); },
      removeEventListener: (type, fn) => { listeners.get(type)?.delete(fn); },
    };
    return session;
  }

  class Layer implements XrLayer {
    readonly framebuffer: WebGLFramebuffer;
    readonly framebufferWidth = size.eyeWidth * 2;
    readonly framebufferHeight = size.eyeHeight;
    readonly #gl: WebGL2RenderingContext;
    readonly #color: WebGLRenderbuffer;

    constructor(session: XrSession, gl: WebGL2RenderingContext, init: { alpha?: boolean } = {}) {
      if (session !== running) throw new Error('fake xr: the layer\'s session is not running');
      this.#gl = gl;
      this.framebuffer = gl.createFramebuffer()!;
      this.#color = gl.createRenderbuffer()!;
      const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const renderbuffer = gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
      gl.bindRenderbuffer(gl.RENDERBUFFER, this.#color);
      gl.renderbufferStorage(gl.RENDERBUFFER, init.alpha === false ? gl.RGB8 : gl.RGBA8, this.framebufferWidth, this.framebufferHeight);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.framebuffer);
      gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, this.#color);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
      gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
      live++;
      layer = this;
    }

    getViewport(view: XrView): XrViewport {
      return { x: view.eye === 'right' ? size.eyeWidth : 0, y: 0, width: size.eyeWidth, height: size.eyeHeight };
    }

    clear(): void {
      const gl = this.#gl;
      const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.framebuffer);
      // clearBuffer takes its value as an argument and leaves the clear colour the engine set.
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    }

    release(): void {
      this.#gl.deleteFramebuffer(this.framebuffer);
      this.#gl.deleteRenderbuffer(this.#color);
      live--;
    }
  }

  function addSource(source: XrInputSource): void {
    sources.push(source);
    (running as unknown as { emit?(name: string, event: unknown): void } | null)?.emit?.('inputsourceschange', { added: [source], removed: [] });
  }

  const device: FakeXrDevice = {
    head: rigid([0, 1.6, 0]),
    tracking: true,
    modes: ['immersive-vr', 'immersive-ar'],
    system: {
      isSessionSupported: async (mode) => device.modes.includes(mode),
      async requestSession(mode, init) {
        if (!device.modes.includes(mode)) throw new Error(`fake xr: ${mode} is not supported`);
        if (running !== null) throw new Error('fake xr: a session is already running');
        requested = { mode, features: [...init?.requiredFeatures ?? [], ...init?.optionalFeatures ?? []], depthNear: 0.1 };
        running = open();
        return running;
      },
    },
    Layer: Layer as unknown as XrLayerConstructor,
    get session() { return running; },
    get layer() { return layer; },
    get requested() { return requested; },
    get live() { return live; },
    addController(handedness, at) {
      const targetRaySpace: XrSpace = {}, gripSpace: XrSpace = {};
      const controller: FakeController = { source: { handedness, targetRaySpace, gripSpace }, grip: rigid(at), ray: rigid(at) };
      poses.set(targetRaySpace, () => controller.ray);
      poses.set(gripSpace, () => controller.grip);
      addSource(controller.source);
      return controller;
    },
    addHand(handedness, at) {
      const joints = new Map<string, Float32Array>(), spaces = new Map<string, XrSpace>();
      for (const [i, name] of JOINTS.entries()) {
        // Five chains of joints fanning away from the wrist.
        const finger = i === 0 ? 0 : i < 5 ? -2 : Math.floor((i - 5) / 5) - 1, along = i === 0 ? 0 : i < 5 ? i : (i - 5) % 5 + 1;
        joints.set(name, rigid([at[0] + finger * 0.022, at[1], at[2] - along * 0.025]));
        const space: XrSpace = {};
        spaces.set(name, space);
        poses.set(space, () => joints.get(name)!);
      }
      const targetRaySpace: XrSpace = {};
      poses.set(targetRaySpace, () => rigid(at));
      const source: XrInputSource = { handedness, targetRaySpace, hand: spaces };
      addSource(source);
      return { source, joints };
    },
    step(time) {
      const session = running;
      if (session === null || session.visibility === 'hidden') return;
      layer?.clear();
      const waiting = [...session.callbacks];
      session.callbacks.clear();
      for (const [, callback] of waiting) callback(time, frame);
    },
    select(source) {
      const event: XrSelectEvent = { frame, inputSource: source };
      (running as unknown as { emit(name: string, event: unknown): void } | null)?.emit('select', event);
    },
    setVisibility(state) {
      if (running === null) return;
      running.visibility = state;
      (running as unknown as { emit(name: string, event: unknown): void }).emit('visibilitychange', { session: running });
    },
    lose() { running?.finish(); },
  };
  return device;
}

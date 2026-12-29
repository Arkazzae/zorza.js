// A WebXR session driven with the engine's public API on WebGL 2: two camera views side by side in the canvas, copied
// into the XR layer's framebuffer in the same task. The engine has no output target of its own choice, so the copy is
// the price of using it unchanged. The session's life (start, end by us or by the device, hidden, again) leaves the
// ordinary camera and canvas as they were.

import type { Camera, CameraView, Engine, Scene, ViewList } from '../../src/index.ts';
import { coveringFrustum, poseCamera, reverseZ, type Rig } from './xr-math.ts';
import type { XrFrame, XrLayer, XrLayerConstructor, XrReferenceSpace, XrSelectEvent, XrSession, XrSessionMode, XrSystem, XrView } from './xr-types.ts';

/** What the runner asks of an engine: its public methods, narrowed so that a test can stand in for it. */
export type XrEngine = Pick<Engine, 'createCamera' | 'prepareViews' | 'frameViews' | 'resize' | 'backend'>;

export interface XrRunnerOptions {
  readonly engine: XrEngine;
  readonly scene: Scene;
  readonly canvas: { width: number; height: number; readonly clientWidth: number; readonly clientHeight: number };
  /** The engine's own context: canvas.getContext('webgl2') returns it. Null on WebGPU. */
  readonly gl: WebGL2RenderingContext | null;
  readonly system: XrSystem | undefined;
  readonly Layer: XrLayerConstructor | undefined;
  /** Whether the engine was made with EngineOptions.transparent, which AR needs to show the room. */
  readonly transparent: boolean;
  readonly pixelRatio?: () => number;
  /** Makes the context usable by the device; by default the context's own makeXRCompatible. */
  readonly compatible?: () => Promise<void>;
  /** Each XR frame before the drawing: inputs, game logic. */
  onFrame?(frame: XrFrame, space: XrReferenceSpace, session: XrSession): void;
  onSelect?(event: XrSelectEvent, space: XrReferenceSpace): void;
  /** The session ended, by exit() or by the device. */
  onEnd?(): void;
}

export interface XrRunner {
  readonly rig: Rig;
  readonly session: XrSession | null;
  /** Frames drawn into the layer in this session. */
  readonly drawn: number;
  readonly layer: XrLayer | null;
  /** Why a session of `mode` cannot be started here, or null. */
  refusal(mode: XrSessionMode): Promise<string | null>;
  /** Starts a session; rejects with refusal()'s reason. Must be called from a user gesture on a real device. */
  enter(mode: XrSessionMode): Promise<void>;
  exit(): Promise<void>;
  /** The head camera of the last XR frame (position, target, up), which both eyes' shadows are fitted to. */
  readonly head: Camera;
}

export function createXrRunner(options: XrRunnerOptions): XrRunner {
  const { engine, scene, canvas, gl, system } = options;
  const rig: Rig = { x: 0, y: 0, z: 0, yaw: 0 };
  const head = engine.createCamera({ near: 0.05 });
  const eyes = [engine.createCamera({ near: 0.05 }), engine.createCamera({ near: 0.05 })];
  const projections = [new Float32Array(16), new Float32Array(16)];
  eyes.forEach((eye, i) => {
    eye.lens = (proj) => reverseZ(proj, projections[i], eye.near);
    eye.shadowCamera = head;
  });
  const frustum = [0, 0];

  let session: XrSession | null = null, space: XrReferenceSpace | null = null, layer: XrLayer | null = null;
  let views: ViewList | null = null, preparing = false, request = 0, drawn = 0, starting = false;

  async function refusal(mode: XrSessionMode): Promise<string | null> {
    // XRWebGLLayer needs a WebGL context. A WebGPU session takes XRGPUBinding, an adapter asked for with
    // xrCompatible and a texture of the device's to draw into, none of which the engine's API gives.
    if (engine.backend !== 'webgl2' || gl === null) return 'WebXR needs the WebGL 2 backend';
    if (system === undefined || options.Layer === undefined) return 'this browser has no WebXR';
    if (mode === 'immersive-ar' && !options.transparent) return 'AR needs an engine created with transparent: true';
    return await system.isSessionSupported(mode) ? null : `the device does not support ${mode}`;
  }

  async function enter(mode: XrSessionMode): Promise<void> {
    if (session !== null || starting) throw new Error('webxr: a session is already running');
    starting = true;
    try {
      const reason = await refusal(mode);
      if (reason !== null) throw new Error(`webxr: ${reason}`);
      const opened = await system!.requestSession(mode, { requiredFeatures: ['local-floor'], optionalFeatures: ['hand-tracking'] });
      try {
        // On a machine with two GPUs this may lose the context; the engine then goes through its restore.
        // A frame without the permission policy 'xr-spatial-tracking' refuses this with a SecurityError.
        await (options.compatible ?? (() => (gl as WebGL2RenderingContext & { makeXRCompatible?(): Promise<void> }).makeXRCompatible?.()))();
        const made = new options.Layer!(opened, gl!, { antialias: false, depth: false, alpha: options.transparent });
        opened.updateRenderState({ baseLayer: made, depthNear: eyes[0].near });
        const reference = await opened.requestReferenceSpace('local-floor');
        session = opened;
        layer = made;
        space = reference;
      } catch (error) {
        await opened.end();
        throw error;
      }
      drawn = 0;
      opened.addEventListener('end', ended);
      opened.addEventListener('select', selected);
      // The canvas is drawn at the layer's size, so that the copy is pixel for pixel. This ends the engine's following
      // of the canvas's CSS size; restore() sets it again.
      engine.resize(layer.framebufferWidth, layer.framebufferHeight, 1);
      request = opened.requestAnimationFrame(frame);
    } finally {
      starting = false;
    }
  }

  function selected(event: XrSelectEvent): void {
    if (space !== null) options.onSelect?.(event, space);
  }

  function ended(): void {
    if (session === null) return;
    session.cancelAnimationFrame(request);
    session.removeEventListener('end', ended);
    session.removeEventListener('select', selected);
    session = null;
    space = null;
    layer = null;
    views?.release();
    views = null;
    preparing = false;
    const ratio = options.pixelRatio?.() ?? 1;
    engine.resize(canvas.clientWidth, canvas.clientHeight, ratio);
    options.onEnd?.();
  }

  /** The views need the layer's viewports, which only a frame's views give, and are made asynchronously. */
  function prepare(list: readonly XrView[]): void {
    preparing = true;
    const owner = session, height = layer!.framebufferHeight;
    const made: CameraView[] = list.map((view, i) => {
      const r = layer!.getViewport(view)!;
      // XR viewports count from the bottom, the engine's rectangles from the top.
      return { camera: eyes[i], rect: { x: r.x, y: height - r.y - r.height, width: r.width, height: r.height } };
    });
    engine.prepareViews(scene, made).then((ready) => {
      if (session !== owner) { ready.release(); return; }
      views = ready;
    }, (error: unknown) => {
      console.error(error);
      void owner?.end();
    });
  }

  function frame(time: number, xr: XrFrame): void {
    const running = session!;
    request = running.requestAnimationFrame(frame);
    // No pose is no tracking: nothing to draw from, and the compositor keeps the last picture.
    const pose = xr.getViewerPose(space!);
    if (!pose || running.visibilityState === 'hidden') return;
    options.onFrame?.(xr, space!, running);
    const list = pose.views;
    if (list.length > 2) throw new Error(`webxr: ${list.length} views; this example draws one or two`);
    poseCamera(head, pose.transform.matrix, rig);
    for (let i = 0; i < list.length; i++) {
      projections[i].set(list[i].projectionMatrix);
      poseCamera(eyes[i], list[i].transform.matrix, rig);
      // The engine's level of detail reads fovY; the lens sets the matrix itself.
      eyes[i].fovY = 2 * Math.atan(1 / list[i].projectionMatrix[5]);
    }
    coveringFrustum(frustum, list.length === 2 ? projections : [projections[0]]);
    head.fovY = frustum[0];
    if (views === null) { if (!preparing) prepare(list); return; }
    engine.frameViews(scene, views, time);
    copy(gl!, layer!);
    drawn++;
  }

  return {
    rig, head,
    get session() { return session; },
    get drawn() { return drawn; },
    get layer() { return layer; },
    refusal,
    enter,
    async exit() {
      const running = session;
      if (running === null) return;
      await running.end();
      ended();
    },
  };
}

/** The canvas's picture into the layer's framebuffer, leaving the context's bindings as the engine left them. */
export function copy(gl: WebGL2RenderingContext, layer: XrLayer): void {
  const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const scissor = gl.isEnabled(gl.SCISSOR_TEST);
  if (scissor) gl.disable(gl.SCISSOR_TEST);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, layer.framebuffer);
  const w = layer.framebufferWidth, h = layer.framebufferHeight;
  gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
  if (scissor) gl.enable(gl.SCISSOR_TEST);
}
